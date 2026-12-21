package com.aimeeting.recorder;

import android.Manifest;
import android.content.Intent;
import android.os.Build;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONObject;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/** 웹 화면(JS) ↔ 녹음 서비스 연결 */
@CapacitorPlugin(
    name = "MeetingRecorder",
    permissions = {
        @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO }),
        @Permission(alias = "notifications", strings = { "android.permission.POST_NOTIFICATIONS" })
    }
)
public class MeetingRecorderPlugin extends Plugin implements RecorderService.Listener {
    private volatile boolean visible = true;
    private long lastTick = 0;

    @Override
    public void load() { RecorderService.listener = this; }

    @Override
    protected void handleOnResume() { visible = true; RecorderService.listener = this; }

    @Override
    protected void handleOnPause() { visible = false; }

    @PluginMethod
    public void start(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microphone", call, "micPermissionCallback");
            return;
        }
        doStart(call);
    }

    @PermissionCallback
    private void micPermissionCallback(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) doStart(call);
        else call.reject("마이크 권한이 필요합니다. 휴대폰 설정 → 앱 → AI 회의 녹음기 → 권한에서 허용해 주세요.");
    }

    private void doStart(PluginCall call) {
        if (RecorderService.isActive()) { call.reject("이미 녹음 중입니다."); return; }
        RecorderService.Config c = new RecorderService.Config();
        c.id = call.getString("id");
        c.apiKey = call.getString("apiKey");
        c.liveModel = call.getString("liveModel");
        c.finalModel = call.getString("finalModel");
        c.interval = call.getInt("interval", 60);
        c.chunkSystem = call.getString("chunkSystem");
        c.chunkSchema = call.getString("chunkSchema");
        c.finalSystem = call.getString("finalSystem");
        c.finalHeader = call.getString("finalHeader", "");
        if (c.id == null || !c.id.matches("[A-Za-z0-9-]+") || c.apiKey == null || c.chunkSystem == null || c.chunkSchema == null) {
            call.reject("잘못된 요청입니다."); return;
        }
        RecorderService.pendingConfig = c;
        try {
            ContextCompat.startForegroundService(getContext(), new Intent(getContext(), RecorderService.class));
        } catch (Exception e) {
            call.reject("녹음을 시작할 수 없습니다: " + e.getMessage()); return;
        }
        JSObject r = new JSObject();
        r.put("audioPath", new File(getContext().getFilesDir(), "meetings/" + c.id + "/audio.m4a").getAbsolutePath());
        call.resolve(r);
    }

    @PluginMethod
    public void pause(PluginCall call) {
        RecorderService s = RecorderService.instance;
        if (s != null) s.pause();
        call.resolve();
    }

    @PluginMethod
    public void resume(PluginCall call) {
        RecorderService s = RecorderService.instance;
        if (s != null) s.resume();
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        RecorderService s = RecorderService.instance;
        if (s != null) s.requestStop();
        call.resolve();
    }

    /** id 없이: 현재 동작 중인 서비스 상태. id 있으면: 그 회의의 저장된 상태 */
    @PluginMethod
    public void getState(PluginCall call) {
        String id = call.getString("id");
        RecorderService s = RecorderService.instance;
        JSObject r = new JSObject();
        try {
            if (s != null && s.cfg != null && (id == null || id.equals(s.cfg.id))) {
                r.put("active", true);
                r.put("state", JSObject.fromJSONObject(s.state()));
            } else {
                r.put("active", false);
                if (id != null && id.matches("[A-Za-z0-9-]+")) {
                    File f = new File(getContext().getFilesDir(), "meetings/" + id + "/state.json");
                    if (f.exists()) {
                        String json = new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8);
                        r.put("state", JSObject.fromJSONObject(new JSONObject(json)));
                    }
                }
            }
            call.resolve(r);
        } catch (Exception e) {
            call.reject(e.getMessage());
        }
    }

    @PluginMethod
    public void deleteFiles(PluginCall call) {
        String id = call.getString("id");
        RecorderService s = RecorderService.instance;
        if (id == null || !id.matches("[A-Za-z0-9-]+") || (s != null && s.cfg != null && id.equals(s.cfg.id))) {
            call.reject("삭제할 수 없습니다."); return;
        }
        deleteRecursive(new File(getContext().getFilesDir(), "meetings/" + id));
        call.resolve();
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "notifPermissionCallback");
        } else call.resolve();
    }

    @PermissionCallback
    private void notifPermissionCallback(PluginCall call) { call.resolve(); }

    private static void deleteRecursive(File f) {
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) deleteRecursive(k);
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }

    // ---- 서비스 → JS 이벤트 ----
    @Override
    public void onTick(double elapsed, double level, boolean paused) {
        if (!visible) return; // 화면이 꺼져 있으면 보내지 않음
        long now = System.currentTimeMillis();
        if (now - lastTick < 90) return;
        lastTick = now;
        JSObject d = new JSObject();
        d.put("elapsed", elapsed);
        d.put("level", level);
        d.put("paused", paused);
        notifyListeners("tick", d);
    }

    @Override
    public void onUpdate(JSONObject state) {
        try { notifyListeners("update", JSObject.fromJSONObject(state)); } catch (Exception ignored) {}
    }
}
