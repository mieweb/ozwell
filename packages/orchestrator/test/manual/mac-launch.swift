// Run from an unlocked Mac desktop. The mounted-app test checks Install and Cancel.
// mac-launch <app> <isolated-home> <expected-origin> [loopback-registry-status-file]
// The connection test uses an installed copy with the same isolated identity
// seeded by mac-pairing.mjs. It never requests either desktop permission.
import AppKit
import ApplicationServices

enum SmokeFailure: Error { case failed(String) }
func check(_ condition: Bool, _ message: String) throws {
    if !condition { throw SmokeFailure.failed(message) }
}
func wait(_ seconds: TimeInterval, for message: String, until predicate: () -> Bool) throws {
    let end = Date().addingTimeInterval(seconds)
    while !predicate() {
        try check(Date() < end, message)
        RunLoop.current.run(until: Date().addingTimeInterval(0.15))
    }
}
func attr(_ item: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(item, key as CFString, &value) == .success ? value : nil
}
func allControls(_ app: AXUIElement) -> [AXUIElement] {
    var pending = (attr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    var visited: [AXUIElement] = []
    while let next = pending.popLast(), visited.count < 150 {
        if visited.contains(where: { CFEqual($0, next) }) { continue }
        visited.append(next)
        pending += (attr(next, kAXChildrenAttribute) as? [AXUIElement]) ?? []
    }
    return visited
}
func label(_ item: AXUIElement) -> String {
    return (attr(item, kAXTitleAttribute) as? String) ?? (attr(item, kAXDescriptionAttribute) as? String) ?? ""
}
func button(_ app: AXUIElement, _ title: String) -> AXUIElement? {
    return allControls(app).first { (attr($0, kAXRoleAttribute) as? String) == kAXButtonRole && label($0) == title }
}
func press(_ item: AXUIElement?, line: Int = #line) throws {
    guard let item else { throw SmokeFailure.failed("Missing control at line \(line)") }
    let result = AXUIElementPerformAction(item, kAXPressAction as CFString)
    if result != .success {
        throw SmokeFailure.failed("Press at line \(line) returned AX error \(result.rawValue)")
    }
}
// The app may exit before it can acknowledge the AX press. Verify actual
// termination on both paths and keep all other actions strict.
func cancelAndWait(_ ui: AXUIElement, _ app: NSRunningApplication) throws {
    guard let cancel = button(ui, "Cancel") else { throw SmokeFailure.failed("Missing Cancel button") }
    let result = AXUIElementPerformAction(cancel, kAXPressAction as CFString)
    try check(result == .success || result == .cannotComplete, "Cancel failed with AX error \(result.rawValue)")
    try wait(10, for: "Cancel did not close the app") { app.isTerminated }
}
func run() throws {
    let args = Array(CommandLine.arguments.dropFirst())
    try check(args.count == 3 || args.count == 4, "Expected Ozwell Control.app, isolated-home, expected-origin and optionally the loopback status file")
    let console = CGSessionCopyCurrentDictionary() as? [String: Any]
    try check(console?[kCGSessionOnConsoleKey as String] as? Bool == true &&
        console?["CGSSessionScreenIsLocked"] as? Bool != true,
        "An unlocked interactive console session is required for the LaunchServices window check")
    try check(AXIsProcessTrusted(), "The test runner requires existing Accessibility access to inspect its own app window")
    let appURL = URL(fileURLWithPath: args[0]).standardizedFileURL
    try check(appURL.lastPathComponent == "Ozwell Control.app", "Expected Ozwell Control.app")
    let home = URL(fileURLWithPath: args[1]).standardizedFileURL
    let fm = FileManager.default
    let origin = args[2]
    let installed = args.count == 4
    let identity = home.appendingPathComponent("connector.json")
    if installed {
        let url = URL(string: origin)
        try check(url?.scheme == "http" && url?.host == "127.0.0.1" && url?.port != nil, "Connection testing requires an isolated 127.0.0.1 Orchestrator")
        let data = try Data(contentsOf: identity)
        let saved = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        try check(saved?["origin"] as? String == origin && saved?["device_id"] is String, "Expected an isolated, enrolled device")
        try check(!fm.fileExists(atPath: appURL.deletingLastPathComponent().appendingPathComponent(".ozwell-pairing").path),
                  "The installed copy must reconnect without an adjacent invitation")
    } else {
        try check(try fm.contentsOfDirectory(atPath: home.path).isEmpty, "The install check requires an empty temporary home")
    }
    try check(!fm.fileExists(atPath: appURL.appendingPathComponent("Contents/Resources/Connect.command").path), "Unexpected second launchable command document")
    try check(fm.isExecutableFile(atPath: appURL.appendingPathComponent("Contents/Helpers/node").path) &&
        fm.isReadableFile(atPath: appURL.appendingPathComponent("Contents/Resources/neb/dist/neb/cli.js").path),
        "Expected the bundled Neb runtime and CLI")
    let config = NSWorkspace.OpenConfiguration()
    config.createsNewApplicationInstance = true
    config.activates = true
    config.arguments = ["-AppleLanguages", "(en)", "-ResumeDesktopSetup", "NO"]
    config.environment = [
        "HOME": home.path, "CFFIXED_USER_HOME": home.path, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
        "NEB_SHARING_FILE": home.appendingPathComponent("sharing.json").path,
        "NEB_CONNECTOR_STATE_FILE": identity.path,
        "NEB_EMP_FILE": home.appendingPathComponent("neb.emp").path,
        "NEB_TOKEN_FILE": home.appendingPathComponent("token").path,
        "NEB_PORT": "0", "NEB_HOST": "127.0.0.1", "NEB_DEVICE_NAME": "Isolated LaunchServices test",
    ]
    var opened: NSRunningApplication?, launchError: Error?
    NSWorkspace.shared.openApplication(at: appURL, configuration: config) { opened = $0; launchError = $1 }
    try wait(75, for: "Timed out waiting for LaunchServices to open Ozwell Control") { opened != nil || launchError != nil }
    if let launchError { throw launchError }
    guard let app = opened else { throw SmokeFailure.failed("No launched app") }
    defer { if !app.isTerminated { app.terminate() } }
    try check(app.bundleIdentifier == "org.mieweb.ozwell.connect-neb", "Unexpected app identity")
    let ui = AXUIElementCreateApplication(app.processIdentifier)
    try wait(20, for: "No native setup window appeared") {
        button(ui, installed ? "Connect" : "Open Applications") != nil && button(ui, "Cancel") != nil
    }
    let items = allControls(ui)
    try check(items.contains { (attr($0, kAXValueAttribute) as? String) == origin }, "Window did not display the expected origin")
    let boxes = items.filter { (attr($0, kAXRoleAttribute) as? String) == kAXCheckBoxRole }
    try check(boxes.count == 3 && Set(boxes.map(label)) == Set(["Desktop", "Shell", "Files"]), "Expected three resource choices")
    try check(boxes.allSatisfy { (attr($0, kAXValueAttribute) as? NSNumber)?.intValue == 0 }, "First launch must start with every resource off")
    if !installed {
        try check(button(ui, "Connect") == nil && button(ui, "Start sharing") == nil,
                  "The mounted image must only offer installation")
        try cancelAndWait(ui, app)
        try check(!fm.fileExists(atPath: identity.path), "Cancel should leave the Mac unpaired")
        print("The mounted app offered installation and closed without enrollment.")
        return
    }
    let folder = "Shared folder: " + home.path
    try check(items.contains { (attr($0, kAXValueAttribute) as? String) == folder }, "The app did not resolve the isolated HOME")
    // Check both button states without selecting Desktop or starting shared access.
    let shell = boxes.first { label($0) == "Shell" }
    try press(shell)
    try wait(5, for: "A selected resource should offer Start sharing") { button(ui, "Start sharing") != nil }
    try press(shell)
    try wait(5, for: "Status-only connection should offer Connect") {
        button(ui, "Connect") != nil && boxes.allSatisfy { (attr($0, kAXValueAttribute) as? NSNumber)?.intValue == 0 }
    }
    func registry() -> [String: Any]? {
        guard let data = fm.contents(atPath: args[3]) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
    let before = registry()
    try check(before?["count"] as? Int == 1 && before?["online"] as? Bool == false, "Expected one offline synthetic device")
    try press(button(ui, "Connect"))
    try wait(180, for: "Synthetic device did not come online with zero shares") {
        guard let state = registry() else { return false }
        return state["count"] as? Int == 1 && state["online"] as? Bool == true && (state["assets"] as? [String]) == []
    }
    try wait(10, for: "Native window did not report the connection") {
        allControls(ui).contains { ((attr($0, kAXValueAttribute) as? String) ?? "").contains("Connected") }
    }
    try press(button(ui, "Stop sharing"))
    try wait(20, for: "Stop sharing did not disconnect the isolated device") { (registry()?["online"] as? Bool) == false }
    try wait(10, for: "Window did not report that sharing stopped") {
        button(ui, "Cancel") != nil && allControls(ui).contains { (attr($0, kAXValueAttribute) as? String) == "Sharing stopped." }
    }
    try cancelAndWait(ui, app)
    print("Ozwell Control reconnected the existing device with no resources shared. Stop sharing disconnected it.")
}
do { try run() }
catch { FileHandle.standardError.write(Data("Mac launch smoke failed: \(error)\n".utf8)); exit(1) }
