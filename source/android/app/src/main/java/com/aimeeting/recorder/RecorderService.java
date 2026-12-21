package com.aimeeting.recorder;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Base64;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedList;
import java.util.List;
import java.util.Locale;

/**
 * 화면이 꺼져도 동작하는 녹음 서비스.
 * - 마이크 → 16kHz PCM → (1) m4a 파일 저장 (2) 약 N초 단위로 Gemini에 보내 전사 + 노트 정리
 * - 녹음 종료 후 남은 오디오 전사 → 최종 회의록 생성 → 완료 알림
 * - 진행 상황은 files/meetings/<id>/state.json 에 계속 저장 (앱이 꺼져 있어도 나중에 불러옴)
 */
public class RecorderService extends Service {
    private static final String TAG = "RecorderService";
    static final int RATE = 16000;
    private static final int NOTIF_ID = 1001, DONE_NOTIF_ID = 1002;
    private static final String CH_REC = "recording", CH_DONE = "done";
    static final String ACTION_STOP = "com.aimeeting.recorder.STOP";

    public interface Listener {
        void onTick(double elapsed, double level, boolean paused);
        void onUpdate(JSONObject state);
    }

    static class Config {
        String id, apiKey, liveModel, finalModel, chunkSystem, chunkSchema, finalSystem, finalHeader;
        int interval = 60;
    }

    static class Chunk {
        final double start; final byte[] pcm;
        Chunk(double start, byte[] pcm) { this.start = start; this.pcm = pcm; }
        double seconds() { return pcm.length / (RATE * 2.0); }
    }

    static volatile Listener listener;
    static volatile RecorderService instance;
    static volatile Config pendingConfig;

    // ---- 상태 ----
    Config cfg;
    File dir, audioFile, stateFile;
    private volatile boolean paused, stopRequested, recordingDone;
    private volatile String phase = "recording", status = "", error = null;
    private long startedAt, pausedTotal, pausedAt;
    private volatile double finalDuration = -1;
    private final List<JSONObject> segments = new ArrayList<>();
    private String notes = "", minutes = "";

    private final Object lock = new Object();
    private final ByteArrayOutputStream pending = new ByteArrayOutputStream();
    private double pendingStart = 0;
    private final LinkedList<Chunk> queue = new LinkedList<>();
    private long nextTry = 0;
    private volatile double level = 0;

    private Thread recordThread, workerThread;
    private PowerManager.WakeLock wakeLock;
    private long lastNotif = 0;

    static boolean isActive() { return instance != null; }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            requestStop();
            return START_NOT_STICKY;
        }
        if (instance != null) return START_NOT_STICKY; // 이미 동작 중
        cfg = pendingConfig;
        pendingConfig = null;
        if (cfg == null) { stopSelf(); return START_NOT_STICKY; }

        createChannels();
        Notification n = buildNotification("녹음 중", "00:00");
        try {
            if (Build.VERSION.SDK_INT >= 30) startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            else startForeground(NOTIF_ID, n);
        } catch (Exception e) {
            Log.e(TAG, "startForeground failed", e);
            stopSelf();
            return START_NOT_STICKY;
        }
        instance = this;

        dir = new File(getFilesDir(), "meetings/" + cfg.id);
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        audioFile = new File(dir, "audio.m4a");
        stateFile = new File(dir, "state.json");

        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "MeetingRecorder:rec");
        wakeLock.acquire(12 * 60 * 60 * 1000L); // 최대 12시간

        startedAt = SystemClock.elapsedRealtime();
        saveAndEmit();
        recordThread = new Thread(this::recordLoop, "rec-audio");
        workerThread = new Thread(this::workerLoop, "rec-gemini");
        recordThread.start();
        workerThread.start();
        return START_NOT_STICKY;
    }

    // ================= 외부 제어 =================
    void pause() {
        if (paused || stopRequested) return;
        pausedAt = SystemClock.elapsedRealtime();
        paused = true; phase = "paused"; status = "일시정지됨";
        updateNotification(true);
        saveAndEmit();
    }

    void resume() {
        if (!paused) return;
        pausedTotal += SystemClock.elapsedRealtime() - pausedAt;
        paused = false; phase = "recording"; status = "";
        updateNotification(true);
        saveAndEmit();
    }

    void requestStop() {
        if (stopRequested) return;
        if (paused) resume();
        finalDuration = elapsed();
        stopRequested = true;
        synchronized (lock) { lock.notifyAll(); }
    }

    double elapsed() {
        if (finalDuration >= 0) return finalDuration;
        long now = paused ? pausedAt : SystemClock.elapsedRealtime();
        return (now - startedAt - pausedTotal) / 1000.0;
    }

    // ================= 녹음 스레드 =================
    private void recordLoop() {
        AudioRecord ar = null;
        AacWriter writer = null;
        try {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                throw new IllegalStateException("마이크 권한이 없습니다.");
            }
            int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            ar = new AudioRecord(MediaRecorder.AudioSource.MIC, RATE, AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT, Math.max(min, RATE) * 2);
            if (ar.getState() != AudioRecord.STATE_INITIALIZED) throw new IllegalStateException("마이크를 열 수 없습니다.");
            try { writer = new AacWriter(audioFile, RATE); } catch (Exception e) { Log.e(TAG, "encoder init failed", e); }
            ar.startRecording();

            short[] buf = new short[RATE / 10]; // 100ms
            byte[] bytes = new byte[buf.length * 2];
            while (!stopRequested) {
                int n = ar.read(buf, 0, buf.length);
                if (n <= 0) continue;
                if (paused) { level = 0; emitTick(); continue; }
                double sq = 0;
                for (int i = 0; i < n; i++) {
                    sq += (double) buf[i] * buf[i];
                    bytes[i * 2] = (byte) (buf[i] & 0xff);
                    bytes[i * 2 + 1] = (byte) ((buf[i] >> 8) & 0xff);
                }
                double rms = Math.sqrt(sq / n) / 32768.0;
                level = rms;
                if (writer != null) {
                    try { writer.write(bytes, n * 2); } catch (Exception e) { Log.e(TAG, "encode failed", e); writer = null; }
                }
                double pendingSec;
                synchronized (lock) {
                    pending.write(bytes, 0, n * 2);
                    pendingSec = pending.size() / (RATE * 2.0);
                }
                // 주기가 지나면 말이 잠깐 멈춘 순간에 자름 (최대 8초 더 기다림)
                if (pendingSec >= cfg.interval + 8 || (pendingSec >= cfg.interval && rms < 0.015)) cutChunk();
                emitTick();
                updateNotification(false);
            }
        } catch (Exception e) {
            Log.e(TAG, "record error", e);
            error = e.getMessage();
            status = "녹음 오류: " + e.getMessage();
            if (finalDuration < 0) finalDuration = elapsed();
            stopRequested = true;
        } finally {
            if (ar != null) { try { ar.stop(); } catch (Exception ignored) {} ar.release(); }
            if (writer != null) { try { writer.finish(); } catch (Exception e) { Log.e(TAG, "finish failed", e); } }
            synchronized (lock) {
                if (pending.size() > RATE) cutChunk(); // 0.5초 이상 남았으면 마저 보냄
                recordingDone = true;
                lock.notifyAll();
            }
            phase = "transcribing";
            status = "남은 녹음을 받아 적는 중…";
            updateNotification(true);
            saveAndEmit();
        }
    }

    private void cutChunk() {
        synchronized (lock) {
            if (pending.size() == 0) return;
            Chunk c = new Chunk(pendingStart, pending.toByteArray());
            pendingStart += c.seconds();
            pending.reset();
            queue.add(c);
            lock.notifyAll();
        }
    }

    // ================= Gemini 작업 스레드 =================
    private void workerLoop() {
        int failuresAfterStop = 0;
        try {
            while (true) {
                Chunk c;
                synchronized (lock) {
                    if (queue.isEmpty()) {
                        if (recordingDone) break;
                        lock.wait(1000);
                        continue;
                    }
                    long wait = nextTry - System.currentTimeMillis();
                    if (wait > 0) { lock.wait(Math.min(wait, 1000)); continue; }
                    c = takeMerged();
                }
                try {
                    if (!stopRequested) status = "AI 받아 적는 중…";
                    saveAndEmit();
                    processChunk(c);
                    if (!stopRequested) status = "";
                    saveAndEmit();
                } catch (Gemini.GeminiException e) {
                    long waitSec = e.retryable() ? Math.max(5, e.retryAfter) : 60;
                    synchronized (lock) {
                        queue.addFirst(c);
                        nextTry = System.currentTimeMillis() + waitSec * 1000;
                    }
                    status = e.getMessage() + " (" + waitSec + "초 후 재시도)";
                    saveAndEmit();
                    if (recordingDone && ++failuresAfterStop >= 6) {
                        synchronized (lock) { queue.clear(); }
                        status = "마지막 일부 구간은 전사하지 못했습니다.";
                        break;
                    }
                }
            }
            // ---- 최종 회의록 ----
            if (!segments.isEmpty()) {
                phase = "summarizing";
                status = "AI가 회의록을 작성하는 중…";
                updateNotification(true);
                saveAndEmit();
                for (int attempt = 1; attempt <= 6; attempt++) {
                    try {
                        minutes = makeMinutes().trim();
                        status = "";
                        break;
                    } catch (Gemini.GeminiException e) {
                        long waitSec = e.retryable() ? Math.min(Math.max(10, e.retryAfter), 120) : 0;
                        if (!e.retryable() || attempt == 6) { error = e.getMessage(); status = "회의록 생성 실패: " + e.getMessage(); break; }
                        status = e.getMessage() + " (" + waitSec + "초 후 재시도 " + attempt + "/5)";
                        saveAndEmit();
                        Thread.sleep(waitSec * 1000);
                    }
                }
            }
        } catch (InterruptedException ignored) {
        } finally {
            phase = "done";
            saveAndEmit();
            finish();
        }
    }

    /** 대기 중인 조각들을 최대 10분까지 합침 (lock 안에서 호출) */
    private Chunk takeMerged() {
        Chunk first = queue.removeFirst();
        if (queue.isEmpty()) return first;
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(first.pcm, 0, first.pcm.length);
        while (!queue.isEmpty() && out.size() + queue.getFirst().pcm.length <= RATE * 2 * 600) {
            Chunk c = queue.removeFirst();
            out.write(c.pcm, 0, c.pcm.length);
        }
        return new Chunk(first.start, out.toByteArray());
    }

    private void processChunk(Chunk c) throws Gemini.GeminiException {
        double dur = c.seconds();
        StringBuilder prefix = new StringBuilder();
        synchronized (segments) {
            if (!notes.isEmpty()) prefix.append("<이전 노트>\n").append(notes).append("\n</이전 노트>\n\n");
            if (!segments.isEmpty()) {
                prefix.append("<직전 전사 (화자 구분 참고용)>\n");
                for (JSONObject s : segments.subList(Math.max(0, segments.size() - 20), segments.size())) prefix.append(line(s)).append('\n');
                prefix.append("</직전 전사>\n\n");
            }
        }
        prefix.append("다음은 회의 ").append(fmt(c.start)).append("~").append(fmt(c.start + dur)).append(" 구간 오디오입니다.");

        try {
            String b64 = Base64.encodeToString(wav(c.pcm), Base64.NO_WRAP);
            JSONObject body = new JSONObject()
                .put("systemInstruction", new JSONObject().put("parts", new JSONArray().put(new JSONObject().put("text", cfg.chunkSystem))))
                .put("contents", new JSONArray().put(new JSONObject().put("role", "user").put("parts", new JSONArray()
                    .put(new JSONObject().put("text", prefix.toString()))
                    .put(new JSONObject().put("inlineData", new JSONObject().put("mimeType", "audio/wav").put("data", b64))))))
                .put("generationConfig", new JSONObject()
                    .put("responseMimeType", "application/json")
                    .put("responseSchema", new JSONObject(cfg.chunkSchema))
                    .put("temperature", 0.2));
            JSONObject out = new JSONObject(Gemini.generate(cfg.apiKey, cfg.liveModel, body));
            JSONArray segs = out.optJSONArray("segments");
            synchronized (segments) {
                if (segs != null) for (int i = 0; i < segs.length(); i++) {
                    JSONObject s = segs.getJSONObject(i);
                    String text = s.optString("text", "").trim();
                    if (text.isEmpty()) continue;
                    double t = c.start + Math.min(Math.max(0, s.optDouble("start", 0)), dur);
                    segments.add(new JSONObject().put("t", t).put("speaker", s.optString("speaker", "")).put("text", text));
                }
                String n = out.optString("notes", "").trim();
                if (!n.isEmpty()) notes = n;
            }
        } catch (Gemini.GeminiException e) {
            throw e;
        } catch (Exception e) {
            throw new Gemini.GeminiException(0, "AI 응답을 해석하지 못했습니다.", 20);
        }
    }

    private String makeMinutes() throws Gemini.GeminiException {
        StringBuilder sb = new StringBuilder();
        sb.append(cfg.finalHeader.replace("{DURATION}", fmt(elapsed()))).append("\n\n<회의 전사>\n");
        synchronized (segments) { for (JSONObject s : segments) sb.append(line(s)).append('\n'); }
        sb.append("</회의 전사>\n\n");
        if (!notes.isEmpty()) sb.append("<회의 중 노트>\n").append(notes).append("\n</회의 중 노트>\n\n");
        sb.append("회의록을 작성해 주세요.");
        try {
            JSONObject body = new JSONObject()
                .put("systemInstruction", new JSONObject().put("parts", new JSONArray().put(new JSONObject().put("text", cfg.finalSystem))))
                .put("contents", new JSONArray().put(new JSONObject().put("role", "user")
                    .put("parts", new JSONArray().put(new JSONObject().put("text", sb.toString())))))
                .put("generationConfig", new JSONObject().put("temperature", 0.3));
            return Gemini.generate(cfg.apiKey, cfg.finalModel, body);
        } catch (org.json.JSONException e) {
            throw new Gemini.GeminiException(0, e.getMessage(), 0);
        }
    }

    // ================= 상태 저장/전달 =================
    JSONObject state() {
        JSONObject o = new JSONObject();
        try {
            double pendingSec;
            synchronized (lock) {
                double q = 0; for (Chunk c : queue) q += c.seconds();
                pendingSec = q + pending.size() / (RATE * 2.0);
            }
            JSONArray segs = new JSONArray();
            synchronized (segments) { for (JSONObject s : segments) segs.put(s); }
            o.put("id", cfg.id).put("phase", phase).put("status", status).put("paused", paused)
             .put("elapsed", elapsed()).put("segments", segs).put("notes", notes).put("minutes", minutes)
             .put("pendingSeconds", pendingSec).put("audioPath", audioFile.getAbsolutePath())
             .put("hasAudio", audioFile.exists() && audioFile.length() > 0);
            if (error != null) o.put("error", error);
        } catch (Exception ignored) {}
        return o;
    }

    private synchronized void saveAndEmit() {
        JSONObject s = state();
        try {
            File tmp = new File(dir, "state.json.tmp");
            try (FileOutputStream fo = new FileOutputStream(tmp)) { fo.write(s.toString().getBytes(StandardCharsets.UTF_8)); }
            //noinspection ResultOfMethodCallIgnored
            tmp.renameTo(stateFile);
        } catch (Exception e) { Log.e(TAG, "save state failed", e); }
        Listener l = listener;
        if (l != null) l.onUpdate(s);
    }

    private void emitTick() {
        Listener l = listener;
        if (l != null) l.onTick(elapsed(), level, paused);
    }

    // ================= 알림 =================
    private void createChannels() {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel rec = new NotificationChannel(CH_REC, "녹음 중", NotificationManager.IMPORTANCE_LOW);
            rec.setShowBadge(false);
            nm.createNotificationChannel(rec);
            nm.createNotificationChannel(new NotificationChannel(CH_DONE, "회의록 완성", NotificationManager.IMPORTANCE_DEFAULT));
        }
    }

    private PendingIntent openAppIntent() {
        Intent i = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(this, 0, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private Notification buildNotification(String title, String text) {
        NotificationCompat.Builder b = new NotificationCompat.Builder(this, CH_REC)
            .setSmallIcon(R.drawable.ic_stat_mic)
            .setContentTitle(title)
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(openAppIntent());
        if (!stopRequested) {
            PendingIntent stop = PendingIntent.getService(this, 1,
                new Intent(this, RecorderService.class).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE);
            b.addAction(0, "종료 · 회의록 생성", stop);
        }
        return b.build();
    }

    private void updateNotification(boolean force) {
        long now = SystemClock.elapsedRealtime();
        if (!force && now - lastNotif < 5000) return;
        lastNotif = now;
        String title, text;
        int count; synchronized (segments) { count = segments.size(); }
        switch (phase) {
            case "paused": title = "일시정지됨"; text = fmt(elapsed()); break;
            case "transcribing": title = "녹음 정리 중…"; text = "남은 부분을 받아 적고 있습니다"; break;
            case "summarizing": title = "회의록 작성 중…"; text = "AI가 회의록을 작성하고 있습니다"; break;
            default: title = "녹음 중  " + fmt(elapsed()); text = "받아 적은 문장 " + count + "개 · 화면을 꺼도 계속 녹음됩니다";
        }
        NotificationManager nm = getSystemService(NotificationManager.class);
        try { nm.notify(NOTIF_ID, buildNotification(title, text)); } catch (Exception ignored) {}
    }

    private void finish() {
        NotificationManager nm = getSystemService(NotificationManager.class);
        String title = !minutes.isEmpty() ? "회의록이 완성되었습니다" : (error != null ? "회의 정리 중 문제가 발생했습니다" : "녹음이 저장되었습니다");
        String text = !minutes.isEmpty() ? "눌러서 회의록 보기" : (error != null ? error : "눌러서 앱 열기");
        try {
            nm.notify(DONE_NOTIF_ID, new NotificationCompat.Builder(this, CH_DONE)
                .setSmallIcon(R.drawable.ic_stat_mic).setContentTitle(title).setContentText(text)
                .setAutoCancel(true).setContentIntent(openAppIntent()).build());
        } catch (Exception ignored) {}
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        instance = null;
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE); else stopForeground(true);
        stopSelf();
    }

    @Override
    public void onDestroy() {
        if (instance == this) {
            // 시스템이 강제로 종료한 경우에도 지금까지의 상태는 저장
            stopRequested = true;
            instance = null;
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        }
        super.onDestroy();
    }

    // ================= 유틸 =================
    static String fmt(double sec) {
        int s = (int) Math.max(0, sec);
        return String.format(Locale.US, "%02d:%02d", s / 60, s % 60);
    }

    private static String line(JSONObject s) {
        String sp = s.optString("speaker", "");
        return "[" + fmt(s.optDouble("t", 0)) + "] " + (sp.isEmpty() ? "" : sp + ": ") + s.optString("text", "");
    }

    private static byte[] wav(byte[] pcm) {
        byte[] out = new byte[44 + pcm.length];
        java.nio.ByteBuffer b = java.nio.ByteBuffer.wrap(out).order(java.nio.ByteOrder.LITTLE_ENDIAN);
        b.put("RIFF".getBytes()).putInt(36 + pcm.length).put("WAVE".getBytes()).put("fmt ".getBytes())
         .putInt(16).putShort((short) 1).putShort((short) 1).putInt(RATE).putInt(RATE * 2)
         .putShort((short) 2).putShort((short) 16).put("data".getBytes()).putInt(pcm.length).put(pcm);
        return out;
    }
}
