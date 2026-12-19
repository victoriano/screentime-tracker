import AppKit

// The launcher execs the dashboard in place. Its PID stays the same.
let dashboardPID = getppid()
guard dashboardPID > 1 else { exit(0) }
let termination = DispatchSource.makeProcessSource(identifier: dashboardPID, eventMask: .exit, queue: .main)
termination.setEventHandler { exit(0) }
termination.resume()
guard getppid() == dashboardPID else { exit(0) }

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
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

final class Actions: NSObject {
    @objc func dashboard() {
        NSWorkspace.shared.open(URL(string: "http://localhost:3917")!)
    }
}
let actions = Actions()
let menu = NSMenu()
menu.addItem(withTitle: "ScreenTimeTracker", action: nil, keyEquivalent: "")
menu.addItem(withTitle: "Abrir panel", action: #selector(Actions.dashboard), keyEquivalent: "").target = actions
let warningItem = NSMenuItem(title: "", action: #selector(Actions.dashboard), keyEquivalent: "")
warningItem.target = actions
warningItem.isHidden = true
menu.addItem(warningItem)
item.menu = menu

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
            warningItem.isHidden = names.isEmpty
            warningItem.title = "Extensión de Chrome sin señal: " + names.joined(separator: ", ")
            item.button?.image = names.isEmpty ? icon : (warnIcon ?? icon)
            item.button?.toolTip = names.isEmpty ? "ScreenTimeTracker" : warningItem.title
        }
    }.resume()
}
Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { _ in checkHealth() }
DispatchQueue.main.asyncAfter(deadline: .now() + 15) { checkHealth() }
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
