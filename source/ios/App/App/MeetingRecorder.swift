import Foundation
import UIKit
import Capacitor
import AVFoundation
import UserNotifications

// MARK: - 화면(Capacitor) 연결

/// Capacitor 화면에 우리 녹음 플러그인을 등록하는 뷰 컨트롤러
class RecorderBridgeViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(MeetingRecorderPlugin())
    }
    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }
}

/// 웹 화면(JS) ↔ 녹음 엔진. 안드로이드 플러그인과 같은 이름·메서드·이벤트를 씁니다.
@objc(MeetingRecorderPlugin)
public class MeetingRecorderPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "MeetingRecorderPlugin"
    public let jsName = "MeetingRecorder"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pause", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resume", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteFiles", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestNotificationPermission", returnType: CAPPluginReturnPromise),
    ]

    private var visible = true
    private var lastTick: TimeInterval = 0

    override public func load() {
        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(onForeground), name: UIApplication.willEnterForegroundNotification, object: nil)
        nc.addObserver(self, selector: #selector(onBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
        RecorderEngine.shared?.attach(self)
    }

    @objc private func onForeground() { visible = true }
    @objc private func onBackground() { visible = false }

    static func meetingsDir() -> URL {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        return docs.appendingPathComponent("meetings", isDirectory: true)
    }

    private static func validId(_ id: String?) -> Bool {
        guard let id = id, !id.isEmpty else { return false }
        return id.range(of: "^[A-Za-z0-9-]+$", options: .regularExpression) != nil
    }

    @objc func start(_ call: CAPPluginCall) {
        if RecorderEngine.shared?.isActive == true { call.reject("이미 녹음 중입니다."); return }
        guard let id = call.getString("id"), MeetingRecorderPlugin.validId(id),
              let apiKey = call.getString("apiKey"),
              let chunkSystem = call.getString("chunkSystem"),
              let chunkSchema = call.getString("chunkSchema") else {
            call.reject("잘못된 요청입니다."); return
        }
        let cfg = RecorderEngine.Config(
            id: id, apiKey: apiKey,
            liveModel: call.getString("liveModel") ?? "gemini-flash-lite-latest",
            finalModel: call.getString("finalModel") ?? "gemini-flash-lite-latest",
            interval: call.getInt("interval") ?? 60,
            chunkSystem: chunkSystem, chunkSchema: chunkSchema,
            finalSystem: call.getString("finalSystem") ?? "",
            finalHeader: call.getString("finalHeader") ?? "")

        AVAudioSession.sharedInstance().requestRecordPermission { granted in
            DispatchQueue.main.async {
                guard granted else {
                    call.reject("마이크 권한이 필요합니다. 설정 → AI 회의 녹음기 → 마이크를 켜 주세요."); return
                }
                do {
                    let engine = try RecorderEngine(config: cfg, dir: MeetingRecorderPlugin.meetingsDir().appendingPathComponent(id))
                    engine.attach(self)
                    try engine.begin()
                    RecorderEngine.shared = engine
                    call.resolve(["audioPath": engine.audioURL.path])
                } catch {
                    call.reject("녹음을 시작할 수 없습니다: \(error.localizedDescription)")
                }
            }
        }
    }

    @objc func pause(_ call: CAPPluginCall) { RecorderEngine.shared?.pause(); call.resolve() }
    @objc func resume(_ call: CAPPluginCall) { RecorderEngine.shared?.resume(); call.resolve() }
    @objc func stop(_ call: CAPPluginCall) { RecorderEngine.shared?.requestStop(); call.resolve() }

    @objc func getState(_ call: CAPPluginCall) {
        let id = call.getString("id")
        if let e = RecorderEngine.shared, e.isActive, id == nil || id == e.cfg.id {
            call.resolve(["active": true, "state": e.state()]); return
        }
        var result: [String: Any] = ["active": false]
        if MeetingRecorderPlugin.validId(id), let id = id {
            let f = MeetingRecorderPlugin.meetingsDir().appendingPathComponent(id).appendingPathComponent("state.json")
            if let data = try? Data(contentsOf: f),
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                result["state"] = obj
            }
        }
        call.resolve(result)
    }

    @objc func deleteFiles(_ call: CAPPluginCall) {
        let id = call.getString("id")
        if !MeetingRecorderPlugin.validId(id) || (RecorderEngine.shared?.isActive == true && RecorderEngine.shared?.cfg.id == id) {
            call.reject("삭제할 수 없습니다."); return
        }
        try? FileManager.default.removeItem(at: MeetingRecorderPlugin.meetingsDir().appendingPathComponent(id!))
        call.resolve()
    }

    @objc func requestNotificationPermission(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in call.resolve() }
    }

    // 엔진 → JS
    func emitTick(elapsed: Double, level: Double, paused: Bool) {
        guard visible else { return }
        let now = Date().timeIntervalSince1970
        if now - lastTick < 0.09 { return }
        lastTick = now
        notifyListeners("tick", data: ["elapsed": elapsed, "level": level, "paused": paused])
    }

    func emitUpdate(_ state: [String: Any]) {
        notifyListeners("update", data: state)
    }
}

// MARK: - Gemini

struct GeminiError: Error {
    let code: Int
    let message: String
    let retryAfter: Double
    var retryable: Bool { code == 429 || code >= 500 || code == -1 || code == 0 }
}

enum Gemini {
    static let base = "https://generativelanguage.googleapis.com/v1beta/models/"

    /// 작업 스레드에서 호출하는 동기 요청
    static func generate(apiKey: String, model: String, body: [String: Any]) throws -> String {
        guard let url = URL(string: base + model + ":generateContent") else {
            throw GeminiError(code: 400, message: "잘못된 모델 이름입니다.", retryAfter: 0)
        }
        var req = URLRequest(url: url, timeoutInterval: 300)
        req.httpMethod = "POST"
        req.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        req.setValue(apiKey, forHTTPHeaderField: "x-goog-api-key")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)

        let sem = DispatchSemaphore(value: 0)
        var data: Data?, response: URLResponse?, failure: Error?
        URLSession.shared.dataTask(with: req) { d, r, e in data = d; response = r; failure = e; sem.signal() }.resume()
        sem.wait()

        if failure != nil { throw GeminiError(code: -1, message: "인터넷 연결을 확인해 주세요.", retryAfter: 15) }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let json = (data.flatMap { try? JSONSerialization.jsonObject(with: $0) }) as? [String: Any] ?? [:]
        if status >= 400 { throw error(status: status, json: json) }

        guard let cands = json["candidates"] as? [[String: Any]], let first = cands.first else {
            let reason = (json["promptFeedback"] as? [String: Any])?["blockReason"] as? String ?? "빈 응답"
            throw GeminiError(code: 0, message: "AI가 응답하지 않았습니다 (\(reason))", retryAfter: 20)
        }
        let parts = ((first["content"] as? [String: Any])?["parts"] as? [[String: Any]]) ?? []
        let text = parts.filter { ($0["thought"] as? Bool) != true }.compactMap { $0["text"] as? String }.joined()
        if text.isEmpty { throw GeminiError(code: 0, message: "AI 응답이 비어 있습니다.", retryAfter: 20) }
        return text
    }

    private static func error(status: Int, json: [String: Any]) -> GeminiError {
        let err = json["error"] as? [String: Any] ?? [:]
        let msg = err["message"] as? String ?? ""
        var retry: Double = status == 429 ? 60 : (status >= 500 ? 15 : 0)
        for d in (err["details"] as? [[String: Any]] ?? []) {
            if let r = d["retryDelay"] as? String, let v = Double(r.replacingOccurrences(of: "s", with: "")) { retry = ceil(v) }
        }
        let friendly: String
        switch status {
        case 400: friendly = "요청 오류: \(msg)"
        case 401, 403: friendly = "API 키를 확인해 주세요."
        case 404: friendly = "모델을 찾을 수 없습니다. 설정에서 다른 모델을 선택해 주세요."
        case 429: friendly = "무료 사용 한도에 도달했습니다."
        default: friendly = status >= 500 ? "Gemini 서버가 혼잡합니다." : "오류 \(status): \(msg)"
        }
        return GeminiError(code: status, message: friendly, retryAfter: retry)
    }
}

// MARK: - 녹음 엔진

/// 화면이 꺼져도(백그라운드 오디오) 동작하는 녹음 + Gemini 정리
final class RecorderEngine {
    static var shared: RecorderEngine?
    static let rate: Double = 16000

    struct Config {
        let id: String, apiKey: String, liveModel: String, finalModel: String
        let interval: Int
        let chunkSystem: String, chunkSchema: String, finalSystem: String, finalHeader: String
    }

    struct Chunk { let start: Double; let pcm: Data; var seconds: Double { Double(pcm.count) / (RecorderEngine.rate * 2) } }

    let cfg: Config
    let dir: URL
    let audioURL: URL
    private let stateURL: URL
    private weak var plugin: MeetingRecorderPlugin?

    private let engine = AVAudioEngine()
    private let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: RecorderEngine.rate, channels: 1, interleaved: true)!
    private var converter: AVAudioConverter?
    private var file: AVAudioFile?

    private let lock = NSLock()   // 아래 상태 보호
    private(set) var isActive = false
    private var phase = "recording", status = "", errorText: String?
    private var paused = false, stopRequested = false, recordingDone = false
    private var startedAt = Date(), pausedAt = Date(), pausedTotal: Double = 0, finalDuration: Double = -1
    private var segments: [[String: Any]] = []
    private var notes = "", minutes = ""
    private var pending = Data(), pendingStart: Double = 0
    private var queue: [Chunk] = []
    private var nextTry = Date.distantPast
    private var level: Double = 0

    init(config: Config, dir: URL) throws {
        cfg = config
        self.dir = dir
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        audioURL = dir.appendingPathComponent("audio.m4a")
        stateURL = dir.appendingPathComponent("state.json")
    }

    func attach(_ p: MeetingRecorderPlugin) { plugin = p }

    // ---------- 시작 / 제어 ----------
    func begin() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetooth, .mixWithOthers])
        try session.setActive(true)

        let input = engine.inputNode
        let inFormat = input.outputFormat(forBus: 0)
        guard inFormat.sampleRate > 0, let conv = AVAudioConverter(from: inFormat, to: target) else {
            throw NSError(domain: "rec", code: 1, userInfo: [NSLocalizedDescriptionKey: "마이크를 열 수 없습니다."])
        }
        converter = conv
        file = try? AVAudioFile(forWriting: audioURL, settings: [
            AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: RecorderEngine.rate,
            AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 32000,
        ], commonFormat: .pcmFormatInt16, interleaved: true)

        input.installTap(onBus: 0, bufferSize: 4096, format: inFormat) { [weak self] buffer, _ in
            self?.handle(buffer)
        }
        engine.prepare()
        try engine.start()

        NotificationCenter.default.addObserver(self, selector: #selector(onInterruption(_:)),
                                               name: AVAudioSession.interruptionNotification, object: session)
        startedAt = Date()
        isActive = true
        saveAndEmit()
        Thread.detachNewThread { [weak self] in self?.workerLoop() }
    }

    func pause() {
        lock.lock()
        if !paused && !stopRequested { paused = true; pausedAt = Date(); phase = "paused"; status = "일시정지됨" }
        lock.unlock()
        saveAndEmit()
    }

    func resume() {
        lock.lock()
        if paused { pausedTotal += Date().timeIntervalSince(pausedAt); paused = false; phase = "recording"; status = "" }
        lock.unlock()
        saveAndEmit()
    }

    func requestStop() {
        if paused { resume() }
        lock.lock()
        if stopRequested { lock.unlock(); return }
        finalDuration = elapsedLocked()
        stopRequested = true
        lock.unlock()
        DispatchQueue.main.async { self.finishRecording() }
    }

    @objc private func onInterruption(_ n: Notification) {
        guard let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        if type == .began {
            lock.lock(); if !stopRequested { status = "전화 등으로 녹음이 잠시 멈췄습니다" }; lock.unlock()
            saveAndEmit()
        } else {
            DispatchQueue.main.async {
                try? AVAudioSession.sharedInstance().setActive(true)
                if !self.engine.isRunning { try? self.engine.start() }
                self.lock.lock(); if !self.stopRequested { self.status = "" }; self.lock.unlock()
                self.saveAndEmit()
            }
        }
    }

    private func elapsedLocked() -> Double {
        if finalDuration >= 0 { return finalDuration }
        let now = paused ? pausedAt : Date()
        return now.timeIntervalSince(startedAt) - pausedTotal
    }

    func elapsed() -> Double { lock.lock(); defer { lock.unlock() }; return elapsedLocked() }

    // ---------- 오디오 처리 (오디오 스레드) ----------
    private func handle(_ buffer: AVAudioPCMBuffer) {
        lock.lock(); let skip = paused || stopRequested; lock.unlock()
        if skip { level = 0; emitTick(); return }
        guard let conv = converter else { return }
        let ratio = RecorderEngine.rate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio + 64)
        guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
        var fed = false
        var convError: NSError?
        conv.convert(to: out, error: &convError) { _, inputStatus in
            if fed { inputStatus.pointee = .noDataNow; return nil }
            fed = true
            inputStatus.pointee = .haveData
            return buffer
        }
        let frames = Int(out.frameLength)
        guard frames > 0, let ch = out.int16ChannelData?[0] else { return }

        var sq: Double = 0
        for i in 0..<frames { let v = Double(ch[i]); sq += v * v }
        let rms = sqrt(sq / Double(frames)) / 32768.0
        let bytes = Data(bytes: ch, count: frames * 2)
        try? file?.write(from: out)

        lock.lock()
        level = rms
        pending.append(bytes)
        let pendingSec = Double(pending.count) / (RecorderEngine.rate * 2)
        let interval = Double(cfg.interval)
        // 주기가 지나면 말이 잠깐 멈춘 순간에 자름 (최대 8초 더 기다림)
        if pendingSec >= interval + 8 || (pendingSec >= interval && rms < 0.015) { cutChunkLocked() }
        lock.unlock()
        emitTick()
    }

    private func cutChunkLocked() {
        if pending.isEmpty { return }
        let c = Chunk(start: pendingStart, pcm: pending)
        pendingStart += c.seconds
        pending = Data()
        queue.append(c)
    }

    private func finishRecording() {
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        file = nil // m4a 파일 마무리
        try? AVAudioSession.sharedInstance().setCategory(.playback)
        lock.lock()
        if pending.count > Int(RecorderEngine.rate) { cutChunkLocked() } // 0.5초 이상이면 마저 보냄
        recordingDone = true
        phase = "transcribing"
        status = "남은 녹음을 받아 적는 중…"
        lock.unlock()
        saveAndEmit()
    }

    // ---------- Gemini 작업 스레드 ----------
    private func workerLoop() {
        var failuresAfterStop = 0
        while true {
            lock.lock()
            if queue.isEmpty {
                let done = recordingDone
                lock.unlock()
                if done { break }
                Thread.sleep(forTimeInterval: 0.5); continue
            }
            if Date() < nextTry { lock.unlock(); Thread.sleep(forTimeInterval: 0.5); continue }
            let chunk = takeMergedLocked()
            if !stopRequested { status = "AI 받아 적는 중…" }
            lock.unlock()
            saveAndEmit()
            do {
                try process(chunk)
                lock.lock(); if !stopRequested { status = "" }; lock.unlock()
                saveAndEmit()
            } catch let e as GeminiError {
                let wait = e.retryable ? max(5, e.retryAfter) : 60
                lock.lock()
                queue.insert(chunk, at: 0)
                nextTry = Date().addingTimeInterval(wait)
                status = "\(e.message) (\(Int(wait))초 후 재시도)"
                let stopped = recordingDone
                lock.unlock()
                saveAndEmit()
                if stopped { failuresAfterStop += 1 }
                if failuresAfterStop >= 6 {
                    lock.lock(); queue.removeAll(); status = "마지막 일부 구간은 전사하지 못했습니다."; lock.unlock()
                    break
                }
            } catch {
                lock.lock(); queue.insert(chunk, at: 0); nextTry = Date().addingTimeInterval(20); lock.unlock()
            }
        }

        // ---- 최종 회의록 ----
        lock.lock(); let hasSegments = !segments.isEmpty; lock.unlock()
        if hasSegments {
            lock.lock(); phase = "summarizing"; status = "AI가 회의록을 작성하는 중…"; lock.unlock()
            saveAndEmit()
            for attempt in 1...6 {
                do {
                    let text = try makeMinutes()
                    lock.lock(); minutes = text.trimmingCharacters(in: .whitespacesAndNewlines); status = ""; lock.unlock()
                    break
                } catch let e as GeminiError {
                    if !e.retryable || attempt == 6 {
                        lock.lock(); errorText = e.message; status = "회의록 생성 실패: \(e.message)"; lock.unlock()
                        break
                    }
                    let wait = min(max(10, e.retryAfter), 120)
                    lock.lock(); status = "\(e.message) (\(Int(wait))초 후 재시도 \(attempt)/5)"; lock.unlock()
                    saveAndEmit()
                    Thread.sleep(forTimeInterval: wait)
                } catch {
                    lock.lock(); errorText = error.localizedDescription; lock.unlock()
                    break
                }
            }
        }
        lock.lock(); phase = "done"; isActive = false; lock.unlock()
        saveAndEmit()
        notifyDone()
        DispatchQueue.main.async {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            if RecorderEngine.shared === self { RecorderEngine.shared = nil }
        }
    }

    /// 대기 중인 조각을 최대 10분까지 합침 (lock 안에서 호출)
    private func takeMergedLocked() -> Chunk {
        let first = queue.removeFirst()
        var data = first.pcm
        while let next = queue.first, data.count + next.pcm.count <= Int(RecorderEngine.rate) * 2 * 600 {
            data.append(queue.removeFirst().pcm)
        }
        return Chunk(start: first.start, pcm: data)
    }

    private func process(_ c: Chunk) throws {
        let dur = c.seconds
        var prefix = ""
        lock.lock()
        if !notes.isEmpty { prefix += "<이전 노트>\n\(notes)\n</이전 노트>\n\n" }
        if !segments.isEmpty {
            prefix += "<직전 전사 (화자 구분 참고용)>\n"
            for s in segments.suffix(20) { prefix += RecorderEngine.line(s) + "\n" }
            prefix += "</직전 전사>\n\n"
        }
        lock.unlock()
        prefix += "다음은 회의 \(RecorderEngine.fmt(c.start))~\(RecorderEngine.fmt(c.start + dur)) 구간 오디오입니다."

        guard let schema = try? JSONSerialization.jsonObject(with: Data(cfg.chunkSchema.utf8)) else {
            throw GeminiError(code: 400, message: "설정 오류", retryAfter: 0)
        }
        let body: [String: Any] = [
            "systemInstruction": ["parts": [["text": cfg.chunkSystem]]],
            "contents": [["role": "user", "parts": [
                ["text": prefix],
                ["inlineData": ["mimeType": "audio/wav", "data": RecorderEngine.wav(c.pcm).base64EncodedString()]],
            ]]],
            "generationConfig": ["responseMimeType": "application/json", "responseSchema": schema, "temperature": 0.2],
        ]
        let text = try Gemini.generate(apiKey: cfg.apiKey, model: cfg.liveModel, body: body)
        guard let out = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] else {
            throw GeminiError(code: 0, message: "AI 응답을 해석하지 못했습니다.", retryAfter: 20)
        }
        lock.lock()
        for s in (out["segments"] as? [[String: Any]] ?? []) {
            let t = (s["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if t.isEmpty { continue }
            let start = (s["start"] as? NSNumber)?.doubleValue ?? 0
            segments.append(["t": c.start + min(max(0, start), dur), "speaker": s["speaker"] as? String ?? "", "text": t])
        }
        let n = (out["notes"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !n.isEmpty { notes = n }
        lock.unlock()
    }

    private func makeMinutes() throws -> String {
        lock.lock()
        var text = cfg.finalHeader.replacingOccurrences(of: "{DURATION}", with: RecorderEngine.fmt(elapsedLocked()))
        text += "\n\n<회의 전사>\n"
        for s in segments { text += RecorderEngine.line(s) + "\n" }
        text += "</회의 전사>\n\n"
        if !notes.isEmpty { text += "<회의 중 노트>\n\(notes)\n</회의 중 노트>\n\n" }
        lock.unlock()
        text += "회의록을 작성해 주세요."
        let body: [String: Any] = [
            "systemInstruction": ["parts": [["text": cfg.finalSystem]]],
            "contents": [["role": "user", "parts": [["text": text]]]],
            "generationConfig": ["temperature": 0.3],
        ]
        return try Gemini.generate(apiKey: cfg.apiKey, model: cfg.finalModel, body: body)
    }

    // ---------- 상태 저장 / 전달 ----------
    func state() -> [String: Any] {
        lock.lock(); defer { lock.unlock() }
        let queued = queue.reduce(0.0) { $0 + $1.seconds } + Double(pending.count) / (RecorderEngine.rate * 2)
        let hasAudio = ((try? FileManager.default.attributesOfItem(atPath: audioURL.path)[.size] as? NSNumber)?.intValue ?? 0) > 0
        var s: [String: Any] = [
            "id": cfg.id, "phase": phase, "status": status, "paused": paused,
            "elapsed": elapsedLocked(), "segments": segments, "notes": notes, "minutes": minutes,
            "pendingSeconds": queued, "audioPath": audioURL.path, "hasAudio": hasAudio && recordingDone,
        ]
        if let e = errorText { s["error"] = e }
        return s
    }

    private func saveAndEmit() {
        let s = state()
        if let data = try? JSONSerialization.data(withJSONObject: s) { try? data.write(to: stateURL, options: .atomic) }
        plugin?.emitUpdate(s)
    }

    private func emitTick() {
        let e = elapsed()
        lock.lock(); let lv = level, p = paused; lock.unlock()
        plugin?.emitTick(elapsed: e, level: lv, paused: p)
    }

    private func notifyDone() {
        lock.lock(); let ok = !minutes.isEmpty, err = errorText; lock.unlock()
        let content = UNMutableNotificationContent()
        content.title = ok ? "회의록이 완성되었습니다" : (err != nil ? "회의 정리 중 문제가 발생했습니다" : "녹음이 저장되었습니다")
        content.body = ok ? "눌러서 회의록 보기" : (err ?? "눌러서 앱 열기")
        content.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "done-\(cfg.id)", content: content, trigger: nil))
    }

    // ---------- 유틸 ----------
    static func fmt(_ sec: Double) -> String {
        let s = Int(max(0, sec))
        return String(format: "%02d:%02d", s / 60, s % 60)
    }

    static func line(_ s: [String: Any]) -> String {
        let t = (s["t"] as? NSNumber)?.doubleValue ?? 0
        let sp = s["speaker"] as? String ?? ""
        return "[\(fmt(t))] " + (sp.isEmpty ? "" : "\(sp): ") + (s["text"] as? String ?? "")
    }

    static func wav(_ pcm: Data) -> Data {
        var d = Data()
        func u32(_ v: UInt32) { var x = v.littleEndian; d.append(Data(bytes: &x, count: 4)) }
        func u16(_ v: UInt16) { var x = v.littleEndian; d.append(Data(bytes: &x, count: 2)) }
        let rate = UInt32(RecorderEngine.rate)
        d.append(contentsOf: Array("RIFF".utf8)); u32(UInt32(36 + pcm.count)); d.append(contentsOf: Array("WAVE".utf8))
        d.append(contentsOf: Array("fmt ".utf8)); u32(16); u16(1); u16(1); u32(rate); u32(rate * 2); u16(2); u16(16)
        d.append(contentsOf: Array("data".utf8)); u32(UInt32(pcm.count)); d.append(pcm)
        return d
    }
}
