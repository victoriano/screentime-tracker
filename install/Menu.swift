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

func todayISO() -> String {
    let f = DateFormatter()
    f.dateFormat = "yyyy-MM-dd"
    f.locale = Locale(identifier: "en_US_POSIX")
    return f.string(from: Date())
}

/// Real app names as the tracker saw them ("ChatGPT", "System Settings"), keyed like the dashboard's activity
/// (lowercased app name). Refreshed with every summary.
func appNames() -> [String: String] {
    var db: OpaquePointer?
    let path = support.appendingPathComponent("tracker.db").path
    guard sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else { sqlite3_close(db); return [:] }
    defer { sqlite3_close(db) }
    sqlite3_busy_timeout(db, 2000)
    var st: OpaquePointer?, out: [String: String] = [:]
    if sqlite3_prepare_v2(db, "SELECT DISTINCT app_name FROM spans WHERE end_ts > ?1 AND app_name IS NOT NULL", -1, &st, nil) == SQLITE_OK {
        sqlite3_bind_double(st, 1, Calendar.current.startOfDay(for: Date()).timeIntervalSince1970 - 86400)
        while sqlite3_step(st) == SQLITE_ROW {
            guard let c = sqlite3_column_text(st, 0) else { continue }
            let name = String(cString: c).trimmingCharacters(in: CharacterSet(charactersIn: "\u{200E}\u{200F}").union(.whitespaces))
            out[String(cString: c).lowercased()] = name
            out[name.lowercased()] = name
        }
    }
    sqlite3_finalize(st)
    return out
}
var names: [String: String] = [:]

// MARK: - Focus: app switches per active hour (today vs earlier tracker days) and the longest focus block today.
// A switch is a change of app or website between consecutive non-idle spans of at least 5 s. Only tracker.db days
// count: the RescueTime history is in 5-minute buckets and cannot show switches.
struct Focus { var perHour: Double; var baseline: Double?; var baseDays: Int; var longest: (key: String, secs: Double, start: Double, end: Double)? }

func focusStats() -> Focus? {
    var db: OpaquePointer?
    let path = support.appendingPathComponent("tracker.db").path
    guard sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else { sqlite3_close(db); return nil }
    defer { sqlite3_close(db) }
    sqlite3_busy_timeout(db, 2000)
    var st: OpaquePointer?
    let perDay = """
      WITH s AS (SELECT date(start_ts,'unixepoch','localtime') d, start_ts, duration, lower(coalesce(domain, app_name)) k
                 FROM spans WHERE is_idle = 0 AND duration >= 5),
           l AS (SELECT d, duration, k, LAG(k) OVER (PARTITION BY d ORDER BY start_ts) pk FROM s)
      SELECT d = date('now','localtime'), sum(duration), sum(k <> pk) FROM l GROUP BY d
      """
    var today: (secs: Double, sw: Double)?, baseSecs = 0.0, baseSw = 0.0, baseDays = 0
    if sqlite3_prepare_v2(db, perDay, -1, &st, nil) == SQLITE_OK {
        while sqlite3_step(st) == SQLITE_ROW {
            let isToday = sqlite3_column_int(st, 0) == 1, secs = sqlite3_column_double(st, 1), sw = sqlite3_column_double(st, 2)
            if isToday { today = (secs, sw) }
            else if secs >= 1800 { baseSecs += secs; baseSw += sw; baseDays += 1 }   // days with 30+ active minutes
        }
    }
    sqlite3_finalize(st)
    guard let t = today, t.secs >= 600 else { return nil }
    // Longest block today: consecutive non-idle spans of one app/site; gaps under 60 s and detours under 30 s do not break it.
    var longest: (key: String, secs: Double, start: Double, end: Double)?
    var cur: (key: String, secs: Double, start: Double, end: Double)?
    if sqlite3_prepare_v2(db, """
      SELECT lower(coalesce(domain, app_name)), start_ts, end_ts, duration FROM spans
      WHERE is_idle = 0 AND start_ts >= ?1 ORDER BY start_ts
      """, -1, &st, nil) == SQLITE_OK {
        sqlite3_bind_double(st, 1, Calendar.current.startOfDay(for: Date()).timeIntervalSince1970)
        while sqlite3_step(st) == SQLITE_ROW {
            guard let c = sqlite3_column_text(st, 0) else { continue }
            let k = String(cString: c), a = sqlite3_column_double(st, 1), b = sqlite3_column_double(st, 2), d = sqlite3_column_double(st, 3)
            if var x = cur, (x.key == k || d < 30), a - x.end < 60 {
                if x.key == k { x.secs += d }
                x.end = b; cur = x
            } else if d >= 30 || cur == nil {
                cur = (k, d, a, b)
            }
            if let x = cur, x.secs > (longest?.secs ?? 0) { longest = x }
        }
    }
    sqlite3_finalize(st)
    return Focus(perHour: t.sw / (t.secs / 3600), baseline: baseDays > 0 ? baseSw / (baseSecs / 3600) : nil,
                 baseDays: baseDays, longest: longest)
}

/// "every 56 s" / "every 1m 15s" for a rate of switches per hour.
func every(_ perHour: Double) -> String {
    guard perHour > 0 else { return "—" }
    let s = Int((3600 / perHour).rounded())
    return s < 60 ? "\(s) s" : s % 60 == 0 ? "\(s / 60) min" : "\(s / 60)m \(String(format: "%02d", s % 60))s"
}

// MARK: - Menu

final class Actions: NSObject {
    @objc func dashboard() { NSWorkspace.shared.open(URL(string: "http://localhost:3917/day?date=\(todayISO())")!) }
    @objc func web() { NSWorkspace.shared.open(URL(string: "https://screentime.victoriano.me/day?date=\(todayISO())")!) }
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
let statusLine = add("ScreenTimeTracker", #selector(Actions.dashboard))
let todayLine = add("", nil)
let lastLine = add("", nil)
let summarySeparator = NSMenuItem.separator()
menu.addItem(summarySeparator)   // today's productivity summary goes right after this (see showSummary)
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
        let t = p == 0 ? "⏸ Parado: no se graba nada" : "⏸ En pausa hasta las \(clock(p))"
        statusLine.attributedTitle = styled([(t, textColor(-1))])
        item.button?.title = " Pausa"
    } else {
        statusLine.attributedTitle = styled([("● ", textColor(2)), ("Grabando", .labelColor)])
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
    item.button?.toolTip = paused != nil ? statusLine.attributedTitle?.string
        : silentProfiles.isEmpty ? "ScreenTimeTracker: hoy \(hm(stats.active))" : warningItem.title
}

// MARK: - Today's productivity summary (dashboard /api/day: same categories as the dashboard)

let LEVELS: [(p: Int, label: String, color: NSColor)] = [
    (2, "Muy productivo", NSColor(srgbRed: 0x32/255.0, green: 0xa4/255.0, blue: 0x67/255.0, alpha: 1)),
    (1, "Productivo", NSColor(srgbRed: 0x00/255.0, green: 0xa3/255.0, blue: 0x96/255.0, alpha: 1)),
    (0, "Neutral", NSColor(srgbRed: 0x5f/255.0, green: 0x6b/255.0, blue: 0x7c/255.0, alpha: 1)),
    (-1, "Distrae", NSColor(srgbRed: 0xec/255.0, green: 0x9a/255.0, blue: 0x3c/255.0, alpha: 1)),
    (-2, "Distrae mucho", NSColor(srgbRed: 0xcd/255.0, green: 0x42/255.0, blue: 0x46/255.0, alpha: 1)),
]
func hex(_ v: Int) -> NSColor {
    NSColor(srgbRed: CGFloat(v >> 16 & 0xff) / 255, green: CGFloat(v >> 8 & 0xff) / 255, blue: CGFloat(v & 0xff) / 255, alpha: 1)
}
/// Text colours per level, readable on the menu: darker shades in light mode, lighter in dark mode.
/// (The colour bar keeps the dashboard's own colours in LEVELS.)
let TEXT: [Int: (light: Int, dark: Int)] = [
    2: (0x1d7a46, 0x52d08d), 1: (0x00776d, 0x33c9bb), 0: (0x4a5462, 0xa3adba), -1: (0xa85300, 0xf7ad5e), -2: (0xb0262b, 0xf27176),
]
func textColor(_ p: Int) -> NSColor {
    guard let c = TEXT[p] else { return .secondaryLabelColor }
    return NSColor(name: nil) { ap in
        hex(ap.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? c.dark : c.light)
    }
}
func pulseColor(_ v: Int) -> NSColor { textColor(v >= 75 ? 2 : v >= 60 ? 1 : v >= 45 ? 0 : v >= 30 ? -1 : -2) }

/// "chatgpt" -> "Chatgpt", "visual studio code" -> "Visual Studio Code"; domains stay as they are.
func pretty(_ key: String) -> String {
    if let n = names[key] { return n }
    return key.contains(".") ? key : key.split(separator: " ").map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
}

let menuFont = NSFont.menuFont(ofSize: 0)
let smallFont = NSFont.systemFont(ofSize: NSFont.smallSystemFontSize, weight: .semibold)
let rightTab: NSParagraphStyle = {
    let ps = NSMutableParagraphStyle()
    ps.tabStops = [NSTextTab(textAlignment: .right, location: 250)]
    return ps
}()

func styled(_ parts: [(String, NSColor)], font: NSFont = menuFont, tabs: Bool = false) -> NSAttributedString {
    let out = NSMutableAttributedString()
    for (t, c) in parts {
        var a: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: c]
        if tabs { a[.paragraphStyle] = rightTab }
        out.append(NSAttributedString(string: t, attributes: a))
    }
    return out
}

func clockOfDay(_ minute: Double) -> String {
    let m = Int(minute.rounded(.down))
    return String(format: "%02d:%02d", m / 60 % 24, m % 60)
}
func short(_ t: String, _ n: Int = 48) -> String { t.count > n ? String(t.prefix(n - 1)) + "…" : t }
func dur(_ s: Double) -> String { s < 60 ? "<1m" : hm(s) }

/// Submenu for one activity: when (sessions, gaps under 3 min merged) and what (top windows / pages).
func detailMenu(_ key: String, _ segs: [[String: Any]], total: Double) -> NSMenu {
    let m = NSMenu()
    m.autoenablesItems = false
    func info(_ a: NSAttributedString) {
        let i = NSMenuItem(title: a.string, action: #selector(Actions.dashboard), keyEquivalent: "")
        i.target = actions
        i.attributedTitle = a
        m.addItem(i)
    }
    func head(_ t: String) {
        let i = NSMenuItem(title: t, action: nil, keyEquivalent: "")
        i.isEnabled = false
        i.attributedTitle = styled([(t.uppercased(), .secondaryLabelColor)], font: smallFont)
        m.addItem(i)
    }
    let mine = segs.filter { ($0["activity"] as? String) == key }
        .compactMap { s -> (start: Double, secs: Double, doc: String)? in
            guard let st = s["start"] as? Double, let secs = s["secs"] as? Double else { return nil }
            return (st, secs, (s["document"] as? String) ?? "")
        }.sorted { $0.start < $1.start }
    // Sessions
    var sessions: [(start: Double, end: Double, secs: Double, docs: [String: Double])] = []
    for s in mine {
        let end = s.start + s.secs / 60
        if var last = sessions.last, s.start - last.end < 3 {
            last.end = max(last.end, end); last.secs += s.secs
            if !s.doc.isEmpty { last.docs[s.doc, default: 0] += s.secs }
            sessions[sessions.count - 1] = last
        } else {
            sessions.append((s.start, end, s.secs, s.doc.isEmpty ? [:] : [s.doc: s.secs]))
        }
    }
    head("\(pretty(key)) hoy: \(hm(total)) en \(sessions.count) " + (sessions.count == 1 ? "sesión" : "sesiones"))
    m.addItem(.separator())
    head("Cuándo")
    let shown = sessions.filter { $0.secs >= 30 }.suffix(12)
    if sessions.filter({ $0.secs >= 30 }).count > shown.count {
        info(styled([("… \(sessions.filter { $0.secs >= 30 }.count - shown.count) sesiones antes", .secondaryLabelColor)]))
    }
    let mono = NSFont.monospacedDigitSystemFont(ofSize: NSFont.systemFontSize, weight: .regular)
    for s in shown {
        let doc = s.docs.max { $0.value < $1.value }?.key
        var parts: [(String, NSColor)] = [("\(clockOfDay(s.start))–\(clockOfDay(s.end))", .labelColor),
                                          ("  \(dur(s.secs))", .secondaryLabelColor)]
        if let d = doc { parts.append(("   " + short(d, 44), .secondaryLabelColor)) }
        info(styled(parts, font: mono))
    }
    // What
    var docs: [String: Double] = [:]
    for s in mine where !s.doc.isEmpty { docs[s.doc, default: 0] += s.secs }
    let top = docs.sorted { $0.value > $1.value }.filter { $0.value >= 30 }.prefix(8)
    if !top.isEmpty {
        m.addItem(.separator())
        head("En qué")
        for (d, v) in top { info(styled([(short(d), .labelColor), ("\t" + dur(v), .secondaryLabelColor)], tabs: true)) }
    }
    m.addItem(.separator())
    let open = NSMenuItem(title: "Ver el día en el panel", action: #selector(Actions.dashboard), keyEquivalent: "")
    open.target = actions
    m.addItem(open)
    return m
}

var summaryItems: [NSMenuItem] = []
func showSummary(_ segs: [[String: Any]]) {
    for i in summaryItems { menu.removeItem(i) }
    summaryItems = []
    names = appNames()
    var byLevel: [Int: Double] = [:], byActivity: [String: (secs: Double, p: Int)] = [:]
    for s in segs {
        guard let secs = s["secs"] as? Double, let key = s["activity"] as? String else { continue }
        let p = (s["productivity"] as? Int) ?? 0
        byLevel[p, default: 0] += secs
        let cur = byActivity[key] ?? (0, p)
        byActivity[key] = (cur.secs + secs, p)
    }
    let total = byLevel.values.reduce(0, +)
    var lines: [NSMenuItem] = []
    func line(_ a: NSAttributedString) {
        let i = NSMenuItem(title: a.string, action: #selector(Actions.dashboard), keyEquivalent: "")
        i.target = actions
        i.attributedTitle = a
        lines.append(i)
    }
    func header(_ t: String) {
        let i = NSMenuItem(title: t, action: nil, keyEquivalent: "")
        i.isEnabled = false
        i.attributedTitle = styled([(t.uppercased(), .secondaryLabelColor)], font: smallFont)
        lines.append(i)
    }
    if total < 60 {
        header("Productividad de hoy")
        line(styled([("Todavía no hay datos de hoy", .secondaryLabelColor)]))
    } else {
        let pulse = Int((100 * byLevel.reduce(0) { $0 + $1.value * Double($1.key + 2) } / (4 * total)).rounded())
        let good = (byLevel[2] ?? 0) + (byLevel[1] ?? 0), bad = (byLevel[-1] ?? 0) + (byLevel[-2] ?? 0)
        header("Productividad de hoy")
        line(styled([("Pulso \(pulse)", pulseColor(pulse)), ("   ·   ", .tertiaryLabelColor),
                     ("▲ \(hm(good))", textColor(1)), ("   ", .labelColor),
                     ("● \(hm(byLevel[0] ?? 0))", textColor(0)), ("   ", .labelColor),
                     ("▼ \(hm(bad))", textColor(-1))]))
        // Share of the day per level, 30 blocks wide, very productive on the left.
        let width = 30
        var bar: [(String, NSColor)] = [], used = 0
        for (n, l) in LEVELS.enumerated() {
            let share = (byLevel[l.p] ?? 0) / total
            let blocks = n == LEVELS.count - 1 ? width - used : Int((share * Double(width)).rounded())
            if blocks > 0 { bar.append((String(repeating: "▆", count: blocks), l.color)); used += blocks }
        }
        line(styled(bar, font: NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)))
        if let f = focusStats() {
            header("Foco")
            line(styled([("↔ Cambias de app cada \(every(f.perHour))", .labelColor),
                         ("   \(Int(f.perHour.rounded())) por hora", .secondaryLabelColor)]))
            if let b = f.baseline, b > 0 {
                let diff = Int(((f.perHour / b - 1) * 100).rounded())
                let (txt, col): (String, NSColor) =
                    diff <= -15 ? ("\(-diff) % menos saltos: más foco que tu media", textColor(2)) :
                    diff < 15 ? ("En tu media (\(diff >= 0 ? "+" : "")\(diff) %)", textColor(0)) :
                    diff < 40 ? ("\(diff) % más saltos que tu media", textColor(-1)) :
                                ("\(diff) % más saltos que tu media", textColor(-2))
                line(styled([(txt, col), ("   media: cada \(every(b)), \(f.baseDays) " + (f.baseDays == 1 ? "día" : "días"),
                              .secondaryLabelColor)]))
            }
            if let l = f.longest, l.secs >= 60 {
                line(styled([("Foco más largo: ", .secondaryLabelColor), ("\(hm(l.secs)) en \(pretty(l.key))", .labelColor),
                             ("  (\(clock(l.start))–\(clock(l.end)))", .secondaryLabelColor)]))
            }
        }
        let ranked = byActivity.sorted { $0.value.secs > $1.value.secs }
        let top = ranked.filter { $0.value.p > 0 && $0.value.secs >= 60 }.prefix(3)
        let worst = ranked.filter { $0.value.p < 0 && $0.value.secs >= 60 }.prefix(3)
        header("Lo más productivo")
        if top.isEmpty { line(styled([("Nada todavía", .secondaryLabelColor)])) }
        for (k, v) in top {
            line(styled([("● ", textColor(v.p)), (pretty(k), .labelColor), ("\t" + hm(v.secs), .secondaryLabelColor)], tabs: true))
            lines.last?.submenu = detailMenu(k, segs, total: v.secs)
        }
        header("Lo que más te distrae")
        if worst.isEmpty { line(styled([("Nada que te distraiga hoy", .secondaryLabelColor)])) }
        for (k, v) in worst {
            line(styled([("● ", textColor(v.p)), (pretty(k), .labelColor), ("\t" + hm(v.secs), .secondaryLabelColor)], tabs: true))
            lines.last?.submenu = detailMenu(k, segs, total: v.secs)
        }
    }
    var at = menu.index(of: summarySeparator) + 1
    for i in lines { menu.insertItem(i, at: at); at += 1 }
    summaryItems = lines
}

func loadSummary() {
    var req = URLRequest(url: URL(string: "http://127.0.0.1:3917/api/day?source=local")!)
    req.timeoutInterval = 15
    URLSession.shared.dataTask(with: req) { data, _, _ in
        guard let d = data, let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
              let segs = j["segments"] as? [[String: Any]] else { return }
        DispatchQueue.main.async { showSummary(segs) }
    }.resume()
}

// Fresh numbers every time the menu opens, plus every 2 minutes in the background.
final class MenuWatcher: NSObject, NSMenuDelegate {
    func menuWillOpen(_ menu: NSMenu) { refresh(); loadSummary() }
}
let watcher = MenuWatcher()
menu.delegate = watcher
Timer.scheduledTimer(withTimeInterval: 120, repeats: true) { _ in loadSummary() }
DispatchQueue.main.asyncAfter(deadline: .now() + 5) { loadSummary() }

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
