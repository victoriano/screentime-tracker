// stt-agent: local screen-time tracker (RescueTime-like), data stays on this Mac.
// Captures every second: frontmost app, bundle id, focused window title (Accessibility),
// idle time, screen lock / sleep, and the active Chrome tab (via the companion extension).
// For an allowlist of AI chat apps (titles say nothing there) it also saves, every few minutes, the
// visible text of the focused window via Accessibility (never password fields, never screenshots).
// Writes merged spans to SQLite at ~/Library/Application Support/screentime-tracker/tracker.db
import AppKit
import ApplicationServices
import CoreAudio
import CoreMediaIO
import CryptoKit
import Foundation
import IOKit
import Network
import SQLite3

let SQLITE_TRANSIENT = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
let IDLE_AFTER: Double = 180          // seconds without input => idle (unless audio in the active tab or a call)
let CALL_MAX_IDLE: Double = 7200      // mic/camera in use keeps you "present" for at most 2 h without input
let MAX_SPAN: Double = 300            // split long spans every 5 min, like RescueTime's buckets
let PORT: UInt16 = 47621

// MARK: - Storage

final class DB {
    var db: OpaquePointer?
    init(path: String) {
        guard sqlite3_open(path, &db) == SQLITE_OK else { fatalError("cannot open \(path)") }
        exec("PRAGMA journal_mode=WAL;")
        exec("""
        CREATE TABLE IF NOT EXISTS spans(
          id INTEGER PRIMARY KEY, start_ts REAL NOT NULL, end_ts REAL NOT NULL, duration REAL NOT NULL,
          device TEXT, app_name TEXT, bundle_id TEXT, window_title TEXT,
          url TEXT, domain TEXT, tab_title TEXT, browser_profile TEXT, audible INTEGER,
          is_idle INTEGER NOT NULL DEFAULT 0, displays INTEGER, source TEXT DEFAULT 'stt-agent');
        CREATE INDEX IF NOT EXISTS spans_start ON spans(start_ts);
        CREATE TABLE IF NOT EXISTS browser_events(
          id INTEGER PRIMARY KEY, ts REAL NOT NULL, event TEXT, profile TEXT, profile_email TEXT,
          browser TEXT, window_id INTEGER, tab_id INTEGER, url TEXT, title TEXT, audible INTEGER, focused INTEGER, raw TEXT);
        CREATE INDEX IF NOT EXISTS be_ts ON browser_events(ts);
        CREATE TABLE IF NOT EXISTS system_events(id INTEGER PRIMARY KEY, ts REAL NOT NULL, event TEXT, detail TEXT);
        CREATE TABLE IF NOT EXISTS context_snapshots(
          id INTEGER PRIMARY KEY, ts REAL NOT NULL, bundle_id TEXT, app_name TEXT, window_title TEXT,
          chars INTEGER, text TEXT);
        CREATE INDEX IF NOT EXISTS cs_ts ON context_snapshots(ts);
        """)
        if !columns("spans").contains("device_id") { exec("ALTER TABLE spans ADD COLUMN device_id TEXT;") }
        if !columns("spans").contains("in_call") { exec("ALTER TABLE spans ADD COLUMN in_call INTEGER;") }
    }
    func columns(_ table: String) -> Set<String> {
        var st: OpaquePointer?, out = Set<String>()
        guard sqlite3_prepare_v2(db, "PRAGMA table_info(\(table))", -1, &st, nil) == SQLITE_OK else { return out }
        while sqlite3_step(st) == SQLITE_ROW { if let c = sqlite3_column_text(st, 1) { out.insert(String(cString: c)) } }
        sqlite3_finalize(st)
        return out
    }
    func exec(_ sql: String) {
        var err: UnsafeMutablePointer<CChar>?
        if sqlite3_exec(db, sql, nil, nil, &err) != SQLITE_OK { log("sqlite: \(String(cString: err!))") }
    }
    func insert(_ sql: String, _ values: [Any?]) {
        var st: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &st, nil) == SQLITE_OK else { log("prepare failed \(sql)"); return }
        bind(st, values)
        if sqlite3_step(st) != SQLITE_DONE { log("insert failed: \(String(cString: sqlite3_errmsg(db)))") }
        sqlite3_finalize(st)
    }
    /// Rows of (id, start_ts, end_ts) for a SELECT returning exactly those three columns.
    func spans(_ sql: String, _ values: [Any?]) -> [(Int64, Double, Double)] {
        var st: OpaquePointer?, out: [(Int64, Double, Double)] = []
        guard sqlite3_prepare_v2(db, sql, -1, &st, nil) == SQLITE_OK else { log("prepare failed \(sql)"); return out }
        bind(st, values)
        while sqlite3_step(st) == SQLITE_ROW {
            out.append((sqlite3_column_int64(st, 0), sqlite3_column_double(st, 1), sqlite3_column_double(st, 2)))
        }
        sqlite3_finalize(st)
        return out
    }
    func bind(_ st: OpaquePointer?, _ values: [Any?]) {
        for (i, v) in values.enumerated() {
            let idx = Int32(i + 1)
            switch v {
            case let x as Double: sqlite3_bind_double(st, idx, x)
            case let x as Int: sqlite3_bind_int64(st, idx, Int64(x))
            case let x as Bool: sqlite3_bind_int64(st, idx, x ? 1 : 0)
            case let x as String: sqlite3_bind_text(st, idx, x, -1, SQLITE_TRANSIENT)
            default: sqlite3_bind_null(st, idx)
            }
        }
    }
}

func log(_ s: String) {
    FileHandle.standardError.write("[\(ISO8601DateFormatter().string(from: Date()))] \(s)\n".data(using: .utf8)!)
}

// MARK: - State

struct BrowserTab: Equatable {
    var url: String?, title: String?, profile: String?, audible: Bool, ts: Double
}

struct Activity: Equatable {
    var app: String?, bundle: String?, title: String?
    var url: String?, domain: String?, tabTitle: String?, profile: String?, audible: Bool
    var call = false                  // microphone or camera in use by some app (a call / meeting)
    var idle: Bool
}

let support = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Application Support/screentime-tracker")
try? FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)
let store = DB(path: support.appendingPathComponent("tracker.db").path)

// Stable device id: a short hash of the hardware UUID (the UUID itself never leaves this file), so a renamed
// or migrated Mac keeps one id. `device` is the display name: an alias from devices.tsv, else the computer name.
func hardwareUUID() -> String? {
    let svc = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPlatformExpertDevice"))
    defer { IOObjectRelease(svc) }
    return IORegistryEntryCreateCFProperty(svc, "IOPlatformUUID" as CFString, kCFAllocatorDefault, 0)?
        .takeRetainedValue() as? String
}
let deviceId: String = {
    guard let u = hardwareUUID() else { return "unknown" }
    return SHA256.hash(data: Data(("screentime-tracker:" + u).utf8)).map { String(format: "%02x", $0) }.joined().prefix(12).lowercased()
}()
// devices.tsv: one "<device id or old device name><TAB><display name>" per line (# for comments).
// scripts/build_db.py applies the same file to older rows, so a Mac's past names merge into one.
func deviceAliases() -> [String: String] {
    guard let txt = try? String(contentsOf: support.appendingPathComponent("devices.tsv"), encoding: .utf8) else { return [:] }
    var out: [String: String] = [:]
    for line in txt.split(whereSeparator: \.isNewline) where !line.hasPrefix("#") {
        let parts = line.split(separator: "\t", maxSplits: 1).map { $0.trimmingCharacters(in: .whitespaces) }
        if parts.count == 2, !parts[0].isEmpty, !parts[1].isEmpty { out[parts[0]] = parts[1] }
    }
    return out
}
let computerName = Host.current().localizedName ?? "Mac"
let device: String = { let a = deviceAliases(); return a[deviceId] ?? a[computerName] ?? computerName }()

var current: Activity?
var currentStart: Double = 0
var lastTick: Double = Date().timeIntervalSince1970
var paused = false                      // screen locked / asleep
var browserTabs: [String: BrowserTab] = [:]   // key: browser|profile -> last focused active tab
let lock = NSLock()

let browserBundles: [String: String] = [
    "com.google.Chrome": "chrome", "com.google.Chrome.beta": "chrome", "com.google.Chrome.canary": "chrome",
    "com.brave.Browser": "chrome", "company.thebrowser.Browser": "chrome", "com.microsoft.edgemac": "chrome",
]

func domainOf(_ url: String?) -> String? {
    guard let u = url, let host = URL(string: u)?.host else { return nil }
    return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
}

func idleSeconds() -> Double {
    let anyEvent = CGEventType(rawValue: ~0)!
    return CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: anyEvent)
}

// MARK: - Calls: is any microphone or camera running? Only the on/off state is read: no audio, no video,
// so no permission is needed. Cached for a few seconds (device lists are cheap but not free).

var callCache: (ts: Double, value: Bool) = (0, false)

func audioInputRunning() -> Bool {
    let sys = AudioObjectID(kAudioObjectSystemObject)
    var a = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal,
                                       mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(sys, &a, 0, nil, &size) == noErr, size > 0 else { return false }
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(sys, &a, 0, nil, &size, &ids) == noErr else { return false }
    for d in ids {
        var streams = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams, mScope: kAudioObjectPropertyScopeInput,
                                                 mElement: kAudioObjectPropertyElementMain)
        var ssize: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(d, &streams, 0, nil, &ssize) == noErr, ssize > 0 else { continue }
        var run = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere,
                                             mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var v: UInt32 = 0, vs = UInt32(MemoryLayout<UInt32>.size)
        if AudioObjectGetPropertyData(d, &run, 0, nil, &vs, &v) == noErr, v != 0 { return true }
    }
    return false
}

func cameraRunning() -> Bool {
    let sys = CMIOObjectID(kCMIOObjectSystemObject)
    var a = CMIOObjectPropertyAddress(mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyDevices),
                                      mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
                                      mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain))
    var size: UInt32 = 0, used: UInt32 = 0
    guard CMIOObjectGetPropertyDataSize(sys, &a, 0, nil, &size) == noErr, size > 0 else { return false }
    var ids = [CMIOObjectID](repeating: 0, count: Int(size) / MemoryLayout<CMIOObjectID>.size)
    guard CMIOObjectGetPropertyData(sys, &a, 0, nil, size, &used, &ids) == noErr else { return false }
    for d in ids {
        var run = CMIOObjectPropertyAddress(mSelector: CMIOObjectPropertySelector(kCMIODevicePropertyDeviceIsRunningSomewhere),
                                            mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeWildcard),
                                            mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementWildcard))
        var v: UInt32 = 0, u: UInt32 = 0
        if CMIOObjectGetPropertyData(d, &run, 0, nil, UInt32(MemoryLayout<UInt32>.size), &u, &v) == noErr, v != 0 { return true }
    }
    return false
}

func inCall(now: Double) -> Bool {
    if now - callCache.ts < 5 { return callCache.value }
    callCache = (now, audioInputRunning() || cameraRunning())
    return callCache.value
}

func focusedWindowTitle(pid: pid_t) -> String? {
    let app = AXUIElementCreateApplication(pid)
    var win: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &win) == .success, let w = win
    else { return nil }
    var title: CFTypeRef?
    guard AXUIElementCopyAttributeValue(w as! AXUIElement, kAXTitleAttribute as CFString, &title) == .success
    else { return nil }
    let t = title as? String
    return (t?.isEmpty ?? true) ? nil : t
}

// MARK: - Context snapshots (visible text of AI chat apps)

let CONTEXT_EVERY: Double = 120       // seconds between snapshots while the app stays in front
let CONTEXT_MAX_CHARS = 6000
let defaultContextApps: Set<String> = [
    "com.openai.chat", "com.openai.codex", "com.anthropic.claudefordesktop", "app.openbot.desktop",
    "ai.perplexity.mac", "com.perplexity.Perplexity", "com.google.GeminiMacOS", "ai.x.grok", "com.anysphere.sand", "ai.opencode.desktop",
]
// One bundle id per line in context-apps.txt replaces the default list ("-" alone disables snapshots).
let contextApps: Set<String> = {
    let f = support.appendingPathComponent("context-apps.txt")
    guard let txt = try? String(contentsOf: f, encoding: .utf8) else { return defaultContextApps }
    return Set(txt.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
        .filter { !$0.isEmpty && !$0.hasPrefix("#") && $0 != "-" })
}()
var lastContext: [String: (ts: Double, hash: Int)] = [:]
let contextQueue = DispatchQueue(label: "context", qos: .utility)
var contextBusy = false

func axAttr(_ e: AXUIElement, _ name: String) -> CFTypeRef? {
    var v: CFTypeRef?
    return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}

func visibleText(pid: pid_t) -> String? {
    let app = AXUIElementCreateApplication(pid)
    // Electron / Chromium apps only expose their tree when asked to.
    AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    guard let w = axAttr(app, kAXFocusedWindowAttribute) else { return nil }
    var out: [String] = [], seen = Set<String>(), total = 0, visited = 0
    func walk(_ e: AXUIElement, _ depth: Int) {
        if depth > 60 || visited > 6000 || total > CONTEXT_MAX_CHARS * 2 { return }
        visited += 1
        let role = axAttr(e, kAXRoleAttribute) as? String ?? ""
        let sub = axAttr(e, kAXSubroleAttribute) as? String ?? ""
        if role == "AXSecureTextField" || sub == "AXSecureTextField" { return }
        if ["AXStaticText", "AXTextArea", "AXTextField", "AXHeading", "AXLink", "AXButton", "AXCell"].contains(role) {
            for key in [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute] {
                if let t = (axAttr(e, key) as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                   t.count > 1, !seen.contains(t) {
                    seen.insert(t); out.append(t); total += t.count; break
                }
            }
        }
        if let kids = axAttr(e, kAXChildrenAttribute) as? [AXUIElement] { for k in kids { walk(k, depth + 1) } }
    }
    walk(w as! AXUIElement, 0)
    let text = out.joined(separator: "\n")
    if text.isEmpty { return nil }
    // Keep the end: in chat apps the latest messages are at the bottom.
    return text.count > CONTEXT_MAX_CHARS ? String(text.suffix(CONTEXT_MAX_CHARS)) : text
}

func maybeSnapshot(_ a: Activity, pid: pid_t, now: Double) {
    guard AXIsProcessTrusted(), !a.idle, let b = a.bundle, contextApps.contains(b), !contextBusy else { return }
    if let last = lastContext[b], now - last.ts < CONTEXT_EVERY { return }
    contextBusy = true
    contextQueue.async {
        let text = visibleText(pid: pid)
        DispatchQueue.main.async {
            contextBusy = false
            lastContext[b] = (now, lastContext[b]?.hash ?? 0)
            guard let t = text, t.hashValue != lastContext[b]?.hash else { return }
            lastContext[b] = (now, t.hashValue)
            store.insert("INSERT INTO context_snapshots(ts,bundle_id,app_name,window_title,chars,text) VALUES(?,?,?,?,?,?)",
                         [now, b, a.app, a.title, t.count, t])
        }
    }
}

func sample(now: Double) -> Activity? {
    guard let front = NSWorkspace.shared.frontmostApplication else { return nil }
    let bundle = front.bundleIdentifier
    var a = Activity(app: front.localizedName, bundle: bundle, title: focusedWindowTitle(pid: front.processIdentifier),
                     url: nil, domain: nil, tabTitle: nil, profile: nil, audible: false, idle: false)
    if let b = bundle, browserBundles[b] != nil {
        lock.lock()
        // most recently focused tab reported by the extension (any profile)
        if let tab = browserTabs.values.max(by: { $0.ts < $1.ts }), now - tab.ts < 6 * 3600 {
            a.url = tab.url; a.domain = domainOf(tab.url); a.tabTitle = tab.title
            a.profile = tab.profile; a.audible = tab.audible
        }
        lock.unlock()
    }
    let idle = idleSeconds()
    a.call = idle < CALL_MAX_IDLE && inCall(now: now)
    a.idle = idle > IDLE_AFTER && !a.audible && !a.call
    maybeSnapshot(a, pid: front.processIdentifier, now: now)
    return a
}

func flush(until end: Double) {
    guard let c = current, end - currentStart >= 1 else { return }
    store.insert("""
      INSERT INTO spans(start_ts,end_ts,duration,device,device_id,app_name,bundle_id,window_title,url,domain,tab_title,
                        browser_profile,audible,in_call,is_idle,displays) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      """, [currentStart, end, end - currentStart, device, deviceId, c.app, c.bundle, c.title, c.url, c.domain, c.tabTitle,
            c.profile, c.audible, c.call, c.idle, NSScreen.screens.count])
}

/// Idle is only detected IDLE_AFTER seconds after the last input, so those seconds were saved as active.
/// When going idle, mark everything since the last input as idle too (splitting the span that straddles it).
/// Spans with audio or a call are left alone: there you were watching or listening without touching anything.
func markIdleSince(_ t: Double, until end: Double) {
    let keep = "device_id = ? AND is_idle = 0 AND coalesce(audible, 0) = 0 AND coalesce(in_call, 0) = 0"
    store.exec("BEGIN")
    for (id, _, _) in store.spans("SELECT id, start_ts, end_ts FROM spans WHERE \(keep) AND start_ts < ? AND end_ts > ?",
                                  [deviceId, t, t]) {
        store.insert("""
          INSERT INTO spans(start_ts,end_ts,duration,device,device_id,app_name,bundle_id,window_title,url,domain,tab_title,
                            browser_profile,audible,in_call,is_idle,displays,source)
          SELECT ?, end_ts, end_ts - ?, device,device_id,app_name,bundle_id,window_title,url,domain,tab_title,
                 browser_profile,audible,in_call,1,displays,source FROM spans WHERE id = ?
          """, [t, t, id])
        store.insert("UPDATE spans SET end_ts = ?, duration = ? - start_ts WHERE id = ?", [t, t, id])
    }
    store.insert("UPDATE spans SET is_idle = 1 WHERE \(keep) AND start_ts >= ? AND start_ts < ?", [deviceId, t, end])
    store.exec("COMMIT")
}

// MARK: - User pause (menu bar): file "paused-until" holds an epoch second, or "0" to pause until resumed.
// While paused nothing is recorded: no spans, no context snapshots, no browser events.

let pauseFile = support.appendingPathComponent("paused-until")
var userPaused = false

func userPauseActive(now: Double) -> Bool {
    guard let txt = try? String(contentsOf: pauseFile, encoding: .utf8) else { return false }
    let until = Double(txt.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0
    if until > 0 && now >= until { try? FileManager.default.removeItem(at: pauseFile); return false }
    return true
}

func tick() {
    let now = Date().timeIntervalSince1970
    // a gap > 30 s means the machine slept or the process was suspended: close the span at the last tick
    if now - lastTick > 30, current != nil { flush(until: lastTick); current = nil }
    lastTick = now
    let up = userPauseActive(now: now)
    if up != userPaused {
        if up { flush(until: now); current = nil } else { currentStart = now }
        userPaused = up
        store.insert("INSERT INTO system_events(ts,event) VALUES(?,?)", [now, up ? "user_pause" : "user_resume"])
        log(up ? "paused by user" : "resumed")
    }
    if paused || userPaused { return }
    let a = sample(now: now)
    if a != current || now - currentStart >= MAX_SPAN {
        flush(until: now)
        if let c = current, !c.idle, let n = a, n.idle { markIdleSince(now - idleSeconds(), until: now) }
        current = a; currentStart = now
    }
}

func systemEvent(_ name: String, pause: Bool?) {
    let now = Date().timeIntervalSince1970
    store.insert("INSERT INTO system_events(ts,event) VALUES(?,?)", [now, name])
    if let p = pause {
        if p { flush(until: now); current = nil }
        paused = p
        if !p { currentStart = now }
    }
}

// MARK: - Local HTTP endpoint for the Chrome extension (127.0.0.1 only)

func handleBrowserEvent(_ body: Data) {
    guard let j = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { return }
    let ts = (j["ts"] as? Double).map { $0 / 1000 } ?? Date().timeIntervalSince1970
    let profile = j["profile"] as? String ?? "default"
    let browser = j["browser"] as? String ?? "chrome"
    let focused = j["focused"] as? Bool ?? true
    let url = j["url"] as? String, title = j["title"] as? String
    let audible = j["audible"] as? Bool ?? false
    DispatchQueue.main.async {
        if userPaused || userPauseActive(now: Date().timeIntervalSince1970) { return }
        store.insert("""
          INSERT INTO browser_events(ts,event,profile,profile_email,browser,window_id,tab_id,url,title,audible,focused,raw)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
          """, [ts, j["event"] as? String, profile, j["email"] as? String, browser, j["windowId"] as? Int,
                j["tabId"] as? Int, url, title, audible, focused, String(data: body, encoding: .utf8)])
        lock.lock()
        let key = "\(browser)|\(profile)"
        if focused && url != nil {
            browserTabs[key] = BrowserTab(url: url, title: title, profile: profile, audible: audible, ts: ts)
        } else if !focused, var t = browserTabs[key] {
            t.ts = 0; browserTabs[key] = t   // window lost focus: another profile/app is active now
        }
        lock.unlock()
        tick()
    }
}

func startServer() {
    let params = NWParameters.tcp
    params.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: PORT)!)
    guard let listener = try? NWListener(using: params) else { log("cannot listen on \(PORT)"); return }
    listener.newConnectionHandler = { conn in
        conn.start(queue: .global())
        var buffer = Data()
        func receive() {
            conn.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { data, _, done, err in
                if let d = data { buffer.append(d) }
                if let r = buffer.range(of: Data("\r\n\r\n".utf8)) {
                    let head = String(data: buffer[..<r.lowerBound], encoding: .utf8) ?? ""
                    let len = head.split(separator: "\r\n").first { $0.lowercased().hasPrefix("content-length:") }
                        .flatMap { Int($0.split(separator: ":")[1].trimmingCharacters(in: .whitespaces)) } ?? 0
                    let body = buffer[r.upperBound...]
                    if body.count >= len || head.hasPrefix("OPTIONS") || head.hasPrefix("GET") {
                        if head.hasPrefix("POST") { handleBrowserEvent(Data(body.prefix(len))) }
                        let resp = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\n" +
                            "Access-Control-Allow-Headers: content-type\r\nAccess-Control-Allow-Methods: POST, GET, OPTIONS\r\n" +
                            "Content-Length: 0\r\nConnection: close\r\n\r\n"
                        conn.send(content: resp.data(using: .utf8), completion: .contentProcessed { _ in conn.cancel() })
                        return
                    }
                }
                if done || err != nil { conn.cancel(); return }
                receive()
            }
        }
        receive()
    }
    listener.start(queue: .global())
}

// MARK: - Main

let trusted = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
log("stt-agent started on \(device) (id \(deviceId)); accessibility=\(trusted); db=\(support.path)/tracker.db")
store.insert("INSERT INTO system_events(ts,event,detail) VALUES(?,?,?)",
             [Date().timeIntervalSince1970, "agent_start", "accessibility=\(trusted) device=\(device) device_id=\(deviceId)"])

let nc = NSWorkspace.shared.notificationCenter
nc.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { _ in systemEvent("sleep", pause: true) }
nc.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { _ in systemEvent("wake", pause: false) }
nc.addObserver(forName: NSWorkspace.screensDidSleepNotification, object: nil, queue: .main) { _ in systemEvent("screen_sleep", pause: true) }
nc.addObserver(forName: NSWorkspace.screensDidWakeNotification, object: nil, queue: .main) { _ in systemEvent("screen_wake", pause: false) }
let dnc = DistributedNotificationCenter.default()
dnc.addObserver(forName: .init("com.apple.screenIsLocked"), object: nil, queue: .main) { _ in systemEvent("lock", pause: true) }
dnc.addObserver(forName: .init("com.apple.screenIsUnlocked"), object: nil, queue: .main) { _ in systemEvent("unlock", pause: false) }
nc.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { _ in tick() }

var signalSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT] {
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    src.setEventHandler { flush(until: Date().timeIntervalSince1970); systemEvent("agent_stop", pause: nil); exit(0) }
    src.resume()
    signalSources.append(src)
}

startServer()
Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { _ in tick() }
NSApplication.shared.setActivationPolicy(.prohibited)
NSApplication.shared.run()
