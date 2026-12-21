// AI 회의 녹음기 (Android 앱) — Gemini API 사용, 서버 없이 휴대폰에서 동작
"use strict";
const $ = (id) => document.getElementById(id);
const fmt = (sec = 0) => `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;
const esc = (s = "") => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const EMOJI = /[\p{Extended_Pictographic}\uFE0F\u200D]\s?/gu;
const noEmoji = (t = "") => String(t).replace(EMOJI, "");
const md = (t) => DOMPurify.sanitize(marked.parse(noEmoji(t)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const Plugins = window.Capacitor?.Plugins || {};
// 안드로이드 앱에서는 네이티브 녹음 서비스 사용 (화면이 꺼져도 녹음·정리 계속)
const NativeRec = window.Capacitor?.isNativePlatform?.() && Plugins.MeetingRecorder ? Plugins.MeetingRecorder : null;
function toast(msg, ms = 2500) {
  const t = $("toast"); t.textContent = msg; t.classList.remove("hidden");
  clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.add("hidden"), ms);
}

// ===================== 설정 =====================
// gemini-flash-latest는 혼잡 시 회의록 한 번에 수 분이 걸려서(측정 235초) 기본값을 Flash-Lite로 (측정 2초)
const DEFAULTS = { apiKey: "", liveModel: "gemini-flash-lite-latest", finalModel: "gemini-flash-lite-latest", interval: 60, language: "한국어", v: 2 };
const settings = (() => {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem("settings") || "{}") }; } catch { return { ...DEFAULTS }; }
})();
const saveSettings = () => localStorage.setItem("settings", JSON.stringify(settings));
if ((settings.v || 1) < 2) { // 이전 버전 설정 이전: 느린 기본 모델 교체
  if (settings.finalModel === "gemini-flash-latest") settings.finalModel = DEFAULTS.finalModel;
  settings.v = 2; saveSettings();
}

// ===================== 저장소 (IndexedDB) =====================
const db = (() => {
  let dbp;
  const open = () => (dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open("meeting-recorder", 1);
    r.onupgradeneeded = () => { r.result.createObjectStore("meetings", { keyPath: "id" }); r.result.createObjectStore("audio"); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (store, mode, fn) => {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode); const req = fn(t.objectStore(store));
      t.oncomplete = () => res(req?.result); t.onerror = () => rej(t.error);
    });
  };
  return {
    all: () => tx("meetings", "readonly", (s) => s.getAll()),
    get: (id) => tx("meetings", "readonly", (s) => s.get(id)),
    put: (m) => tx("meetings", "readwrite", (s) => s.put({ ...m, updatedAt: Date.now() })),
    del: async (id) => { await tx("meetings", "readwrite", (s) => s.delete(id)); await tx("audio", "readwrite", (s) => s.delete(id)); },
    putAudio: (id, blob) => tx("audio", "readwrite", (s) => s.put(blob, id)),
    getAudio: (id) => tx("audio", "readonly", (s) => s.get(id)),
  };
})();

// ===================== Gemini API =====================
const GEMINI = "https://generativelanguage.googleapis.com/v1beta";
class GeminiError extends Error {
  constructor(msg, status, retryAfter) { super(msg); this.status = status; this.retryAfter = retryAfter; }
}
async function geminiFetch(path, body, signal) {
  if (!settings.apiKey) throw new GeminiError("설정에서 Gemini API 키를 입력해 주세요.", 0);
  let res;
  try {
    res = await fetch(`${GEMINI}/${path}`, {
      method: body ? "POST" : "GET", signal,
      headers: { "x-goog-api-key": settings.apiKey, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    if (e.name === "AbortError") throw e;
    throw new GeminiError("인터넷 연결을 확인해 주세요.", -1, 10);
  }
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    const delay = j.error?.details?.find((d) => d.retryDelay)?.retryDelay;
    const retryAfter = delay ? parseFloat(delay) : res.status === 429 ? 60 : res.status >= 500 ? 15 : 0;
    const msg = {
      400: "요청 오류: " + (j.error?.message || ""), 401: "API 키가 올바르지 않습니다.", 403: "API 키 권한이 없습니다 (키를 확인해 주세요).",
      404: "모델을 찾을 수 없습니다. 설정에서 다른 모델을 선택해 주세요.", 429: "무료 사용 한도에 도달했습니다. 잠시 후 자동으로 다시 시도합니다.",
    }[res.status] || (res.status >= 500 ? "Gemini 서버가 혼잡합니다. 잠시 후 다시 시도합니다." : j.error?.message || `오류 ${res.status}`);
    throw new GeminiError(msg, res.status, retryAfter);
  }
  return res;
}
const retryable = (e) => e instanceof GeminiError && (e.status === 429 || e.status >= 500 || e.status === -1);
const partsText = (cand) => (cand?.content?.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join("");

async function geminiJSON(model, body) {
  const res = await geminiFetch(`models/${model}:generateContent`, body);
  const j = await res.json();
  const cand = j.candidates?.[0];
  if (!cand) throw new GeminiError("AI가 응답하지 않았습니다 (" + (j.promptFeedback?.blockReason || "빈 응답") + ")", 0);
  return JSON.parse(partsText(cand));
}

async function geminiStream(model, body, onText, signal) {
  const res = await geminiFetch(`models/${model}:streamGenerateContent?alt=sse`, body, signal);
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = "", full = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const t = partsText(JSON.parse(line.slice(5)).candidates?.[0]);
      if (t) { full += t; onText(full); }
    }
  }
  return full;
}

async function listModels() {
  const res = await geminiFetch("models?pageSize=1000");
  const j = await res.json();
  return (j.models || [])
    .filter((m) => m.supportedGenerationMethods?.includes("generateContent") && /^models\/gemini/.test(m.name) &&
      !/(tts|image|embedding|robotics|computer-use|banana|live|customtools)/i.test(m.name))
    .map((m) => ({ id: m.name.replace("models/", ""), name: m.displayName }));
}

// ===================== 프롬프트 =====================
const CHUNK_SCHEMA = {
  type: "OBJECT",
  properties: {
    segments: { type: "ARRAY", items: { type: "OBJECT", properties: {
      start: { type: "NUMBER", description: "이 오디오 조각 시작 기준 발화 시작 시각(초)" },
      speaker: { type: "STRING" }, text: { type: "STRING" } }, required: ["start", "speaker", "text"] } },
    notes: { type: "STRING", description: "지금까지 회의 전체를 정리한 마크다운 노트" },
  },
  required: ["segments", "notes"],
};
const CHUNK_SYSTEM = () => `당신은 회의를 실시간으로 받아 적고 정리하는 기록 담당자입니다. 회의 언어: ${settings.language}.
매번 회의 오디오의 다음 조각(약 ${settings.interval}초)이 주어집니다. 두 가지를 JSON으로 반환합니다.

1) segments: 이 조각의 발화를 빠짐없이 받아 적기
 - 말한 그대로 적되 "음, 어" 같은 군말은 뺍니다. 들리지 않는 내용은 지어내지 않습니다.
 - speaker: 목소리로 화자를 구분해 "화자1", "화자2"…로 표시합니다. 이전 전사에 나온 화자와 같은 사람이면 같은 이름을 씁니다. 이름이 언급되면 이름을 써도 됩니다.
 - 조각 경계에서 잘린 말은 들린 만큼만 적습니다. 말소리가 없으면 빈 배열.
2) notes: 이전 노트에 이번 내용을 반영한 "회의 전체" 노트 (한국어 마크다운, 내용 없는 섹션은 생략)
 ## 현재 논의 주제
 ## 주요 내용
 ## 결정 사항
 ## 할 일 (담당자/기한 언급 시 함께)
 ## 미해결 질문
 새 내용이 없으면 이전 노트를 그대로 반환합니다.`;

const FINAL_SYSTEM = `당신은 숙련된 회의록 작성자입니다. AI 전사(오류가 있을 수 있음)를 바탕으로 공유 가능한 한국어 회의록을 마크다운으로 작성합니다.

# (회의 내용을 잘 나타내는 제목)
**일시:** … · **길이:** … · **참석자:** (화자 표기 기준)

## 한 줄 요약
## 핵심 요약 (3~6개 불릿)
## 논의 내용 (주제별 소제목 + 상세 불릿, 근거 시점 [mm:ss] 표기)
## 결정 사항
## 액션 아이템 (표: | 할 일 | 담당자 | 기한 |, 언급 없으면 "-")
## 미해결 이슈 / 후속 논의
## 키워드

전사에 근거한 내용만 쓰고, 추측은 "(추정)"으로 표시합니다. 회의록 본문만 출력합니다.`;

const transcriptText = (segs) => segs.map((s) => `[${fmt(s.t)}] ${s.speaker ? s.speaker + ": " : ""}${s.text}`).join("\n");

// ===================== 오디오 =====================
const TARGET_RATE = 16000;
function downsample(f32, rate) {
  const ratio = rate / TARGET_RATE, len = Math.floor(f32.length / ratio), out = new Int16Array(len);
  for (let i = 0; i < len; i++) {
    const a = Math.floor(i * ratio), b = Math.min(f32.length, Math.floor((i + 1) * ratio));
    let sum = 0; for (let j = a; j < b; j++) sum += f32[j];
    const v = Math.max(-1, Math.min(1, sum / Math.max(1, b - a)));
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  return out;
}
function wavBlob(chunks) {
  const n = chunks.reduce((a, c) => a + c.length, 0), buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVE"); w(12, "fmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, TARGET_RATE, true); v.setUint32(28, TARGET_RATE * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, "data"); v.setUint32(40, n * 2, true);
  let o = 44; for (const c of chunks) { new Int16Array(buf, o, c.length).set(c); o += c.length * 2; }
  return new Blob([buf], { type: "audio/wav" });
}
const blobToBase64 = (blob) => new Promise((res, rej) => {
  const r = new FileReader(); r.onload = () => res(r.result.split(",")[1]); r.onerror = () => rej(r.error); r.readAsDataURL(blob);
});

// ===================== 웹(아이폰) 지원 =====================
const IS_IOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
let wakeLock = null;
async function holdWakeLock() {
  try { if ("wakeLock" in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request("screen"); wakeLock.addEventListener("release", () => (wakeLock = null)); } } catch {}
}
function releaseWakeLock() { try { wakeLock?.release(); } catch {} wakeLock = null; }
// 웹 녹음 중 화면이 꺼지거나 다른 앱으로 가면 iOS가 녹음을 멈춤 → 돌아오면 이어서 녹음하고 알려줌
let hiddenAt = 0;
document.addEventListener("visibilitychange", () => {
  if (NativeRec || !rec.running) return;
  if (document.hidden) { hiddenAt = Date.now(); return; }
  holdWakeLock();
  if (rec.ctx && rec.ctx.state !== "running") rec.ctx.resume().catch(() => {});
  const gap = hiddenAt ? (Date.now() - hiddenAt) / 1000 : 0;
  hiddenAt = 0;
  if (gap > 3) {
    const msg = `화면이 꺼져 있던 약 ${Math.round(gap)}초 동안은 녹음되지 않았을 수 있습니다.`;
    toast(msg, 5000); setStatus(msg);
  }
});
// 홈 화면 앱의 저장 공간이 지워지지 않도록 요청
if (!NativeRec) navigator.storage?.persist?.().catch(() => {});
// 오프라인에서도 열리도록 (안드로이드 앱 안에서는 사용 안 함)
if (!NativeRec && "serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});

// ===================== 녹음 =====================
const rec = {
  meeting: null, running: false, paused: false, stream: null, mediaRecorder: null, chunks: [], ctx: null, proc: null,
  startedAt: 0, pausedTotal: 0, pausedAt: 0,
  pcm: [], pcmLen: 0, pcmStart: 0, // 아직 AI로 보내지 않은 오디오
  busy: false, nextTry: 0, tick: null, clock: null, level: 0,
};
const elapsed = () => rec.startedAt ? ((rec.paused ? rec.pausedAt : Date.now()) - rec.startedAt - rec.pausedTotal) / 1000 : 0;
const pcmSeconds = () => rec.pcmLen / TARGET_RATE;
const setStatus = (t) => ($("recStatus").textContent = t);

async function startRecording() {
  if (!settings.apiKey) { toast("먼저 설정에서 Gemini API 키를 입력해 주세요."); return go("#/settings"); }
  if (NativeRec) return startNative();
  // iOS Safari는 버튼을 누른 순간에 만든 오디오만 허용하므로 await 전에 생성
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  try {
    rec.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (e) {
    ctx.close();
    return setStatus(IS_IOS ? "마이크 권한이 필요합니다. 설정 → Safari → 마이크(또는 이 앱)에서 허용해 주세요."
      : "마이크 권한이 필요합니다. 휴대폰 설정 → 앱 → 권한에서 마이크를 허용해 주세요.");
  }
  const now = new Date();
  rec.meeting = { id: `${now.getTime()}`, title: $("titleInput").value.trim() || `회의 ${now.toLocaleString("ko-KR")}`,
    autoTitle: !$("titleInput").value.trim(), createdAt: now.getTime(), duration: 0, segments: [], liveNotes: "", minutes: "", hasAudio: false };
  await db.put(rec.meeting);
  Object.assign(rec, { running: true, paused: false, chunks: [], startedAt: Date.now(), pausedTotal: 0, pcm: [], pcmLen: 0, pcmStart: 0, busy: false, nextTry: 0 });

  // 1) 전체 녹음 파일 (재생·공유용)
  const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"].find((t) => window.MediaRecorder?.isTypeSupported(t));
  rec.mediaRecorder = new MediaRecorder(rec.stream, mime ? { mimeType: mime } : undefined);
  rec.mediaRecorder.ondataavailable = (e) => e.data.size && rec.chunks.push(e.data);
  rec.mediaRecorder.start(1000);

  // 2) AI 전송용 16kHz PCM + 레벨 미터
  rec.ctx = ctx;
  if (ctx.state !== "running") ctx.resume().catch(() => {});
  const src = rec.ctx.createMediaStreamSource(rec.stream);
  const analyser = rec.ctx.createAnalyser(); analyser.fftSize = 256; src.connect(analyser);
  rec.proc = rec.ctx.createScriptProcessor(4096, 1, 1);
  rec.proc.onaudioprocess = (e) => {
    if (!rec.running || rec.paused) return;
    const f = e.inputBuffer.getChannelData(0);
    let sq = 0; for (let i = 0; i < f.length; i += 4) sq += f[i] * f[i];
    rec.level = Math.sqrt(sq / (f.length / 4)); // 최근 음량 (말 멈춤 감지용)
    const d = downsample(f, rec.ctx.sampleRate);
    rec.pcm.push(d); rec.pcmLen += d.length;
  };
  const mute = rec.ctx.createGain(); mute.gain.value = 0;
  src.connect(rec.proc); rec.proc.connect(mute); mute.connect(rec.ctx.destination);
  drawMeter(analyser);

  rec.clock = setInterval(() => {
    const t = fmt(elapsed()); $("timer").textContent = t; $("bannerTime").textContent = t;
  }, 250);
  rec.tick = setInterval(() => {
    // 주기가 지나면 말이 잠깐 멈춘 순간에 잘라 보냄 (문장이 중간에 잘리지 않도록, 최대 8초 대기)
    const sec = pcmSeconds(), quiet = rec.level < 0.015;
    if (!rec.paused && Date.now() >= rec.nextTry && (sec >= settings.interval + 8 || (sec >= settings.interval && quiet))) processPending();
  }, 1000);

  Plugins.KeepAwake?.keepAwake().catch(() => {});
  holdWakeLock();
  const track = rec.stream.getAudioTracks()[0];
  if (track) track.onended = () => { if (rec.running && !NativeRec) { toast("마이크가 끊겨 지금까지의 녹음을 저장합니다.", 4000); stopRecording(); } };
  $("timer").classList.add("on");
  $("startBtn").classList.add("hidden"); $("pauseBtn").disabled = false; $("stopBtn").classList.remove("hidden");
  $("titleInput").disabled = false;
  $("live-transcript").innerHTML = `<p class="muted">약 ${settings.interval}초마다 AI가 받아 적습니다…</p>`;
  $("liveNotesBody").innerHTML = `<p class="muted">첫 전사 후 노트가 표시됩니다.</p>`;
  setStatus(IS_IOS ? "녹음 중 · 화면을 잠그거나 다른 앱으로 가면 녹음이 멈춥니다" : "녹음 중");
  setRecTag("live");
}

function drawMeter(analyser) {
  const data = new Uint8Array(analyser.frequencyBinCount), c = $("meter"), g = c.getContext("2d");
  const color = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#3b5bdb";
  const draw = () => {
    g.clearRect(0, 0, c.width, c.height);
    if (!rec.running) return;
    analyser.getByteFrequencyData(data);
    const bars = 48, w = c.width / bars; g.fillStyle = color;
    for (let i = 0; i < bars; i++) {
      const v = rec.paused ? 3 : (data[i * 2] / 255) * c.height;
      g.fillRect(i * w + 2, (c.height - v) / 2, w - 4, Math.max(3, v));
    }
    requestAnimationFrame(draw);
  };
  draw();
}

// 쌓인 오디오를 Gemini로 보내 전사 + 노트 갱신
async function processPending() {
  if (rec.busy || !rec.pcmLen || !rec.meeting) return true;
  rec.busy = true;
  const meeting = rec.meeting;
  const maxLen = TARGET_RATE * 600; // 한 번에 최대 10분
  const take = []; let len = 0;
  while (rec.pcm.length && len + rec.pcm[0].length <= maxLen) { const c = rec.pcm.shift(); take.push(c); len += c.length; }
  if (!take.length) { const c = rec.pcm.shift(); take.push(c); len = c.length; }
  rec.pcmLen -= len;
  const start = rec.pcmStart, dur = len / TARGET_RATE;
  rec.pcmStart += dur;
  setStatus("AI 받아 적는 중…");

  try {
    const data = await blobToBase64(wavBlob(take));
    const prev = meeting.segments.slice(-20);
    const out = await geminiJSON(settings.liveModel, {
      systemInstruction: { parts: [{ text: CHUNK_SYSTEM() }] },
      contents: [{ role: "user", parts: [
        { text: (meeting.liveNotes ? `<이전 노트>\n${meeting.liveNotes}\n</이전 노트>\n\n` : "") +
          (prev.length ? `<직전 전사 (화자 구분 참고용)>\n${transcriptText(prev)}\n</직전 전사>\n\n` : "") +
          `다음은 회의 ${fmt(start)}~${fmt(start + dur)} 구간 오디오입니다.` },
        { inlineData: { mimeType: "audio/wav", data } },
      ] }],
      generationConfig: { responseMimeType: "application/json", responseSchema: CHUNK_SCHEMA, temperature: 0.2 },
    });
    for (const s of out.segments || []) {
      if (!s.text?.trim()) continue;
      meeting.segments.push({ t: start + Math.min(Math.max(0, +s.start || 0), dur), speaker: s.speaker || "", text: s.text.trim() });
    }
    if (out.notes?.trim()) meeting.liveNotes = out.notes.trim();
    meeting.duration = Math.max(meeting.duration, elapsed());
    await db.put(meeting);
    renderLive(meeting);
    setStatus(rec.running ? "녹음 중" : "");
    return true;
  } catch (e) {
    // 실패한 오디오는 앞에 되돌려 놓고 나중에 다시 보냄
    rec.pcm.unshift(...take); rec.pcmLen += len; rec.pcmStart = start;
    const wait = retryable(e) ? (e.retryAfter || 30) : 60;
    rec.nextTry = Date.now() + wait * 1000;
    setStatus(`${e.message} (${Math.round(wait)}초 후 재시도)`);
    return false;
  } finally {
    rec.busy = false;
  }
}

function renderLive(m) {
  const box = $("live-transcript");
  box.innerHTML = m.segments.length ? m.segments.map(lineHTML).join("") : `<p class="muted">아직 인식된 말이 없습니다.</p>`;
  if (!$("view-record").classList.contains("hidden")) window.scrollTo({ top: document.body.scrollHeight });
  if (m.liveNotes) $("liveNotesBody").innerHTML = md(m.liveNotes);
}
const lineHTML = (s) => `<div class="line"><span class="ts" data-t="${s.t}">${fmt(s.t)}</span>${s.speaker ? `<span class="sp">${esc(s.speaker)}</span>` : ""}${esc(s.text)}</div>`;

function setPauseIcon(paused) {
  $("pauseBtn").innerHTML = `<svg class="ic"><use href="#i-${paused ? "play" : "pause"}"/></svg>`;
  $("pauseBtn").setAttribute("aria-label", paused ? "계속 녹음" : "일시정지");
}
// 녹음 화면 상단 태그: 대기 / 녹음 중 / 일시정지
function setRecTag(state) {
  const t = $("recTag");
  t.className = "tag" + (state === "live" ? " live" : "");
  t.innerHTML = state === "live" ? `<span class="live-dot"></span>녹음 중` : state === "paused" ? "일시정지" : "대기 중";
}
function pauseUI(paused) {
  setPauseIcon(paused);
  setRecTag(paused ? "paused" : "live");
  setStatus(paused ? "일시정지됨" : "녹음 중");
}
async function togglePause() {
  if (NativeRec) {
    try { rec.paused ? await NativeRec.resume() : await NativeRec.pause(); } catch {}
    rec.paused = !rec.paused; pauseUI(rec.paused); return;
  }
  if (!rec.paused) {
    rec.paused = true; rec.pausedAt = Date.now(); rec.mediaRecorder.pause();
    pauseUI(true);
  } else {
    rec.pausedTotal += Date.now() - rec.pausedAt; rec.paused = false; rec.mediaRecorder.resume();
    pauseUI(false);
  }
}

async function stopRecording() {
  if (!rec.running) return;
  if (NativeRec) return stopNative();
  if (rec.paused) togglePause();
  $("stopBtn").disabled = true; $("pauseBtn").disabled = true;
  const meeting = rec.meeting, duration = elapsed();
  rec.running = false;
  clearInterval(rec.clock); clearInterval(rec.tick);
  const blob = await new Promise((resolve) => {
    rec.mediaRecorder.onstop = () => resolve(new Blob(rec.chunks, { type: rec.mediaRecorder.mimeType || "audio/webm" }));
    rec.mediaRecorder.stop();
  });
  rec.stream.getTracks().forEach((t) => t.stop());
  rec.proc.disconnect(); rec.ctx.close();
  Plugins.KeepAwake?.allowSleep().catch(() => {});
  releaseWakeLock();

  meeting.duration = duration;
  meeting.hasAudio = blob.size > 0; meeting.audioType = blob.type;
  if ($("titleInput").value.trim()) { meeting.title = $("titleInput").value.trim(); meeting.autoTitle = false; }
  meeting.phase = rec.pcmLen > 0 ? "transcribing" : "summarizing";
  meeting.status = "";
  await db.putAudio(meeting.id, blob);
  await db.put(meeting);

  // 바로 결과 화면으로 이동 (진행 상황 표시)
  $("bannerTime").textContent = "00:00"; $("recBanner").classList.add("hidden");
  resetRecordUI();
  go(`#/m/${meeting.id}`, true);

  // 남은 오디오 마저 전사 (한도 초과 시 기다렸다 재시도, 최대 5회)
  for (let attempt = 0; rec.pcmLen > 0 && attempt < 5; ) {
    const waitMs = rec.nextTry - Date.now();
    if (waitMs > 0) {
      meeting.status = `${$("recStatus").textContent.replace(/\(.*$/, "")} ${Math.ceil(waitMs / 1000)}초 후 다시 시도합니다`;
      renderProgress(meeting); await sleep(1000); continue;
    }
    meeting.status = ""; renderProgress(meeting);
    if (!(await processPending())) attempt++;
  }
  if (rec.pcmLen > 0) toast("마지막 일부 구간은 한도 문제로 전사하지 못했습니다. 녹음 파일은 저장되었습니다.", 5000);
  rec.meeting = null; rec.pcm = []; rec.pcmLen = 0;

  meeting.phase = "done"; meeting.status = "";
  await db.put(meeting);
  if (current?.id === meeting.id) await showDetail(meeting.id);
  if (meeting.segments.length) generateMinutes(meeting.id);
}

// ---------------- 네이티브(안드로이드) 녹음 ----------------
async function startNative() {
  const now = new Date(), id = `${now.getTime()}`;
  const title = $("titleInput").value.trim();
  try { await NativeRec.requestNotificationPermission(); } catch {}
  setStatus("시작하는 중…");
  let res;
  try {
    res = await NativeRec.start({
      id, apiKey: settings.apiKey, liveModel: settings.liveModel, finalModel: settings.finalModel, interval: settings.interval,
      chunkSystem: CHUNK_SYSTEM(), chunkSchema: JSON.stringify(CHUNK_SCHEMA), finalSystem: FINAL_SYSTEM,
      finalHeader: `회의 일시: ${now.toLocaleString("ko-KR")}\n회의 길이: {DURATION}\n회의 언어: ${settings.language}`,
    });
  } catch (e) {
    return setStatus(e.message || String(e));
  }
  const m = { id, title: title || `회의 ${now.toLocaleString("ko-KR")}`, autoTitle: !title, createdAt: now.getTime(), duration: 0,
    segments: [], liveNotes: "", minutes: "", hasAudio: false, native: true, audioPath: res.audioPath, phase: "recording" };
  await db.put(m);
  rec.meeting = m; rec.running = true; rec.paused = false; rec.levels = [];
  startNativeUI();
}

function startNativeUI() {
  $("timer").classList.toggle("on", !rec.paused);
  $("startBtn").classList.add("hidden"); $("pauseBtn").disabled = false; $("stopBtn").classList.remove("hidden");
  setPauseIcon(rec.paused); $("pauseBtn").disabled = false;
  setRecTag(rec.paused ? "paused" : "live");
  $("live-transcript").innerHTML = `<p class="muted">약 ${settings.interval}초마다 AI가 받아 적습니다… (화면을 꺼도 계속됩니다)</p>`;
  $("liveNotesBody").innerHTML = `<p class="muted">첫 전사 후 노트가 표시됩니다.</p>`;
  setStatus(rec.paused ? "일시정지됨" : "화면을 꺼도 계속 녹음됩니다");
  drawLevels();
}

function drawLevels() {
  const c = $("meter"), g = c.getContext("2d");
  const color = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#3b5bdb";
  const draw = () => {
    g.clearRect(0, 0, c.width, c.height);
    if (!rec.running) return;
    const bars = 48, w = c.width / bars; g.fillStyle = color;
    const lv = rec.levels || [];
    for (let i = 0; i < bars; i++) {
      const v = Math.min(1, (lv[lv.length - bars + i] || 0) * 6) * c.height;
      g.fillRect(i * w + 2, (c.height - v) / 2, w - 4, Math.max(3, v));
    }
    requestAnimationFrame(draw);
  };
  draw();
}

async function stopNative() {
  $("stopBtn").disabled = true; $("pauseBtn").disabled = true;
  const m = rec.meeting;
  if ($("titleInput").value.trim()) { m.title = $("titleInput").value.trim(); m.autoTitle = false; }
  m.phase = "transcribing"; m.status = "남은 녹음을 받아 적는 중…";
  await db.put(m);
  try { await NativeRec.stop(); } catch {}
  rec.running = false; rec.meeting = null;
  $("recBanner").classList.add("hidden");
  resetRecordUI();
  go(`#/m/${m.id}`, true);
}

function mergeState(m, st) {
  if (Array.isArray(st.segments)) m.segments = st.segments;
  if (st.notes) m.liveNotes = st.notes;
  if (st.minutes) m.minutes = st.minutes;
  if (st.phase) m.phase = st.phase === "paused" ? "recording" : st.phase;
  m.status = st.status || "";
  if (st.elapsed) m.duration = Math.max(m.duration || 0, st.elapsed);
  if (st.audioPath) m.audioPath = st.audioPath;
  if (st.hasAudio !== undefined) m.hasAudio = st.hasAudio;
  if (st.error) m.error = st.error;
  if (m.minutes && m.autoTitle) {
    const h1 = m.minutes.match(/^#\s+(.+)$/m);
    if (h1) { m.title = h1[1].replace(/[*_]/g, "").trim(); m.autoTitle = false; }
  }
  return m;
}

// 서비스에서 온 상태를 화면·저장소에 반영
async function applyNativeState(st) {
  if (!st?.id) return;
  const m = rec.meeting?.id === st.id ? rec.meeting : current?.id === st.id ? current : await db.get(st.id);
  if (!m) return;
  const wasDone = m.phase === "done";
  mergeState(m, st);
  await db.put(m);
  if (rec.meeting?.id === st.id && rec.running) {
    renderLive(m);
    if (st.phase === "recording" || st.phase === "paused") setStatus(st.status ? st.status : (st.phase === "paused" ? "일시정지됨" : "화면을 꺼도 계속 녹음됩니다"));
  }
  if (current?.id === st.id) {
    if (m.phase === "done" && !wasDone) showDetail(st.id);
    else renderProgress(m);
  }
}

async function nativeBoot() {
  NativeRec.addListener("tick", (d) => {
    if (!rec.running) return;
    rec.nativeElapsed = d.elapsed;
    const t = fmt(d.elapsed); $("timer").textContent = t; $("bannerTime").textContent = t;
    (rec.levels ||= []).push(d.paused ? 0 : d.level); if (rec.levels.length > 200) rec.levels.splice(0, 100);
  });
  NativeRec.addListener("update", (st) => applyNativeState(st));
  await syncNative();
}

// 앱을 다시 열었을 때 서비스 상태와 맞추기
async function syncNative() {
  let active = false, state = null;
  try { ({ active, state } = await NativeRec.getState({})); } catch {}
  if (active && state) {
    let m = await db.get(state.id);
    if (!m) m = { id: state.id, title: `회의 ${new Date(+state.id).toLocaleString("ko-KR")}`, autoTitle: true, createdAt: +state.id,
      duration: 0, segments: [], liveNotes: "", minutes: "", native: true };
    mergeState(m, state); await db.put(m);
    if ((state.phase === "recording" || state.phase === "paused") && !rec.running) {
      rec.meeting = m; rec.running = true; rec.paused = !!state.paused; rec.levels = [];
      startNativeUI(); renderLive(m);
      if (!location.hash.startsWith("#/record")) go("#/record");
    }
  }
  // 앱이 꺼져 있는 동안 끝난 회의 결과 가져오기
  for (const m of await db.all()) {
    if (!m.native || m.phase === "done" || (active && state?.id === m.id)) continue;
    try {
      const r = await NativeRec.getState({ id: m.id });
      if (r.state) mergeState(m, r.state);
    } catch {}
    if (m.phase !== "done") { m.phase = "done"; m.status = "앱이 중간에 종료되어 일부만 저장되었을 수 있습니다."; }
    await db.put(m);
    if (current?.id === m.id) showDetail(m.id);
  }
}
document.addEventListener("visibilitychange", () => { if (NativeRec && !document.hidden) syncNative(); });

function resetRecordUI() {
  $("timer").classList.remove("on"); $("timer").textContent = "00:00";
  $("startBtn").classList.remove("hidden"); $("pauseBtn").disabled = true; $("stopBtn").classList.add("hidden");
  $("stopBtn").disabled = false; $("pauseBtn").disabled = true; setPauseIcon(false); setRecTag("idle");
  $("titleInput").value = ""; setStatus("");
  $("live-transcript").innerHTML = `<p class="muted">녹음을 시작하면 약 1분 단위로 AI가 받아 적습니다.</p>`;
  $("liveNotesBody").innerHTML = `<p class="muted">AI가 녹음 내용을 주기적으로 정리합니다.</p>`;
}

$("startBtn").onclick = startRecording;
$("notesToggle").onclick = () => selectPane(document.querySelector('.seg[data-pane="live-notes"]').classList.contains("active") ? "live-transcript" : "live-notes");
$("pauseBtn").onclick = togglePause;
$("stopBtn").onclick = stopRecording;
$("fab").onclick = () => go("#/record");
$("recBanner").onclick = () => go("#/record");

// ===================== 회의록 생성 =====================
let current = null, minutesAbort = null;
async function generateMinutes(id, instructions = "") {
  const m = await db.get(id);
  if (!m?.segments.length) return toast("전사된 내용이 없습니다.");
  const box = $("minutes"), btn = $("regenBtn");
  const visible = () => current?.id === id;
  btn.disabled = true; btn.textContent = "작성 중…";
  box.innerHTML = `<p class="muted cursor">AI가 회의록을 작성하고 있습니다</p>`;
  minutesAbort = new AbortController();
  const body = {
    systemInstruction: { parts: [{ text: FINAL_SYSTEM }] },
    contents: [{ role: "user", parts: [{ text:
      `회의 일시: ${new Date(m.createdAt).toLocaleString("ko-KR")}\n회의 길이: ${fmt(m.duration)}\n회의 언어: ${settings.language}\n\n` +
      `<회의 전사>\n${transcriptText(m.segments)}\n</회의 전사>\n\n` +
      (m.liveNotes ? `<회의 중 노트>\n${m.liveNotes}\n</회의 중 노트>\n\n` : "") +
      (instructions ? `추가 요청사항: ${instructions}\n\n` : "") + "회의록을 작성해 주세요." }] }],
    generationConfig: { temperature: 0.3 },
  };
  for (let attempt = 1; ; attempt++) {
    try {
      const text = await geminiStream(settings.finalModel, body, (t) => { if (visible()) box.innerHTML = md(t) + `<span class="cursor"></span>`; }, minutesAbort.signal);
      m.minutes = text.trim();
      const h1 = m.minutes.match(/^#\s+(.+)$/m);
      if (h1 && m.autoTitle) { m.title = h1[1].replace(/[*_]/g, "").trim(); m.autoTitle = false; }
      await db.put(m);
      if (visible()) { current = m; box.innerHTML = md(m.minutes); $("detailTitle").value = noEmoji(m.title); fitTitle(); setDetailHead(m); }
      break;
    } catch (e) {
      if (e.name === "AbortError") break;
      if (retryable(e) && attempt < 4) {
        const w = Math.min(e.retryAfter || 20, 90);
        if (visible()) box.innerHTML = `<p class="muted">${esc(e.message)} ${Math.round(w)}초 후 다시 시도합니다 (${attempt}/3)</p>`;
        await sleep(w * 1000); continue;
      }
      if (visible()) box.innerHTML = (m.minutes ? md(m.minutes) : "") + `<p class="err">${esc(e.message)}</p>`;
      break;
    }
  }
  btn.disabled = false; btn.textContent = "다시 생성";
}

// ===================== 화면 =====================
const VIEWS = ["home", "record", "detail", "settings"];
function show(name) {
  VIEWS.forEach((v) => $(`view-${v}`).classList.toggle("hidden", v !== name));
  $("recBanner").classList.toggle("hidden", !(rec.running && name !== "record"));
  $("menu").classList.add("hidden");
  window.scrollTo(0, 0);
}
function go(hash, replace) { replace ? location.replace(hash) : (location.hash = hash); }
document.addEventListener("click", (e) => { const g = e.target.closest("[data-go]"); if (g) { e.preventDefault(); history.length > 1 && g.classList.contains("back") ? history.back() : go(g.dataset.go); } });

async function route() {
  const h = location.hash || "#/";
  if (h.startsWith("#/m/")) return showDetail(h.slice(4));
  if (h === "#/record") { show("record"); $("recMeta").textContent = `Gemini · ${settings.interval}초 단위`; if (rec.meeting) renderLive(rec.meeting); return; }
  if (h === "#/settings") return showSettings();
  show("home"); renderList();
}
window.addEventListener("hashchange", route);

// 홈: 날짜 원형 버튼 + 회의 카드
const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
const WEEK = ["일", "월", "화", "수", "목", "금", "토"];
const home = { day: null, query: "" };
function durLabel(sec = 0) {
  const m = Math.floor(sec / 60), s = Math.round(sec % 60);
  return m >= 60 ? `${Math.floor(m / 60)}시간 ${m % 60}분` : m ? `${m}분 ${s}초` : `${s}초`;
}
function excerptOf(m) {
  const pick = (text, re) => { const x = noEmoji(text || "").match(re); return x && x[1].trim(); };
  return pick(m.minutes, /##\s*한 줄 요약\s*\n+([^\n#]+)/) ||
    pick(m.liveNotes, /^\s*[-*]\s+(.+)$/m) ||
    (m.segments?.[0]?.text) || "";
}
function cardTag(m) {
  if (rec.running && rec.meeting?.id === m.id) return `<span class="tag live"><span class="live-dot"></span>녹음 중</span>`;
  if (["transcribing", "summarizing"].includes(m.phase)) return `<span class="tag">정리 중</span>`;
  return m.minutes ? `<span class="tag done">회의록</span>` : `<span class="tag">녹음</span>`;
}
async function renderList() {
  $("keyWarning").classList.toggle("hidden", !!settings.apiKey);
  const all = (await db.all()).sort((a, b) => b.createdAt - a.createdAt);

  // 날짜 원형: 회의가 있었던 날 + 오늘
  const counts = new Map(), today = dayKey(Date.now());
  for (const m of all) counts.set(dayKey(m.createdAt), (counts.get(dayKey(m.createdAt)) || 0) + 1);
  if (!counts.has(today)) counts.set(today, 0);
  const days = [...counts.keys()].map((k) => { const [y, mo, d] = k.split("-").map(Number); return { k, date: new Date(y, mo - 1, d) }; })
    .sort((a, b) => a.date - b.date).slice(-30);
  $("dayStrip").innerHTML = days.map(({ k, date }) => {
    const n = counts.get(k), isToday = k === today;
    return `<button class="day glass${isToday ? " today" : ""}${home.day === k ? " selected" : ""}${n ? "" : " empty"}" data-day="${k}">
      <span class="dw">${isToday ? "오늘" : WEEK[date.getDay()]}</span><span class="dn">${date.getDate()}</span><span class="dc">${n}건</span></button>`;
  }).join("");
  $("dayStrip").scrollLeft = $("dayStrip").scrollWidth;

  const q = home.query.trim().toLowerCase();
  const list = all.filter((m) => (!home.day || dayKey(m.createdAt) === home.day) &&
    (!q || [m.title, m.minutes, m.liveNotes].some((t) => (t || "").toLowerCase().includes(q))));
  const total = list.length;
  $("meetingList").innerHTML = total ? list.map((m, i) => {
    const d = new Date(m.createdAt), ex = excerptOf(m);
    return `<li class="card glass mcard" data-id="${m.id}">
      <div class="hero-row">${cardTag(m)}<span class="meta">${i + 1} of ${total}</span></div>
      <h2>${esc(noEmoji(m.title))}</h2>
      <div class="sub">${d.toLocaleDateString("ko-KR", { month: "long", day: "numeric", weekday: "short" })} ${d.toLocaleTimeString("ko-KR", { hour: "numeric", minute: "2-digit" })} · ${durLabel(m.duration)}</div>
      ${ex ? `<div class="rule"></div><div class="label">${m.minutes ? "한 줄 요약" : "내용"}</div><div class="excerpt">${esc(ex)}</div>` : ""}
    </li>`;
  }).join("")
    : `<li class="card glass empty-card"><h2>${all.length ? "해당하는 회의가 없습니다" : "아직 녹음이 없습니다"}</h2>
       <p class="muted">${all.length ? "다른 날짜를 고르거나 검색어를 바꿔 보세요." : "아래 ‘새 녹음’을 눌러 첫 회의를 기록해 보세요."}</p></li>`;
}
$("meetingList").onclick = (e) => { const li = e.target.closest("li[data-id]"); if (li) go(`#/m/${li.dataset.id}`); };
$("dayStrip").onclick = (e) => {
  const b = e.target.closest("[data-day]"); if (!b) return;
  home.day = home.day === b.dataset.day ? null : b.dataset.day; renderList();
};
$("showAllBtn").onclick = () => { home.day = null; home.query = ""; $("searchInput").value = ""; $("searchBox").classList.add("hidden"); renderList(); };
$("searchBtn").onclick = () => { $("searchBox").classList.remove("hidden"); $("searchInput").focus(); };
$("searchClose").onclick = () => { home.query = ""; $("searchInput").value = ""; $("searchBox").classList.add("hidden"); renderList(); };
$("searchInput").oninput = () => { home.query = $("searchInput").value; renderList(); };

let audioUrl = null;
async function showDetail(id) {
  const m = await db.get(id);
  if (!m) return go("#/", true);
  current = m; show("detail");
  $("detailTitle").value = noEmoji(m.title); fitTitle();
  setDetailHead(m);
  if (audioUrl?.startsWith("blob:")) URL.revokeObjectURL(audioUrl);
  if (m.native) {
    audioUrl = m.hasAudio && m.audioPath ? window.Capacitor.convertFileSrc("file://" + m.audioPath) : null;
  } else {
    const blob = m.hasAudio ? await db.getAudio(id) : null;
    audioUrl = blob ? URL.createObjectURL(blob) : null;
  }
  $("playerBox").classList.toggle("hidden", !audioUrl);
  resetPlayer();
  if (audioUrl) $("player").src = audioUrl;
  $("minutes").innerHTML = m.minutes ? md(m.minutes)
    : `<p class="muted">${m.segments.length ? "‘생성’을 눌러 AI 회의록을 만드세요." : "전사된 내용이 없습니다."}</p>`;
  $("regenBtn").textContent = m.minutes ? "다시 생성" : "생성";
  $("regenBtn").disabled = !m.segments.length;
  if (m.status && m.phase === "done" && !m.minutes) $("minutes").innerHTML += `<p class="muted">${esc(noEmoji(m.status))}</p>`;
  $("detailNotes").innerHTML = m.liveNotes ? md(m.liveNotes) : `<p class="muted">실시간 노트가 없습니다.</p>`;
  $("detailTranscript").innerHTML = m.segments.length ? m.segments.map(lineHTML).join("") : `<p class="muted">전사 내용이 없습니다.</p>`;
  selectPane("d-minutes");
  renderProgress(m);
}

function setDetailHead(m) {
  const busy = ["transcribing", "summarizing"].includes(m.phase);
  $("detailTag").className = "tag" + (busy ? "" : m.minutes ? " done" : "");
  $("detailTag").textContent = busy ? "정리 중" : m.minutes ? "회의록" : "녹음";
  const d = new Date(m.createdAt);
  $("detailMeta").textContent = `${d.toLocaleDateString("ko-KR", { month: "long", day: "numeric" })} · ${durLabel(m.duration)} · ${m.segments.length}문장`;
}
function fitTitle() { const t = $("detailTitle"); t.style.height = "auto"; t.style.height = t.scrollHeight + "px"; }
$("detailTitle").addEventListener("input", fitTitle);
$("detailTitle").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); e.target.blur(); } });
$("detailTitle").addEventListener("blur", () => $("detailTitle").dispatchEvent(new Event("change")));

// ---------- 녹음 재생기 ----------
const player = $("player");
function resetPlayer() { player.pause(); $("seek").value = 0; $("seek").style.setProperty("--p", "0%"); $("playTime").textContent = "00:00"; setPlayIcon(false); }
function setPlayIcon(playing) { $("playBtn").innerHTML = `<svg class="ic"><use href="#i-${playing ? "pause" : "play"}"/></svg>`; }
$("playBtn").onclick = () => (player.paused ? player.play().catch(() => toast("재생할 수 없습니다.")) : player.pause());
player.onplay = () => setPlayIcon(true);
player.onpause = player.onended = () => setPlayIcon(false);
player.ontimeupdate = () => {
  const d = isFinite(player.duration) && player.duration > 0 ? player.duration : (current?.duration || 0);
  const p = d ? Math.min(100, (player.currentTime / d) * 100) : 0;
  $("seek").value = p * 10; $("seek").style.setProperty("--p", p + "%");
  $("playTime").textContent = fmt(player.currentTime);
};
$("seek").oninput = () => {
  const d = isFinite(player.duration) && player.duration > 0 ? player.duration : (current?.duration || 0);
  if (d) player.currentTime = ($("seek").value / 1000) * d;
  $("seek").style.setProperty("--p", $("seek").value / 10 + "%");
};

// 녹음 종료 후 정리 진행 상황
function renderProgress(m) {
  if (current?.id !== m.id || !["transcribing", "summarizing"].includes(m.phase)) return;
  const step = m.phase === "transcribing" ? "1/2 · 남은 녹음을 받아 적는 중" : "2/2 · AI가 회의록을 작성하는 중";
  $("minutes").innerHTML = `<div class="progress"><div class="spinner"></div><div>
    <b>${step}</b>${m.status && !/받아 적는 중|작성하는 중/.test(m.status) ? `<br><span class="muted">${esc(noEmoji(m.status))}</span>` : ""}
    <br><span class="muted">${m.native ? "화면을 꺼도 계속 진행되며, 완료되면 알림을 보내드립니다." : "잠시만 기다려 주세요. 보통 10초~1분 걸립니다."}</span></div></div>`;
  $("regenBtn").disabled = true;
  setDetailHead(m);
  $("detailTranscript").innerHTML = m.segments.length ? m.segments.map(lineHTML).join("") : `<p class="muted">받아 적는 중…</p>`;
  if (m.liveNotes) $("detailNotes").innerHTML = md(m.liveNotes);
}
$("d-transcript").onclick = (e) => {
  const t = e.target.dataset?.t;
  if (t !== undefined && audioUrl) { player.currentTime = Math.max(0, +t - 1); player.play().catch(() => {}); }
};
$("regenBtn").onclick = () => current && !["transcribing", "summarizing"].includes(current.phase) && generateMinutes(current.id, $("instructions").value.trim());
$("detailTitle").onchange = async () => { if (!current) return; current.title = $("detailTitle").value.trim() || current.title; current.autoTitle = false; await db.put(current); };
$("menuBtn").onclick = (e) => { e.stopPropagation(); $("menu").classList.toggle("hidden"); };
document.addEventListener("click", () => $("menu").classList.add("hidden"));

function exportText(m) {
  return `${m.minutes || `# ${m.title}`}\n\n---\n\n## 전체 전사\n\n${transcriptText(m.segments)}\n`;
}
// ---------- 복사 · 공유 공통 ----------
// 마크다운을 카톡·문자에서 보기 좋은 일반 텍스트로
function plainText(mdText = "") {
  return noEmoji(mdText)
    .replace(/^#{1,6}\s+(.+)$/gm, (_, h) => `[${h.trim()}]`)
    .replace(/^(\s*)[-*]\s+/gm, "$1- ")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/(^|\s)\*(\S.*?\S|\S)\*(?=\s|$)/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\n{3,}/g, "\n\n").trim();
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  try { // 일부 안드로이드 WebView용 대체 방법
    const ta = document.createElement("textarea");
    ta.value = text; ta.setAttribute("readonly", ""); ta.style.cssText = "position:fixed;top:-1000px;opacity:0";
    document.body.appendChild(ta); ta.select(); ta.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy"); ta.remove(); return ok;
  } catch { return false; }
}
async function shareText(title, text) {
  try {
    if (Plugins.Share) return await Plugins.Share.share({ title, text, dialogTitle: title });
    if (navigator.share) return await navigator.share({ title, text });
  } catch (e) { if (/cancel|abort/i.test(e.message || e.name || "")) return; }
  if (await copyText(text)) toast("공유할 수 없어 클립보드에 복사했습니다.");
}
// 복사·공유할 내용: 실시간 노트 / 전체 전사
function contentFor(kind) {
  const m = kind === "liveNotes" ? rec.meeting : current;
  if (!m) return null;
  const date = new Date(m.createdAt).toLocaleString("ko-KR", { dateStyle: "medium", timeStyle: "short" });
  if (kind === "transcript") {
    if (!m.segments?.length) return null;
    return { title: `${m.title} - 전체 전사`, text: `[${m.title} · 전체 전사]\n${date}\n\n${transcriptText(m.segments)}` };
  }
  if (!m.liveNotes) return null;
  const label = kind === "liveNotes" ? `실시간 노트 (${fmt(!rec.running ? m.duration : NativeRec ? (rec.nativeElapsed || m.duration) : elapsed())} 기준)` : "실시간 노트";
  const title = $("titleInput").value.trim() && kind === "liveNotes" ? $("titleInput").value.trim() : m.title;
  return { title: `${title} - ${label}`, text: `[${title} · ${label}]\n${date}\n\n${plainText(m.liveNotes)}` };
}
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-copy],[data-share]");
  if (!b) return;
  const kind = b.dataset.copy || b.dataset.share, c = contentFor(kind);
  if (!c) return toast(kind === "transcript" ? "아직 전사된 내용이 없습니다." : "아직 정리된 노트가 없습니다.");
  if (b.dataset.copy) toast((await copyText(c.text)) ? "복사했습니다. 원하는 곳에 붙여넣으세요." : "복사하지 못했습니다.");
  else await shareText(c.title, c.text);
});
$("shareNotesBtn").onclick = () => document.querySelector('[data-share="notes"]').click();

$("shareTextBtn").onclick = async () => {
  if (!current) return;
  const text = exportText(current);
  try {
    if (Plugins.Share) await Plugins.Share.share({ title: current.title, text, dialogTitle: "회의록 공유" });
    else if (navigator.share) await navigator.share({ title: current.title, text });
    else { await navigator.clipboard.writeText(text); toast("클립보드에 복사했습니다."); }
  } catch {}
};
$("copyBtn").onclick = async () => {
  if (!current) return;
  toast((await copyText(current.minutes || exportText(current))) ? "회의록을 복사했습니다." : "복사하지 못했습니다.");
};
$("shareAudioBtn").onclick = async () => {
  if (!current?.hasAudio) return toast("녹음 파일이 없습니다.");
  if (current.native) {
    try { await Plugins.Share.share({ title: current.title, files: ["file://" + current.audioPath], dialogTitle: "녹음 파일 공유" }); }
    catch (e) { if (!/cancel/i.test(e.message || "")) toast("공유하지 못했습니다: " + e.message); }
    return;
  }
  const blob = await db.getAudio(current.id);
  const ext = (current.audioType || "").includes("mp4") ? "m4a" : (current.audioType || "").includes("ogg") ? "ogg" : "webm";
  const name = `${current.title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 60)}.${ext}`;
  try {
    if (Plugins.Filesystem && Plugins.Share) {
      toast("파일 준비 중…");
      const { uri } = await Plugins.Filesystem.writeFile({ path: name, data: await blobToBase64(blob), directory: "CACHE" });
      await Plugins.Share.share({ title: current.title, files: [uri], dialogTitle: "녹음 파일 공유" });
    } else {
      const file = new File([blob], name, { type: blob.type || "audio/mp4" });
      if (navigator.canShare?.({ files: [file] })) await navigator.share({ files: [file], title: current.title });
      else { const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; a.click(); }
    }
  } catch (e) { if (!/cancel/i.test(e.message || "")) toast("공유하지 못했습니다: " + e.message); }
};
$("deleteBtn").onclick = async () => {
  if (!current || !confirm(`‘${current.title}’을(를) 삭제할까요?\n녹음 파일도 함께 삭제됩니다.`)) return;
  minutesAbort?.abort();
  if (current.native) { try { await NativeRec.deleteFiles({ id: current.id }); } catch (e) { return toast("처리 중인 회의는 삭제할 수 없습니다."); } }
  await db.del(current.id); current = null; go("#/", true);
};

document.querySelectorAll(".seg").forEach((b) => (b.onclick = () => selectPane(b.dataset.pane)));
function selectPane(id) {
  const btn = document.querySelector(`.seg[data-pane="${id}"]`), group = btn.parentElement;
  group.querySelectorAll(".seg").forEach((b) => { b.classList.toggle("active", b === btn); $(b.dataset.pane).classList.toggle("hidden", b !== btn); });
}

// ===================== 설정 화면 =====================
function fillModels(models) {
  const opts = (sel) => {
    const list = models?.length ? models : [{ id: sel, name: sel }];
    if (!list.some((m) => m.id === sel)) list.unshift({ id: sel, name: sel });
    return list.map((m) => `<option value="${esc(m.id)}" ${m.id === sel ? "selected" : ""}>${esc(m.name)} (${esc(m.id)})</option>`).join("");
  };
  $("liveModel").innerHTML = opts(settings.liveModel);
  $("finalModel").innerHTML = opts(settings.finalModel);
}
function showSettings() {
  show("settings");
  $("apiKey").value = settings.apiKey;
  $("interval").value = String(settings.interval);
  $("language").value = settings.language;
  let cached = null; try { cached = JSON.parse(localStorage.getItem("models") || "null"); } catch {}
  fillModels(cached);
  $("keyStatus").textContent = "";
}
$("checkKeyBtn").onclick = async () => {
  const prev = settings.apiKey;
  settings.apiKey = $("apiKey").value.trim();
  $("keyStatus").textContent = "확인 중…";
  try {
    const models = await listModels();
    localStorage.setItem("models", JSON.stringify(models));
    fillModels(models);
    $("keyStatus").textContent = `키가 정상입니다. 사용 가능한 모델 ${models.length}개`;
  } catch (e) {
    $("keyStatus").textContent = "확인 실패: " + e.message;
  } finally {
    settings.apiKey = prev;
  }
};
$("saveSettingsBtn").onclick = () => {
  settings.apiKey = $("apiKey").value.trim();
  settings.liveModel = $("liveModel").value || DEFAULTS.liveModel;
  settings.finalModel = $("finalModel").value || DEFAULTS.finalModel;
  settings.interval = +$("interval").value || 60;
  settings.language = $("language").value;
  saveSettings();
  toast("저장했습니다.");
  history.length > 1 ? history.back() : go("#/", true);
};
$("settingsBtn").onclick = () => go("#/settings");

// 녹음 중 앱 종료 방지
window.addEventListener("beforeunload", (e) => { if (rec.running) { e.preventDefault(); e.returnValue = ""; } });

route();
if (NativeRec) nativeBoot();
