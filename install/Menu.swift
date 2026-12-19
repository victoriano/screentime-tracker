import AppKit
import SQLite3

// The launcher execs the dashboard in place. Its PID stays the same.
let dashboardPID = getppid()
guard dashboardPID > 1 else { exit(0) }
let termination = DispatchSource.makeProcessSource(identifier: dashboardPID, eventMask: .exit, queue: .main)
termination.setEventHandler { exit(0) }
termination.resume()
guard getppid() == dashboardPID else { exit(0) }

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
// Variable length: the icon plus today's active time ("3h 12m"), or "Pausa" while paused.
let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
item.button?.imagePosition = .imageLeading
item.button?.font = NSFont.monospacedDigitSystemFont(ofSize: NSFont.systemFontSize - 1, weight: .regular)
// The project icon (assets/menubar.png, copied next to this binary by install-dashboard.sh); a clock if missing.
let iconFile = Bundle.main.executableURL?.deletingLastPathComponent().appendingPathComponent("menubar.png").path
let icon: NSImage? = {
    if let path = iconFile, let img = NSImage(contentsOfFile: path) {
        img.size = NSSize(width: 18, height: 18)
        return img
    }
    let clock = NSImage(systemSymbolName: "clock", accessibilityDescription: "ScreenTimeTracker")
    clock?.isTemplate = true
    return clock
}()
item.button?.image = icon
if icon == nil { item.button?.title = "ST" }
item.button?.toolTip = "ScreenTimeTracker"

// MARK: - Pause state, shared with stt-agent through the file "paused-until" (epoch second, or "0" = until resumed)

let support = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Application Support/screentime-tracker")
let pauseFile = support.appendingPathComponent("paused-until")

/// nil = recording; 0 = paused until resumed; otherwise the epoch second the pause ends.
func pausedUntil() -> Double? {
    guard let txt = try? String(contentsOf: pauseFile, encoding: .utf8) else { return nil }
    let until = Double(txt.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0
    return (until > 0 && Date().timeIntervalSince1970 >= until) ? nil : until
}

func setPause(until: Double?) {
    if let u = until {
        try? FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)
        try? String(Int(u)).write(to: pauseFile, atomically: true, encoding: .utf8)
    } else {
        try? FileManager.default.removeItem(at: pauseFile)
    }
    refresh()
}

// MARK: - Today's numbers, read-only from tracker.db

/// Active (non-idle) seconds since local midnight, and the end of the latest saved span.
func todayStats() -> (active: Double, last: Double?) {
    var db: OpaquePointer?
    let path = support.appendingPathComponent("tracker.db").path
    guard sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else { sqlite3_close(db); return (0, nil) }
    defer { sqlite3_close(db) }
    sqlite3_busy_timeout(db, 2000)
    let midnight = Calendar.current.startOfDay(for: Date()).timeIntervalSince1970
    var st: OpaquePointer?
    var active = 0.0, last: Double?
    if sqlite3_prepare_v2(db, "SELECT COALESCE(SUM(MIN(end_ts, ?2) - MAX(start_ts, ?1)), 0) FROM spans WHERE is_idle = 0 AND end_ts > ?1",
                          -1, &st, nil) == SQLITE_OK {
        sqlite3_bind_double(st, 1, midnight)
        sqlite3_bind_double(st, 2, Date().timeIntervalSince1970)
        if sqlite3_step(st) == SQLITE_ROW { active = sqlite3_column_double(st, 0) }
    }
    sqlite3_finalize(st)
    if sqlite3_prepare_v2(db, "SELECT MAX(end_ts) FROM spans", -1, &st, nil) == SQLITE_OK,
       sqlite3_step(st) == SQLITE_ROW, sqlite3_column_type(st, 0) != SQLITE_NULL {
        last = sqlite3_column_double(st, 0)
    }
    sqlite3_finalize(st)
    return (active, last)
}

func hm(_ s: Double) -> String {
    let m = Int(s / 60)
    return m < 60 ? "\(m)m" : "\(m / 60)h \(String(format: "%02d", m % 60))m"
}

func clock(_ ts: Double) -> String {
    let f = DateFormatter()
    f.dateFormat = Calendar.current.isDateInToday(Date(timeIntervalSince1970: ts)) ? "HH:mm" : "EEE HH:mm"
    f.locale = Locale(identifier: "es_ES")
    return f.string(from: Date(timeIntervalSince1970: ts))
}

// MARK: - Menu

final class Actions: NSObject {
    @objc func dashboard() { NSWorkspace.shared.open(URL(string: "http://localhost:3917")!) }
    @objc func web() { NSWorkspace.shared.open(URL(string: "https://screentime.victoriano.me")!) }
    @objc func pause15() { setPause(until: Date().timeIntervalSince1970 + 15 * 60) }
    @objc func pause60() { setPause(until: Date().timeIntervalSince1970 + 60 * 60) }
    @objc func pauseTomorrow() {
        let tomorrow = Calendar.current.date(byAdding: .day, value: 1, to: Calendar.current.startOfDay(for: Date()))!
        setPause(until: tomorrow.timeIntervalSince1970)
    }
    @objc func stop() { setPause(until: 0) }
    @objc func resume() { setPause(until: nil) }
}
let actions = Actions()
let menu = NSMenu()
menu.autoenablesItems = false
func add(_ title: String, _ sel: Selector?) -> NSMenuItem {
    let i = menu.addItem(withTitle: title, action: sel, keyEquivalent: "")
    i.target = actions
    if sel == nil { i.isEnabled = false }
    return i
}
let statusLine = add("ScreenTimeTracker", nil)
let todayLine = add("", nil)
let lastLine = add("", nil)
menu.addItem(.separator())
let resumeItem = add("Reanudar grabación", #selector(Actions.resume))
let pause15Item = add("Pausar 15 minutos", #selector(Actions.pause15))
let pause60Item = add("Pausar 1 hora", #selector(Actions.pause60))
let pauseTomorrowItem = add("Pausar hasta mañana", #selector(Actions.pauseTomorrow))
let stopItem = add("Parar hasta que la reanude", #selector(Actions.stop))
menu.addItem(.separator())
_ = add("Abrir panel local", #selector(Actions.dashboard))
_ = add("Abrir web (screentime.victoriano.me)", #selector(Actions.web))
let warningItem = add("", #selector(Actions.dashboard))
warningItem.isHidden = true
item.menu = menu

let pauseIcon = NSImage(systemSymbolName: "pause.circle", accessibilityDescription: "En pausa")
pauseIcon?.isTemplate = true
var silentProfiles: [String] = []

/// Redraws the bar title, icon and the status lines from the pause file and tracker.db.
func refresh() {
    let paused = pausedUntil()
    let stats = todayStats()
    let now = Date().timeIntervalSince1970
    if let p = paused {
        statusLine.title = p == 0 ? "⏸ Parado: no se graba nada" : "⏸ En pausa hasta las \(clock(p))"
        item.button?.title = " Pausa"
    } else {
        statusLine.title = "● Grabando"
        item.button?.title = " " + hm(stats.active)
    }
    todayLine.title = "Hoy: \(hm(stats.active)) de actividad"
    if let l = stats.last {
        let ago = Int((now - l) / 60)
        lastLine.title = "Último registro guardado: " + (ago < 1 ? "hace menos de 1 min" : ago < 90 ? "hace \(ago) min" : clock(l))
    } else {
        lastLine.title = "Todavía no hay registros"
    }
    resumeItem.isHidden = paused == nil
    for i in [pause15Item, pause60Item, pauseTomorrowItem, stopItem] { i.isHidden = paused == 0 }
    warningItem.isHidden = silentProfiles.isEmpty
    warningItem.title = "⚠︎ Extensión de Chrome sin señal: " + silentProfiles.joined(separator: ", ")
    item.button?.image = paused != nil ? (pauseIcon ?? icon) : silentProfiles.isEmpty ? icon : (warnIcon ?? icon)
    item.button?.toolTip = paused != nil ? statusLine.title
        : silentProfiles.isEmpty ? "ScreenTimeTracker: hoy \(hm(stats.active))" : warningItem.title
}

// Chrome profiles that are open but whose extension went silent (dashboard /api/health): warning icon + menu line.
let warnIcon = NSImage(systemSymbolName: "exclamationmark.triangle", accessibilityDescription: "Extensión sin señal")
warnIcon?.isTemplate = true
func checkHealth() {
    var req = URLRequest(url: URL(string: "http://127.0.0.1:3917/api/health")!)
    req.timeoutInterval = 10
    URLSession.shared.dataTask(with: req) { data, _, _ in
        let j = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        let silent = (j?["silent"] as? [[String: Any]]) ?? []
        let names = silent.compactMap { $0["name"] as? String }
        DispatchQueue.main.async {
            // While paused the extension is ignored on purpose: no "silent" warning then.
            silentProfiles = pausedUntil() == nil ? names : []
            refresh()
        }
    }.resume()
}
Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { _ in checkHealth() }
Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { _ in refresh() }
DispatchQueue.main.asyncAfter(deadline: .now() + 15) { checkHealth() }
refresh()
// Only show the clock while the actual capture app is running.
let executable = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Applications/ScreenTimeTracker.app/Contents/MacOS/stt-agent")
let observation = NSWorkspace.shared.observe(\.runningApplications, options: [.initial, .new]) { workspace, _ in
    let running = workspace.runningApplications.contains {
        $0.executableURL?.resolvingSymlinksInPath().path == executable.path
    }
    DispatchQueue.main.async { item.isVisible = running }
}
DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
    let visible = item.isVisible && item.button?.window?.isVisible == true
    fputs("ScreenTimeTracker menu: visible=\(visible), icon=\(icon != nil)\n", stderr)
}
app.run()
