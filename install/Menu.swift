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
let icon = NSImage(systemSymbolName: "clock", accessibilityDescription: "ScreenTimeTracker")
icon?.isTemplate = true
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
item.menu = menu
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
