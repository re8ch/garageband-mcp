import AppKit
import ApplicationServices
import AudioToolbox
import CoreAudio
import CoreGraphics
import CoreMIDI
import Foundation

enum BridgeError: Error, CustomStringConvertible {
    case message(String)

    var description: String {
        switch self {
        case .message(let text): return text
        }
    }
}

func jsonData(_ value: Any) throws -> Data {
    try JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys])
}

func printResult(_ data: Any) {
    do {
        let envelope: [String: Any] = ["ok": true, "data": data]
        FileHandle.standardOutput.write(try jsonData(envelope))
        FileHandle.standardOutput.write(Data("\n".utf8))
    } catch {
        printError(error)
    }
}

func printError(_ error: Error) {
    let envelope: [String: Any] = ["ok": false, "error": String(describing: error)]
    if let data = try? jsonData(envelope) {
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data("\n".utf8))
    }
}

func readStdinJSON() throws -> [String: Any] {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard !data.isEmpty else { return [:] }
    let object = try JSONSerialization.jsonObject(with: data)
    guard let dict = object as? [String: Any] else {
        throw BridgeError.message("stdin JSON must be an object")
    }
    return dict
}

func runningApp(bundleID: String) -> NSRunningApplication? {
    NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).first
}

func observeApp(bundleID: String) throws -> NSRunningApplication {
    guard let app = runningApp(bundleID: bundleID) else {
        throw BridgeError.message("Application is not running: \(bundleID)")
    }
    return app
}

func pathWithTildeExpanded(_ value: String) -> String {
    NSString(string: value).expandingTildeInPath
}

@discardableResult
func launchOrActivate(bundleID: String) throws -> NSRunningApplication {
    if let app = runningApp(bundleID: bundleID) {
        app.activate(options: [.activateAllWindows])
        return app
    }

    let url = try NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID)
        ?? { throw BridgeError.message("Application not found: \(bundleID)") }()

    let config = NSWorkspace.OpenConfiguration()
    config.activates = true

    var launchedApp: NSRunningApplication?
    var launchedError: Error?
    let semaphore = DispatchSemaphore(value: 0)
    NSWorkspace.shared.openApplication(at: url, configuration: config) { app, error in
        launchedApp = app
        launchedError = error
        semaphore.signal()
    }
    semaphore.wait()

    if let error = launchedError {
        throw error
    }
    guard let app = launchedApp else {
        throw BridgeError.message("Failed to launch application: \(bundleID)")
    }
    return app
}

func appElement(bundleID: String) throws -> AXUIElement {
    // Reading or acting through Accessibility does not require stealing focus.
    // Callers that genuinely require the foreground must use launch explicitly.
    let app = try observeApp(bundleID: bundleID)
    return AXUIElementCreateApplication(app.processIdentifier)
}

func axCopy(_ element: AXUIElement, _ attribute: String) -> AnyObject? {
    var value: AnyObject?
    let status = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
    return status == .success ? value : nil
}

func axString(_ element: AXUIElement, _ attribute: String) -> String? {
    axCopy(element, attribute) as? String
}

func axBool(_ element: AXUIElement, _ attribute: String) -> Bool? {
    axCopy(element, attribute) as? Bool
}

func axChildren(_ element: AXUIElement, attribute: String = kAXChildrenAttribute) -> [AXUIElement] {
    (axCopy(element, attribute) as? [AXUIElement]) ?? []
}

func axElement(_ value: AnyObject?) -> AXUIElement? {
    guard let value else { return nil }
    return (value as! AXUIElement)
}

func pointFromAXValue(_ value: AnyObject?) -> [String: Double]? {
    guard let axValue = value else { return nil }
    var point = CGPoint.zero
    if AXValueGetType(axValue as! AXValue) == .cgPoint,
       AXValueGetValue(axValue as! AXValue, .cgPoint, &point) {
        return ["x": point.x, "y": point.y]
    }
    return nil
}

func sizeFromAXValue(_ value: AnyObject?) -> [String: Double]? {
    guard let axValue = value else { return nil }
    var size = CGSize.zero
    if AXValueGetType(axValue as! AXValue) == .cgSize,
       AXValueGetValue(axValue as! AXValue, .cgSize, &size) {
        return ["width": size.width, "height": size.height]
    }
    return nil
}

func actionNames(_ element: AXUIElement) -> [String] {
    var actions: CFArray?
    let status = AXUIElementCopyActionNames(element, &actions)
    guard status == .success, let values = actions as? [String] else { return [] }
    return values
}

func attributeNames(_ element: AXUIElement) -> [String] {
    var attributes: CFArray?
    let status = AXUIElementCopyAttributeNames(element, &attributes)
    guard status == .success, let values = attributes as? [String] else { return [] }
    return values
}

func jsonSafeAXValue(_ value: AnyObject?) -> Any? {
    guard let value else { return nil }
    if let string = value as? String { return string }
    if let number = value as? NSNumber { return number }
    if let array = value as? [AnyObject] {
        return array.compactMap { jsonSafeAXValue($0) }
    }
    if CFGetTypeID(value) == AXValueGetTypeID() {
        let axValue = value as! AXValue
        switch AXValueGetType(axValue) {
        case .cgPoint:
            var point = CGPoint.zero
            if AXValueGetValue(axValue, .cgPoint, &point) { return ["x": point.x, "y": point.y] }
        case .cgSize:
            var size = CGSize.zero
            if AXValueGetValue(axValue, .cgSize, &size) { return ["width": size.width, "height": size.height] }
        case .cgRect:
            var rect = CGRect.zero
            if AXValueGetValue(axValue, .cgRect, &rect) {
                return ["x": rect.origin.x, "y": rect.origin.y, "width": rect.width, "height": rect.height]
            }
        default:
            return String(describing: value)
        }
    }
    if CFGetTypeID(value) == AXUIElementGetTypeID() {
        let element = value as! AXUIElement
        return [
            "role": axString(element, kAXRoleAttribute) ?? "",
            "title": axString(element, kAXTitleAttribute) ?? ""
        ]
    }
    return String(describing: value)
}

func snapshot(_ element: AXUIElement, depth: Int, maxDepth: Int, path: String = "", maxChildren: Int = 80) -> [String: Any] {
    var node: [String: Any] = [:]
    let role = axString(element, kAXRoleAttribute)
    let title = axString(element, kAXTitleAttribute)
    let description = axString(element, kAXDescriptionAttribute)
    let identifier = axString(element, kAXIdentifierAttribute)
    let menuItemMark = axString(element, "AXMenuItemMarkChar")
    let value = axCopy(element, kAXValueAttribute)

    node["path"] = path
    if let role { node["role"] = role }
    if let title, !title.isEmpty { node["title"] = title }
    if let description, !description.isEmpty { node["description"] = description }
    if let identifier, !identifier.isEmpty { node["identifier"] = identifier }
    if let menuItemMark, !menuItemMark.isEmpty { node["menuItemMark"] = menuItemMark }
    if let enabled = axBool(element, kAXEnabledAttribute) { node["enabled"] = enabled }
    if let stringValue = value as? String, !stringValue.isEmpty { node["value"] = stringValue }
    if let numberValue = value as? NSNumber { node["value"] = numberValue }
    if let position = pointFromAXValue(axCopy(element, kAXPositionAttribute)) { node["position"] = position }
    if let size = sizeFromAXValue(axCopy(element, kAXSizeAttribute)) { node["size"] = size }

    let actions = actionNames(element)
    if !actions.isEmpty { node["actions"] = actions }

    if depth < maxDepth {
        let children = Array(axChildren(element).prefix(maxChildren))
        let childNodes = children.enumerated().map { index, child in
            let childPath = path.isEmpty ? "\(index)" : "\(path).\(index)"
            return snapshot(child, depth: depth + 1, maxDepth: maxDepth, path: childPath, maxChildren: maxChildren)
        }
        if !childNodes.isEmpty { node["children"] = childNodes }
    }
    return node
}

func titleMatches(_ element: AXUIElement, titleContains: String) -> Bool {
    if titleContains.isEmpty { return true }
    let haystacks = [
        axString(element, kAXTitleAttribute),
        axString(element, kAXDescriptionAttribute),
        axString(element, kAXValueAttribute),
        axString(element, kAXIdentifierAttribute)
    ].compactMap { $0?.lowercased() }
    return haystacks.contains { $0.contains(titleContains.lowercased()) }
}

func findElement(_ element: AXUIElement, titleContains: String, role: String, depth: Int, maxDepth: Int) -> AXUIElement? {
    let roleOK = role.isEmpty || axString(element, kAXRoleAttribute) == role
    if roleOK && titleMatches(element, titleContains: titleContains) {
        return element
    }
    guard depth < maxDepth else { return nil }
    for child in axChildren(element) {
        if let found = findElement(child, titleContains: titleContains, role: role, depth: depth + 1, maxDepth: maxDepth) {
            return found
        }
    }
    return nil
}

func findElements(_ element: AXUIElement, titleContains: String, role: String, depth: Int, maxDepth: Int, path: String, limit: Int, results: inout [[String: Any]]) {
    if results.count >= limit { return }
    let roleOK = role.isEmpty || axString(element, kAXRoleAttribute) == role
    if roleOK && titleMatches(element, titleContains: titleContains) {
        var node = snapshot(element, depth: 0, maxDepth: 0)
        node["path"] = path
        results.append(node)
    }
    guard depth < maxDepth else { return }
    let children = axChildren(element)
    for (index, child) in children.enumerated() {
        let childPath = path.isEmpty ? "\(index)" : "\(path).\(index)"
        findElements(child, titleContains: titleContains, role: role, depth: depth + 1, maxDepth: maxDepth, path: childPath, limit: limit, results: &results)
        if results.count >= limit { return }
    }
}

func elementAtPath(_ root: AXUIElement, path: String) throws -> AXUIElement {
    if path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return root }
    var current = root
    for part in path.split(separator: ".") {
        guard let index = Int(part) else { throw BridgeError.message("Invalid AX path component: \(part)") }
        let children = axChildren(current)
        guard index >= 0, index < children.count else {
            throw BridgeError.message("AX path index out of range: \(part)")
        }
        current = children[index]
    }
    return current
}

func resolveElement(bundleID: String, input: [String: Any]) throws -> AXUIElement {
    let root = try appElement(bundleID: bundleID)
    if let path = input["path"] as? String {
        return try elementAtPath(root, path: path)
    }
    let titleContains = (input["titleContains"] as? String) ?? ""
    let role = (input["role"] as? String) ?? ""
    let maxDepth = (input["maxDepth"] as? Int) ?? 8
    guard let element = findElement(root, titleContains: titleContains, role: role, depth: 0, maxDepth: maxDepth) else {
        throw BridgeError.message("AX element not found")
    }
    return element
}

func findElementsForInput(bundleID: String, input: [String: Any]) throws -> [[String: Any]] {
    let root = try appElement(bundleID: bundleID)
    let titleContains = (input["titleContains"] as? String) ?? ""
    let role = (input["role"] as? String) ?? ""
    let maxDepth = (input["maxDepth"] as? Int) ?? 8
    let limit = (input["limit"] as? Int) ?? 100
    var results: [[String: Any]] = []
    findElements(root, titleContains: titleContains, role: role, depth: 0, maxDepth: maxDepth, path: "", limit: limit, results: &results)
    return results
}

func waitForElement(bundleID: String, input: [String: Any]) throws -> [String: Any] {
    let timeoutMs = max(0, (input["timeoutMs"] as? Double) ?? 5000)
    let intervalMs = max(50, (input["intervalMs"] as? Double) ?? 250)
    let deadline = Date().addingTimeInterval(timeoutMs / 1000)
    while true {
        let matches = try findElementsForInput(bundleID: bundleID, input: input)
        if let first = matches.first {
            return ["found": true, "match": first, "count": matches.count]
        }
        if Date() >= deadline {
            return ["found": false, "count": 0]
        }
        Thread.sleep(forTimeInterval: intervalMs / 1000)
    }
}

func pressElement(_ element: AXUIElement) throws {
    let status = AXUIElementPerformAction(element, kAXPressAction as CFString)
    guard status == .success else {
        throw BridgeError.message("AXPress failed with status \(status.rawValue)")
    }
}

func describeElement(_ element: AXUIElement) -> [String: Any] {
    var output = snapshot(element, depth: 0, maxDepth: 0)
    let attributes = attributeNames(element)
    output["attributes"] = attributes
    var values: [String: Any] = [:]
    for attribute in attributes {
        if let value = jsonSafeAXValue(axCopy(element, attribute)) {
            values[attribute] = value
        }
    }
    output["attributeValues"] = values
    return output
}

func performAction(_ element: AXUIElement, action: String) throws {
    let status = AXUIElementPerformAction(element, action as CFString)
    guard status == .success else {
        throw BridgeError.message("\(action) failed with status \(status.rawValue)")
    }
}

func setAXValue(_ element: AXUIElement, value: Any) throws {
    let status = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFTypeRef)
    guard status == .success else {
        throw BridgeError.message("Set AXValue failed with status \(status.rawValue)")
    }
}

func setAXFocused(_ element: AXUIElement) throws {
    let status = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, true as CFTypeRef)
    guard status == .success else {
        throw BridgeError.message("Set AXFocused failed with status \(status.rawValue)")
    }
}

func clickMenu(bundleID: String, path: [String]) throws -> [String: Any] {
    guard !path.isEmpty else { throw BridgeError.message("Menu path is empty") }
    let app = try appElement(bundleID: bundleID)
    guard let menuBar = axCopy(app, kAXMenuBarAttribute) as! AXUIElement? else {
        throw BridgeError.message("No AX menu bar found")
    }

    var current: AXUIElement? = menuBar
    for (index, wanted) in path.enumerated() {
        guard let parent = current else { throw BridgeError.message("Menu path broke before \(wanted)") }
        let children = axChildren(parent)
        guard let match = children.first(where: { titleMatches($0, titleContains: wanted) }) else {
            throw BridgeError.message("Menu item not found: \(wanted)")
        }
        if index == path.count - 1 {
            try pressElement(match)
            return ["clicked": path]
        }
        try pressElement(match)
        Thread.sleep(forTimeInterval: 0.2)
        current = childMenu(of: match) ?? match
    }
    return ["clicked": path]
}

func menuSnapshot(bundleID: String, path: [String], maxDepth: Int) throws -> [String: Any] {
    let app = try appElement(bundleID: bundleID)
    guard let menuBar = axCopy(app, kAXMenuBarAttribute) as! AXUIElement? else {
        throw BridgeError.message("No AX menu bar found")
    }
    if path.isEmpty {
        return snapshot(menuBar, depth: 0, maxDepth: maxDepth)
    }

    var current: AXUIElement = menuBar
    for wanted in path {
        guard let match = axChildren(current).first(where: { titleMatches($0, titleContains: wanted) }) else {
            throw BridgeError.message("Menu path item not found: \(wanted)")
        }
        try pressElement(match)
        Thread.sleep(forTimeInterval: 0.2)
        current = axElement(axCopy(match, "AXMenu")) ?? match
    }
    return snapshot(current, depth: 0, maxDepth: maxDepth)
}

func intAttribute(_ element: AXUIElement, _ attribute: String) -> Int? {
    if let number = axCopy(element, attribute) as? NSNumber {
        return number.intValue
    }
    return nil
}

func menuShortcut(_ element: AXUIElement) -> [String: Any]? {
    var shortcut: [String: Any] = [:]
    if let char = axString(element, "AXMenuItemCmdChar"), !char.isEmpty {
        shortcut["char"] = char
    }
    if let glyph = intAttribute(element, "AXMenuItemCmdGlyph") {
        shortcut["glyph"] = glyph
    }
    if let virtualKey = intAttribute(element, "AXMenuItemCmdVirtualKey") {
        shortcut["virtualKey"] = virtualKey
    }
    if let modifiers = intAttribute(element, "AXMenuItemCmdModifiers") {
        shortcut["modifiersRaw"] = modifiers
    }
    return shortcut.isEmpty ? nil : shortcut
}

func menuCommandInfo(_ element: AXUIElement, path: [String]) -> [String: Any] {
    var info: [String: Any] = [
        "path": path,
        "id": path.joined(separator: " > ")
    ]
    if let role = axString(element, kAXRoleAttribute) { info["role"] = role }
    if let title = axString(element, kAXTitleAttribute), !title.isEmpty { info["title"] = title }
    if let enabled = axBool(element, kAXEnabledAttribute) { info["enabled"] = enabled }
    if let menuItemMark = axString(element, "AXMenuItemMarkChar"), !menuItemMark.isEmpty { info["menuItemMark"] = menuItemMark }
    if let shortcut = menuShortcut(element) { info["shortcut"] = shortcut }
    let actions = actionNames(element)
    if !actions.isEmpty { info["actions"] = actions }
    return info
}

func childMenu(of element: AXUIElement) -> AXUIElement? {
    if let menu = axElement(axCopy(element, "AXMenu")) { return menu }
    return axChildren(element).first(where: { axString($0, kAXRoleAttribute) == "AXMenu" })
}

func collectMenuCommands(_ element: AXUIElement, path: [String], depth: Int, maxDepth: Int, commands: inout [[String: Any]]) {
    guard depth <= maxDepth else { return }
    let children = axChildren(element)
    for child in children {
        let title = axString(child, kAXTitleAttribute) ?? ""
        let role = axString(child, kAXRoleAttribute) ?? ""
        let nextPath = title.isEmpty ? path : path + [title]

        if role == "AXMenuItem" {
            commands.append(menuCommandInfo(child, path: nextPath))
        }

        if let submenu = childMenu(of: child) {
            collectMenuCommands(submenu, path: nextPath, depth: depth + 1, maxDepth: maxDepth, commands: &commands)
        } else if role == "AXMenu" || role == "AXMenuBar" {
            collectMenuCommands(child, path: nextPath, depth: depth + 1, maxDepth: maxDepth, commands: &commands)
        }
    }
}

func menuCommandIndex(bundleID: String, maxDepth: Int) throws -> [String: Any] {
    let app = try appElement(bundleID: bundleID)
    guard let menuBar = axCopy(app, kAXMenuBarAttribute) as! AXUIElement? else {
        throw BridgeError.message("No AX menu bar found")
    }

    var commands: [[String: Any]] = []
    for topItem in axChildren(menuBar) {
        let topTitle = axString(topItem, kAXTitleAttribute) ?? ""
        if topTitle.isEmpty { continue }
        try? pressElement(topItem)
        Thread.sleep(forTimeInterval: 0.12)
        if let menu = childMenu(of: topItem) {
            collectMenuCommands(menu, path: [topTitle], depth: 0, maxDepth: maxDepth, commands: &commands)
        }
    }
    try? performAction(menuBar, action: "AXCancel")
    return ["count": commands.count, "commands": commands]
}

let keyCodes: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
    "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
    "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "l": 37, "j": 38,
    "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47,
    "`": 50, "space": 49, "return": 36, "enter": 36, "tab": 48, "escape": 53, "delete": 51,
    "left": 123, "right": 124, "down": 125, "up": 126
]

func flags(_ modifiers: [String]) -> CGEventFlags {
    var result = CGEventFlags()
    for modifier in modifiers {
        switch modifier {
        case "command": result.insert(.maskCommand)
        case "shift": result.insert(.maskShift)
        case "option": result.insert(.maskAlternate)
        case "control": result.insert(.maskControl)
        default: continue
        }
    }
    return result
}

func sendKeystroke(bundleID: String, key: String, modifiers: [String]) throws -> [String: Any] {
    try launchOrActivate(bundleID: bundleID)
    Thread.sleep(forTimeInterval: 0.1)
    let normalized = key.lowercased()
    guard let code = keyCodes[normalized] ?? (normalized.count == 1 ? keyCodes[normalized] : nil) else {
        throw BridgeError.message("Unsupported key: \(key)")
    }
    let eventSource = CGEventSource(stateID: .hidSystemState)
    let down = CGEvent(keyboardEventSource: eventSource, virtualKey: code, keyDown: true)
    let up = CGEvent(keyboardEventSource: eventSource, virtualKey: code, keyDown: false)
    let eventFlags = flags(modifiers)
    down?.flags = eventFlags
    up?.flags = eventFlags
    down?.post(tap: .cghidEventTap)
    up?.post(tap: .cghidEventTap)
    return ["key": key, "modifiers": modifiers]
}

func typeText(bundleID: String, text: String) throws -> [String: Any] {
    try launchOrActivate(bundleID: bundleID)
    Thread.sleep(forTimeInterval: 0.1)
    let source = CGEventSource(stateID: .hidSystemState)
    for scalar in text.unicodeScalars {
        var chars = [UniChar](String(scalar).utf16)
        let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true)
        let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false)
        down?.keyboardSetUnicodeString(stringLength: chars.count, unicodeString: &chars)
        up?.keyboardSetUnicodeString(stringLength: chars.count, unicodeString: &chars)
        down?.post(tap: .cghidEventTap)
        up?.post(tap: .cghidEventTap)
    }
    return ["typedCharacters": text.count]
}

func pasteText(bundleID: String, text: String) throws -> [String: Any] {
    try launchOrActivate(bundleID: bundleID)
    Thread.sleep(forTimeInterval: 0.1)
    let pasteboard = NSPasteboard.general
    pasteboard.clearContents()
    pasteboard.setString(text, forType: .string)
    return try sendKeystroke(bundleID: bundleID, key: "v", modifiers: ["command"]).merging(["pastedCharacters": text.count]) { current, _ in current }
}

func mouseEvent(type: CGEventType, point: CGPoint, button: CGMouseButton = .left) {
    let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button)
    event?.post(tap: .cghidEventTap)
}

func cursorPoint() -> [String: Double] {
    let point = CGEvent(source: nil)?.location ?? .zero
    return ["x": point.x, "y": point.y]
}

func backgroundSafetyAudit(bundleID: String) throws -> [String: Any] {
    let frontmostBefore = NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""
    let cursorBefore = cursorPoint()
    let app = try observeApp(bundleID: bundleID)
    let root = AXUIElementCreateApplication(app.processIdentifier)
    let observed = snapshot(root, depth: 0, maxDepth: 2)
    let windows = try cgWindows(bundleID: bundleID)
    let frontmostAfter = NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""
    let cursorAfter = cursorPoint()
    return [
        "bundleID": bundleID,
        "pid": app.processIdentifier,
        "frontmostBefore": frontmostBefore,
        "frontmostAfter": frontmostAfter,
        "frontmostUnchanged": frontmostBefore == frontmostAfter,
        "cursorBefore": cursorBefore,
        "cursorAfter": cursorAfter,
        "cursorUnchanged": cursorBefore["x"] == cursorAfter["x"] && cursorBefore["y"] == cursorAfter["y"],
        "observedRole": observed["role"] ?? "",
        "windowCount": windows.count
    ]
}

func mouseClick(x: Double, y: Double, buttonName: String, clicks: Int) -> [String: Any] {
    let cursorBefore = cursorPoint()
    let button: CGMouseButton = buttonName == "right" ? .right : .left
    let downType: CGEventType = button == .right ? .rightMouseDown : .leftMouseDown
    let upType: CGEventType = button == .right ? .rightMouseUp : .leftMouseUp
    let point = CGPoint(x: x, y: y)
    for _ in 0..<max(1, clicks) {
        mouseEvent(type: downType, point: point, button: button)
        mouseEvent(type: upType, point: point, button: button)
    }
    return [
        "clicked": ["x": x, "y": y, "button": buttonName, "clicks": max(1, clicks)],
        "cursorBefore": cursorBefore,
        "cursorAfter": cursorPoint()
    ]
}

func mouseDrag(fromX: Double, fromY: Double, toX: Double, toY: Double, durationMs: Double) -> [String: Any] {
    let cursorBefore = cursorPoint()
    let start = CGPoint(x: fromX, y: fromY)
    let end = CGPoint(x: toX, y: toY)
    mouseEvent(type: .leftMouseDown, point: start)
    let steps = max(1, Int(durationMs / 16))
    for step in 1...steps {
        let fraction = Double(step) / Double(steps)
        let point = CGPoint(x: start.x + (end.x - start.x) * fraction, y: start.y + (end.y - start.y) * fraction)
        mouseEvent(type: .leftMouseDragged, point: point)
        Thread.sleep(forTimeInterval: max(0, durationMs / Double(steps)) / 1000)
    }
    mouseEvent(type: .leftMouseUp, point: end)
    return [
        "dragged": ["from": ["x": fromX, "y": fromY], "to": ["x": toX, "y": toY]],
        "cursorBefore": cursorBefore,
        "cursorAfter": cursorPoint()
    ]
}

func scrollWheel(deltaX: Int, deltaY: Int) -> [String: Any] {
    let cursorBefore = cursorPoint()
    let event = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: Int32(deltaY), wheel2: Int32(deltaX), wheel3: 0)
    event?.post(tap: .cghidEventTap)
    return [
        "scrolled": ["deltaX": deltaX, "deltaY": deltaY],
        "cursorBefore": cursorBefore,
        "cursorAfter": cursorPoint()
    ]
}

func midiName(_ object: MIDIObjectRef) -> String {
    var unmanaged: Unmanaged<CFString>?
    let status = MIDIObjectGetStringProperty(object, kMIDIPropertyName, &unmanaged)
    guard status == noErr, let value = unmanaged?.takeRetainedValue() else {
        return "Unnamed MIDI Destination"
    }
    return value as String
}

func midiStringProperty(_ object: MIDIObjectRef, _ property: CFString) -> String? {
    var unmanaged: Unmanaged<CFString>?
    let status = MIDIObjectGetStringProperty(object, property, &unmanaged)
    guard status == noErr, let value = unmanaged?.takeRetainedValue() else {
        return nil
    }
    return value as String
}

func midiIntegerProperty(_ object: MIDIObjectRef, _ property: CFString) -> Int? {
    var value: Int32 = 0
    let status = MIDIObjectGetIntegerProperty(object, property, &value)
    guard status == noErr else {
        return nil
    }
    return Int(value)
}

func midiObjectInfo(_ object: MIDIObjectRef) -> [String: Any] {
    var info: [String: Any] = [
        "name": midiName(object)
    ]
    if let displayName = midiStringProperty(object, kMIDIPropertyDisplayName) { info["displayName"] = displayName }
    if let manufacturer = midiStringProperty(object, kMIDIPropertyManufacturer) { info["manufacturer"] = manufacturer }
    if let model = midiStringProperty(object, kMIDIPropertyModel) { info["model"] = model }
    if let driverOwner = midiStringProperty(object, kMIDIPropertyDriverOwner) { info["driverOwner"] = driverOwner }
    if let uniqueID = midiIntegerProperty(object, kMIDIPropertyUniqueID) { info["uniqueID"] = uniqueID }
    if let offline = midiIntegerProperty(object, kMIDIPropertyOffline) { info["offline"] = offline != 0 }
    if let isPrivate = midiIntegerProperty(object, kMIDIPropertyPrivate) { info["private"] = isPrivate != 0 }
    return info
}

func midiDestinations() -> [[String: Any]] {
    let count = MIDIGetNumberOfDestinations()
    return (0..<count).map { index in
        let endpoint = MIDIGetDestination(index)
        return ["index": index, "name": midiName(endpoint)]
    }
}

func midiEndpointInfo(_ endpoint: MIDIEndpointRef, index: Int, direction: String) -> [String: Any] {
    var info = midiObjectInfo(endpoint)
    info["index"] = index
    info["direction"] = direction
    return info
}

func midiEntityInfo(_ entity: MIDIEntityRef, index: Int) -> [String: Any] {
    var info = midiObjectInfo(entity)
    info["index"] = index
    info["sources"] = (0..<MIDIEntityGetNumberOfSources(entity)).map { sourceIndex in
        midiEndpointInfo(MIDIEntityGetSource(entity, sourceIndex), index: sourceIndex, direction: "source")
    }
    info["destinations"] = (0..<MIDIEntityGetNumberOfDestinations(entity)).map { destinationIndex in
        midiEndpointInfo(MIDIEntityGetDestination(entity, destinationIndex), index: destinationIndex, direction: "destination")
    }
    return info
}

func midiDeviceInfo(_ device: MIDIDeviceRef, index: Int) -> [String: Any] {
    var info = midiObjectInfo(device)
    info["index"] = index
    info["entities"] = (0..<MIDIDeviceGetNumberOfEntities(device)).map { entityIndex in
        midiEntityInfo(MIDIDeviceGetEntity(device, entityIndex), index: entityIndex)
    }
    return info
}

func midiTopology(input: [String: Any]) -> [String: Any] {
    let query = ((input["query"] as? String) ?? "").lowercased()
    let includeDevices = (input["includeDevices"] as? Bool) ?? true
    let sources = (0..<MIDIGetNumberOfSources()).map { index in
        midiEndpointInfo(MIDIGetSource(index), index: index, direction: "source")
    }
    let destinations = (0..<MIDIGetNumberOfDestinations()).map { index in
        midiEndpointInfo(MIDIGetDestination(index), index: index, direction: "destination")
    }
    let devices = includeDevices
        ? (0..<MIDIGetNumberOfDevices()).map { index in midiDeviceInfo(MIDIGetDevice(index), index: index) }
        : []

    func matches(_ value: [String: Any]) -> Bool {
        if query.isEmpty { return true }
        let text = "\(value["name"] ?? "") \(value["displayName"] ?? "") \(value["manufacturer"] ?? "") \(value["model"] ?? "") \(value["driverOwner"] ?? "") \(value["uniqueID"] ?? "")".lowercased()
        return text.contains(query)
    }

    let filteredSources = sources.filter(matches)
    let filteredDestinations = destinations.filter(matches)
    let filteredDevices = devices.filter(matches)

    return [
        "query": query,
        "sourceCount": MIDIGetNumberOfSources(),
        "destinationCount": MIDIGetNumberOfDestinations(),
        "deviceCount": MIDIGetNumberOfDevices(),
        "sources": filteredSources,
        "destinations": filteredDestinations,
        "devices": filteredDevices
    ]
}

func midiDestination(named name: String) throws -> MIDIEndpointRef {
    let destinations = midiDestinations()
    if !name.isEmpty {
        for destination in destinations {
            if let candidate = destination["name"] as? String,
               candidate.lowercased().contains(name.lowercased()),
               let index = destination["index"] as? Int {
                return MIDIGetDestination(index)
            }
        }
        throw BridgeError.message("MIDI destination not found: \(name)")
    }
    guard MIDIGetNumberOfDestinations() > 0 else {
        throw BridgeError.message("No CoreMIDI destinations found. Enable IAC Driver or connect a virtual MIDI target.")
    }
    return MIDIGetDestination(0)
}

func sendMIDIMessage(port: MIDIPortRef, destination: MIDIEndpointRef, bytes: [UInt8]) throws {
    var packetList = MIDIPacketList()
    let status = withUnsafeMutablePointer(to: &packetList) { listPointer -> OSStatus in
        let packet = MIDIPacketListInit(listPointer)
        _ = bytes.withUnsafeBufferPointer { buffer in
            MIDIPacketListAdd(listPointer, MemoryLayout<MIDIPacketList>.size, packet, 0, bytes.count, buffer.baseAddress!)
        }
        return MIDISend(port, destination, listPointer)
    }
    guard status == noErr else {
        throw BridgeError.message("MIDISend failed with status \(status)")
    }
}

func midiBytes(event: [String: Any], defaultChannel: Int) throws -> [UInt8] {
    let type = (event["type"] as? String) ?? "note_on"
    let channel = UInt8(max(0, min(15, (event["channel"] as? Int) ?? defaultChannel)))
    switch type {
    case "note_on":
        return [0x90 | channel, UInt8(max(0, min(127, (event["note"] as? Int) ?? 60))), UInt8(max(0, min(127, (event["velocity"] as? Int) ?? 90)))]
    case "note_off":
        return [0x80 | channel, UInt8(max(0, min(127, (event["note"] as? Int) ?? 60))), UInt8(max(0, min(127, (event["velocity"] as? Int) ?? 0)))]
    case "cc":
        return [0xB0 | channel, UInt8(max(0, min(127, (event["controller"] as? Int) ?? 1))), UInt8(max(0, min(127, (event["value"] as? Int) ?? 0)))]
    case "program":
        return [0xC0 | channel, UInt8(max(0, min(127, (event["program"] as? Int) ?? 0)))]
    case "channel_pressure":
        return [0xD0 | channel, UInt8(max(0, min(127, (event["pressure"] as? Int) ?? 0)))]
    case "poly_pressure":
        return [0xA0 | channel, UInt8(max(0, min(127, (event["note"] as? Int) ?? 60))), UInt8(max(0, min(127, (event["pressure"] as? Int) ?? 0)))]
    case "pitch_bend":
        let value = max(0, min(16383, (event["value"] as? Int) ?? 8192))
        return [0xE0 | channel, UInt8(value & 0x7F), UInt8((value >> 7) & 0x7F)]
    case "raw":
        guard let raw = event["bytes"] as? [Int], !raw.isEmpty else {
            throw BridgeError.message("raw MIDI event requires bytes")
        }
        return raw.map { UInt8(max(0, min(255, $0))) }
    default:
        throw BridgeError.message("Unsupported MIDI event type: \(type)")
    }
}

func sendMIDI(input: [String: Any]) throws -> [String: Any] {
    let destinationName = (input["destination"] as? String) ?? ""
    let defaultChannel = (input["channel"] as? Int) ?? 0
    guard let events = input["events"] as? [[String: Any]] else {
        throw BridgeError.message("events must be an array")
    }

    var client = MIDIClientRef()
    var port = MIDIPortRef()
    try check(MIDIClientCreate("GarageBand MCP" as CFString, nil, nil, &client), "MIDIClientCreate")
    try check(MIDIOutputPortCreate(client, "GarageBand MCP Output" as CFString, &port), "MIDIOutputPortCreate")
    let destination = try midiDestination(named: destinationName)

    let sorted = events.sorted {
        (($0["timeMs"] as? Double) ?? 0) < (($1["timeMs"] as? Double) ?? 0)
    }
    var elapsed = 0.0
    for event in sorted {
        let target = max(0, (event["timeMs"] as? Double) ?? 0)
        if target > elapsed {
            Thread.sleep(forTimeInterval: (target - elapsed) / 1000)
            elapsed = target
        }
        try sendMIDIMessage(port: port, destination: destination, bytes: try midiBytes(event: event, defaultChannel: defaultChannel))
    }

    MIDIPortDispose(port)
    MIDIClientDispose(client)
    return ["sent": events.count, "destination": midiName(destination)]
}

func check(_ status: OSStatus, _ label: String) throws {
    guard status == noErr else {
        throw BridgeError.message("\(label) failed with status \(status)")
    }
}

func fourCC(_ value: OSType) -> String {
    let scalars = [
        UnicodeScalar((value >> 24) & 0xff),
        UnicodeScalar((value >> 16) & 0xff),
        UnicodeScalar((value >> 8) & 0xff),
        UnicodeScalar(value & 0xff)
    ]
    return String(String.UnicodeScalarView(scalars.compactMap { $0 }))
}

func audioUnitTypes(category: String) -> [(String, OSType)] {
    let all: [(String, OSType)] = [
        ("output", kAudioUnitType_Output),
        ("music_device", kAudioUnitType_MusicDevice),
        ("music_effect", kAudioUnitType_MusicEffect),
        ("format_converter", kAudioUnitType_FormatConverter),
        ("effect", kAudioUnitType_Effect),
        ("mixer", kAudioUnitType_Mixer),
        ("panner", kAudioUnitType_Panner),
        ("generator", kAudioUnitType_Generator),
        ("offline_effect", kAudioUnitType_OfflineEffect),
        ("midi_processor", kAudioUnitType_MIDIProcessor)
    ]
    if category == "all" || category.isEmpty { return all }
    return all.filter { $0.0 == category }
}

func audioComponents(input: [String: Any]) -> [String: Any] {
    let category = ((input["category"] as? String) ?? "all").lowercased()
    let query = ((input["query"] as? String) ?? "").lowercased()
    let limit = max(1, min((input["limit"] as? Int) ?? 500, 5000))
    var results: [[String: Any]] = []
    var seen = Set<String>()

    for (categoryName, componentType) in audioUnitTypes(category: category) {
        var description = AudioComponentDescription(
            componentType: componentType,
            componentSubType: 0,
            componentManufacturer: 0,
            componentFlags: 0,
            componentFlagsMask: 0
        )
        var current: AudioComponent? = nil
        while results.count < limit {
            guard let component = AudioComponentFindNext(current, &description) else { break }
            current = component

            var componentDescription = AudioComponentDescription()
            AudioComponentGetDescription(component, &componentDescription)

            var unmanagedName: Unmanaged<CFString>?
            AudioComponentCopyName(component, &unmanagedName)
            let componentName = unmanagedName?.takeRetainedValue() as String? ?? ""
            let key = "\(componentDescription.componentType)-\(componentDescription.componentSubType)-\(componentDescription.componentManufacturer)-\(componentName)"
            if seen.contains(key) { continue }
            seen.insert(key)

            let haystack = "\(componentName) \(fourCC(componentDescription.componentSubType)) \(fourCC(componentDescription.componentManufacturer)) \(categoryName)".lowercased()
            if !query.isEmpty && !haystack.contains(query) { continue }

            results.append([
                "name": componentName,
                "category": categoryName,
                "type": fourCC(componentDescription.componentType),
                "subtype": fourCC(componentDescription.componentSubType),
                "manufacturer": fourCC(componentDescription.componentManufacturer),
                "typeCode": componentDescription.componentType,
                "subtypeCode": componentDescription.componentSubType,
                "manufacturerCode": componentDescription.componentManufacturer,
                "flags": componentDescription.componentFlags,
                "flagsMask": componentDescription.componentFlagsMask
            ])
        }
    }

    let counts = results.reduce(into: [String: Int]()) { partial, component in
        let category = component["category"] as? String ?? "unknown"
        partial[category] = (partial[category] ?? 0) + 1
    }

    return [
        "count": results.count,
        "truncated": results.count >= limit,
        "category": category,
        "query": query,
        "countsByCategory": counts,
        "components": results
    ]
}

func audioObjectString(_ objectID: AudioObjectID, _ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> String? {
    var address = AudioObjectPropertyAddress(
        mSelector: selector,
        mScope: scope,
        mElement: kAudioObjectPropertyElementMain
    )
    guard AudioObjectHasProperty(objectID, &address) else { return nil }
    let value = UnsafeMutablePointer<CFString?>.allocate(capacity: 1)
    value.initialize(to: nil)
    defer {
        value.deinitialize(count: 1)
        value.deallocate()
    }
    var size = UInt32(MemoryLayout<CFString?>.size)
    let status = AudioObjectGetPropertyData(objectID, &address, 0, nil, &size, value)
    guard status == noErr else { return nil }
    return value.pointee as String?
}

func audioObjectUInt32(_ objectID: AudioObjectID, _ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> UInt32? {
    var address = AudioObjectPropertyAddress(
        mSelector: selector,
        mScope: scope,
        mElement: kAudioObjectPropertyElementMain
    )
    guard AudioObjectHasProperty(objectID, &address) else { return nil }
    var value: UInt32 = 0
    var size = UInt32(MemoryLayout<UInt32>.size)
    let status = AudioObjectGetPropertyData(objectID, &address, 0, nil, &size, &value)
    guard status == noErr else { return nil }
    return value
}

func audioObjectFloat64(_ objectID: AudioObjectID, _ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> Float64? {
    var address = AudioObjectPropertyAddress(
        mSelector: selector,
        mScope: scope,
        mElement: kAudioObjectPropertyElementMain
    )
    guard AudioObjectHasProperty(objectID, &address) else { return nil }
    var value = Float64(0)
    var size = UInt32(MemoryLayout<Float64>.size)
    let status = AudioObjectGetPropertyData(objectID, &address, 0, nil, &size, &value)
    guard status == noErr else { return nil }
    return value
}

func audioDeviceStreamCount(_ deviceID: AudioDeviceID, _ scope: AudioObjectPropertyScope) -> Int {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyStreams,
        mScope: scope,
        mElement: kAudioObjectPropertyElementMain
    )
    guard AudioObjectHasProperty(deviceID, &address) else { return 0 }
    var size: UInt32 = 0
    let status = AudioObjectGetPropertyDataSize(deviceID, &address, 0, nil, &size)
    guard status == noErr else { return 0 }
    return Int(size) / MemoryLayout<AudioStreamID>.size
}

func defaultAudioDevice(_ selector: AudioObjectPropertySelector) -> AudioDeviceID? {
    var address = AudioObjectPropertyAddress(
        mSelector: selector,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var deviceID = AudioDeviceID(0)
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    let status = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &deviceID)
    guard status == noErr, deviceID != 0 else { return nil }
    return deviceID
}

func audioDevices(input: [String: Any]) -> [String: Any] {
    let direction = ((input["direction"] as? String) ?? "all").lowercased()
    let query = ((input["query"] as? String) ?? "").lowercased()
    let limit = max(1, min((input["limit"] as? Int) ?? 500, 5000))

    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDevices,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    let sizeStatus = AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size)
    guard sizeStatus == noErr else {
        return ["count": 0, "error": "AudioObjectGetPropertyDataSize failed with status \(sizeStatus)"]
    }

    let count = Int(size) / MemoryLayout<AudioDeviceID>.size
    var deviceIDs = Array(repeating: AudioDeviceID(0), count: count)
    let dataStatus = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &deviceIDs)
    guard dataStatus == noErr else {
        return ["count": 0, "error": "AudioObjectGetPropertyData failed with status \(dataStatus)"]
    }

    let defaultInput = defaultAudioDevice(kAudioHardwarePropertyDefaultInputDevice)
    let defaultOutput = defaultAudioDevice(kAudioHardwarePropertyDefaultOutputDevice)
    let defaultSystemOutput = defaultAudioDevice(kAudioHardwarePropertyDefaultSystemOutputDevice)
    var devices: [[String: Any]] = []

    for deviceID in deviceIDs {
        if devices.count >= limit { break }
        let inputStreams = audioDeviceStreamCount(deviceID, kAudioDevicePropertyScopeInput)
        let outputStreams = audioDeviceStreamCount(deviceID, kAudioDevicePropertyScopeOutput)
        if direction == "input" && inputStreams == 0 { continue }
        if direction == "output" && outputStreams == 0 { continue }
        if direction == "duplex" && (inputStreams == 0 || outputStreams == 0) { continue }

        let name = audioObjectString(deviceID, kAudioObjectPropertyName) ?? ""
        let manufacturer = audioObjectString(deviceID, kAudioObjectPropertyManufacturer) ?? ""
        let uid = audioObjectString(deviceID, kAudioDevicePropertyDeviceUID) ?? ""
        let modelUID = audioObjectString(deviceID, kAudioDevicePropertyModelUID) ?? ""
        let transportType = audioObjectUInt32(deviceID, kAudioDevicePropertyTransportType)
        let sampleRate = audioObjectFloat64(deviceID, kAudioDevicePropertyNominalSampleRate)
        let haystack = "\(name) \(manufacturer) \(uid) \(modelUID) \(transportType.map { fourCC($0) } ?? "")".lowercased()
        if !query.isEmpty && !haystack.contains(query) { continue }

        devices.append([
            "id": deviceID,
            "name": name,
            "manufacturer": manufacturer,
            "uid": uid,
            "modelUID": modelUID,
            "inputStreams": inputStreams,
            "outputStreams": outputStreams,
            "hasInput": inputStreams > 0,
            "hasOutput": outputStreams > 0,
            "sampleRate": sampleRate as Any,
            "transportType": transportType.map { fourCC($0) } as Any,
            "transportTypeCode": transportType as Any,
            "isDefaultInput": defaultInput == deviceID,
            "isDefaultOutput": defaultOutput == deviceID,
            "isDefaultSystemOutput": defaultSystemOutput == deviceID,
            "isAlive": (audioObjectUInt32(deviceID, kAudioDevicePropertyDeviceIsAlive) ?? 0) != 0,
            "isRunningSomewhere": (audioObjectUInt32(deviceID, kAudioDevicePropertyDeviceIsRunningSomewhere) ?? 0) != 0
        ])
    }

    return [
        "count": devices.count,
        "truncated": devices.count >= limit,
        "direction": direction,
        "query": query,
        "defaults": [
            "input": defaultInput as Any,
            "output": defaultOutput as Any,
            "systemOutput": defaultSystemOutput as Any
        ],
        "devices": devices
    ]
}

func runProcess(_ executable: String, _ arguments: [String]) -> [String: Any] {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: executable)
    process.arguments = arguments

    let output = Pipe()
    let error = Pipe()
    process.standardOutput = output
    process.standardError = error

    do {
        try process.run()
        process.waitUntilExit()
        let stdout = String(data: output.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        let stderr = String(data: error.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        return [
            "ok": process.terminationStatus == 0,
            "status": Int(process.terminationStatus),
            "stdout": stdout,
            "stderr": stderr
        ]
    } catch {
        return [
            "ok": false,
            "status": -1,
            "stdout": "",
            "stderr": String(describing: error)
        ]
    }
}

func applicationInfo(bundleID: String) throws -> [String: Any] {
    guard let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID) else {
        throw BridgeError.message("Application not found: \(bundleID)")
    }

    let bundle = Bundle(url: appURL)
    let info = bundle?.infoDictionary ?? [:]
    let running = runningApp(bundleID: bundleID)
    let sdef = runProcess("/usr/bin/sdef", [appURL.path])
    let appleEventsStatus = AEDeterminePermissionToAutomateTarget(nil, typeWildCard, typeWildCard, false)

    return [
        "bundleID": bundleID,
        "path": appURL.path,
        "exists": FileManager.default.fileExists(atPath: appURL.path),
        "name": (info["CFBundleName"] as? String) ?? "GarageBand",
        "displayName": (info["CFBundleDisplayName"] as? String) ?? "GarageBand",
        "version": (info["CFBundleShortVersionString"] as? String) ?? "",
        "build": (info["CFBundleVersion"] as? String) ?? "",
        "minimumSystemVersion": (info["LSMinimumSystemVersion"] as? String) ?? "",
        "running": running != nil,
        "pid": running?.processIdentifier as Any,
        "active": running?.isActive ?? false,
        "appleEventsAuthorization": appleEventsStatus,
        "appleScriptDictionary": [
            "available": (sdef["ok"] as? Bool) ?? false,
            "status": sdef["status"] ?? -1,
            "bytes": (sdef["stdout"] as? String)?.utf8.count ?? 0,
            "stderr": sdef["stderr"] ?? ""
        ]
    ]
}

func scriptingDictionary(bundleID: String, input: [String: Any]) throws -> [String: Any] {
    guard let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID) else {
        throw BridgeError.message("Application not found: \(bundleID)")
    }

    let includeRaw = (input["includeRaw"] as? Bool) ?? false
    let sdef = runProcess("/usr/bin/sdef", [appURL.path])
    var result: [String: Any] = [
        "bundleID": bundleID,
        "path": appURL.path,
        "available": (sdef["ok"] as? Bool) ?? false,
        "status": sdef["status"] ?? -1,
        "bytes": (sdef["stdout"] as? String)?.utf8.count ?? 0,
        "stderr": sdef["stderr"] ?? ""
    ]
    if includeRaw {
        result["xml"] = sdef["stdout"] ?? ""
    }
    return result
}

func openFile(bundleID: String, filePath: String) throws -> [String: Any] {
    let appURL = try NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID)
        ?? { throw BridgeError.message("Application not found: \(bundleID)") }()
    let fileURL = URL(fileURLWithPath: pathWithTildeExpanded(filePath))
    guard FileManager.default.fileExists(atPath: fileURL.path) else {
        throw BridgeError.message("File does not exist: \(fileURL.path)")
    }

    let config = NSWorkspace.OpenConfiguration()
    config.activates = true
    var openedError: Error?
    let semaphore = DispatchSemaphore(value: 0)
    NSWorkspace.shared.open([fileURL], withApplicationAt: appURL, configuration: config) { _, error in
        openedError = error
        semaphore.signal()
    }
    semaphore.wait()
    if let error = openedError {
        throw error
    }
    return ["opened": fileURL.path, "application": bundleID]
}

func terminateApp(bundleID: String, input: [String: Any]) throws -> [String: Any] {
    guard let app = runningApp(bundleID: bundleID) else {
        return ["bundleID": bundleID, "running": false, "terminated": true]
    }

    let pid = app.processIdentifier
    let waitMs = max(0, (input["waitMs"] as? Double) ?? 5000)
    let forceAfterMs = max(0, (input["forceAfterMs"] as? Double) ?? waitMs)
    let allowForce = (input["allowForce"] as? Bool) ?? false
    let start = Date()
    let gracefulRequested = app.terminate()
    var forceRequested = false

    while !app.isTerminated && Date().timeIntervalSince(start) * 1000 < waitMs {
        if allowForce && !forceRequested && Date().timeIntervalSince(start) * 1000 >= forceAfterMs {
            forceRequested = app.forceTerminate()
        }
        Thread.sleep(forTimeInterval: 0.1)
    }

    return [
        "bundleID": bundleID,
        "pid": pid,
        "running": !app.isTerminated,
        "terminated": app.isTerminated,
        "gracefulRequested": gracefulRequested,
        "forceRequested": forceRequested
    ]
}

func cgWindows(bundleID: String) throws -> [[String: Any]] {
    let app = try observeApp(bundleID: bundleID)
    guard let infoList = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else {
        throw BridgeError.message("Unable to read CG window list")
    }
    return infoList.compactMap { info in
        guard let ownerPid = info[kCGWindowOwnerPID as String] as? pid_t, ownerPid == app.processIdentifier else {
            return nil
        }
        var window: [String: Any] = [:]
        if let number = info[kCGWindowNumber as String] as? Int { window["id"] = number }
        if let name = info[kCGWindowName as String] as? String { window["title"] = name }
        if let layer = info[kCGWindowLayer as String] as? Int { window["layer"] = layer }
        if let alpha = info[kCGWindowAlpha as String] as? NSNumber { window["alpha"] = alpha }
        if let bounds = info[kCGWindowBounds as String] as? [String: Any] { window["bounds"] = bounds }
        window["ownerPID"] = ownerPid
        return window
    }
}

func captureWindow(bundleID: String, input: [String: Any]) throws -> [String: Any] {
    let titleContains = ((input["titleContains"] as? String) ?? "").lowercased()
    let outPath = pathWithTildeExpanded((input["outPath"] as? String) ?? NSTemporaryDirectory() + "/garageband-window.png")
    let windows = try cgWindows(bundleID: bundleID)
    guard let selected = windows.first(where: { window in
        guard let id = window["id"] as? Int else { return false }
        if id <= 0 { return false }
        if titleContains.isEmpty { return true }
        let title = (window["title"] as? String ?? "").lowercased()
        return title.contains(titleContains)
    }), let windowID = selected["id"] as? Int else {
        throw BridgeError.message("No matching GarageBand window found")
    }

    let url = URL(fileURLWithPath: outPath)
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)

    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    process.arguments = ["-x", "-l", "\(windowID)", outPath]
    let outputPipe = Pipe()
    let errorPipe = Pipe()
    process.standardOutput = outputPipe
    process.standardError = errorPipe
    try process.run()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else {
        let outputText = String(data: outputPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        let errorText = String(data: errorPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        throw BridgeError.message("screencapture failed: \(errorText)\(outputText)")
    }

    guard FileManager.default.fileExists(atPath: outPath) else {
        throw BridgeError.message("Screenshot file was not created. Screen Recording permission may be required.")
    }
    let image = NSImage(contentsOfFile: outPath)
    let width = image?.representations.first?.pixelsWide ?? Int(image?.size.width ?? 0)
    let height = image?.representations.first?.pixelsHigh ?? Int(image?.size.height ?? 0)

    return [
        "path": outPath,
        "window": selected,
        "width": width,
        "height": height
    ]
}

func handle(_ args: [String]) throws {
    guard let command = args.first else {
        throw BridgeError.message("Missing command")
    }

    switch command {
    case "ax-is-trusted":
        printResult(["trusted": AXIsProcessTrusted()])
    case "launch":
        let bundleID = args.count > 1 ? args[1] : "com.apple.garageband10"
        let app = try launchOrActivate(bundleID: bundleID)
        printResult(["bundleID": bundleID, "pid": app.processIdentifier, "active": true])
    case "app-info":
        let bundleID = args.count > 1 ? args[1] : "com.apple.garageband10"
        printResult(try applicationInfo(bundleID: bundleID))
    case "scripting-dictionary":
        guard args.count >= 2 else { throw BridgeError.message("Usage: scripting-dictionary <bundleID> with stdin") }
        printResult(try scriptingDictionary(bundleID: args[1], input: try readStdinJSON()))
    case "audio-units":
        printResult(audioComponents(input: try readStdinJSON()))
    case "audio-devices":
        printResult(audioDevices(input: try readStdinJSON()))
    case "open-file":
        guard args.count >= 3 else { throw BridgeError.message("Usage: open-file <bundleID> <path>") }
        printResult(try openFile(bundleID: args[1], filePath: args[2]))
    case "terminate":
        guard args.count >= 2 else { throw BridgeError.message("Usage: terminate <bundleID> with stdin") }
        printResult(try terminateApp(bundleID: args[1], input: try readStdinJSON()))
    case "windows":
        guard args.count >= 2 else { throw BridgeError.message("Usage: windows <bundleID>") }
        let windows = try cgWindows(bundleID: args[1])
        printResult(["count": windows.count, "windows": windows])
    case "screenshot":
        guard args.count >= 2 else { throw BridgeError.message("Usage: screenshot <bundleID> with stdin") }
        printResult(try captureWindow(bundleID: args[1], input: try readStdinJSON()))
    case "ax-snapshot":
        guard args.count >= 2 else { throw BridgeError.message("Usage: ax-snapshot <bundleID> [maxDepth]") }
        let maxDepth = args.count > 2 ? (Int(args[2]) ?? 4) : 4
        printResult(snapshot(try appElement(bundleID: args[1]), depth: 0, maxDepth: maxDepth))
    case "ax-press":
        guard args.count >= 2 else { throw BridgeError.message("Usage: ax-press <bundleID> [titleContains] [role] [maxDepth]") }
        let titleContains = args.count > 2 ? args[2] : ""
        let role = args.count > 3 ? args[3] : ""
        let maxDepth = args.count > 4 ? (Int(args[4]) ?? 8) : 8
        let root = try appElement(bundleID: args[1])
        guard let element = findElement(root, titleContains: titleContains, role: role, depth: 0, maxDepth: maxDepth) else {
            throw BridgeError.message("AX element not found")
        }
        try pressElement(element)
        printResult(["pressed": ["titleContains": titleContains, "role": role]])
    case "ax-describe":
        guard args.count >= 2 else { throw BridgeError.message("Usage: ax-describe <bundleID> with stdin selector") }
        printResult(describeElement(try resolveElement(bundleID: args[1], input: try readStdinJSON())))
    case "ax-find":
        guard args.count >= 2 else { throw BridgeError.message("Usage: ax-find <bundleID> with stdin selector") }
        let matches = try findElementsForInput(bundleID: args[1], input: try readStdinJSON())
        printResult(["count": matches.count, "matches": matches])
    case "ax-wait":
        guard args.count >= 2 else { throw BridgeError.message("Usage: ax-wait <bundleID> with stdin selector") }
        printResult(try waitForElement(bundleID: args[1], input: try readStdinJSON()))
    case "ax-action":
        guard args.count >= 2 else { throw BridgeError.message("Usage: ax-action <bundleID> with stdin selector/action") }
        let input = try readStdinJSON()
        let action = (input["action"] as? String) ?? kAXPressAction
        try performAction(try resolveElement(bundleID: args[1], input: input), action: action)
        printResult(["performed": action])
    case "ax-set-value":
        guard args.count >= 2 else { throw BridgeError.message("Usage: ax-set-value <bundleID> with stdin selector/value") }
        let input = try readStdinJSON()
        guard let value = input["value"] else { throw BridgeError.message("value is required") }
        try setAXValue(try resolveElement(bundleID: args[1], input: input), value: value)
        printResult(["setValue": value])
    case "ax-focus":
        guard args.count >= 2 else { throw BridgeError.message("Usage: ax-focus <bundleID> with stdin selector") }
        try setAXFocused(try resolveElement(bundleID: args[1], input: try readStdinJSON()))
        printResult(["focused": true])
    case "click-menu":
        guard args.count >= 2 else { throw BridgeError.message("Usage: click-menu <bundleID> with stdin {path: [...]}") }
        let input = try readStdinJSON()
        guard let path = input["path"] as? [String] else { throw BridgeError.message("path must be an array of strings") }
        printResult(try clickMenu(bundleID: args[1], path: path))
    case "menu-snapshot":
        guard args.count >= 2 else { throw BridgeError.message("Usage: menu-snapshot <bundleID> with stdin {path: [...]}") }
        let input = try readStdinJSON()
        let path = (input["path"] as? [String]) ?? []
        let maxDepth = (input["maxDepth"] as? Int) ?? 3
        printResult(try menuSnapshot(bundleID: args[1], path: path, maxDepth: maxDepth))
    case "menu-command-index":
        guard args.count >= 2 else { throw BridgeError.message("Usage: menu-command-index <bundleID> with stdin {maxDepth: n}") }
        let input = try readStdinJSON()
        let maxDepth = (input["maxDepth"] as? Int) ?? 4
        printResult(try menuCommandIndex(bundleID: args[1], maxDepth: maxDepth))
    case "keystroke":
        guard args.count >= 2 else { throw BridgeError.message("Usage: keystroke <bundleID> with stdin") }
        let input = try readStdinJSON()
        guard let key = input["key"] as? String else { throw BridgeError.message("key is required") }
        let modifiers = (input["modifiers"] as? [String]) ?? []
        printResult(try sendKeystroke(bundleID: args[1], key: key, modifiers: modifiers))
    case "type-text":
        guard args.count >= 2 else { throw BridgeError.message("Usage: type-text <bundleID> with stdin") }
        let input = try readStdinJSON()
        guard let text = input["text"] as? String else { throw BridgeError.message("text is required") }
        printResult(try typeText(bundleID: args[1], text: text))
    case "paste-text":
        guard args.count >= 2 else { throw BridgeError.message("Usage: paste-text <bundleID> with stdin") }
        let input = try readStdinJSON()
        guard let text = input["text"] as? String else { throw BridgeError.message("text is required") }
        printResult(try pasteText(bundleID: args[1], text: text))
    case "mouse-click":
        let input = try readStdinJSON()
        printResult(mouseClick(
            x: (input["x"] as? Double) ?? 0,
            y: (input["y"] as? Double) ?? 0,
            buttonName: (input["button"] as? String) ?? "left",
            clicks: (input["clicks"] as? Int) ?? 1
        ))
    case "mouse-drag":
        let input = try readStdinJSON()
        printResult(mouseDrag(
            fromX: (input["fromX"] as? Double) ?? 0,
            fromY: (input["fromY"] as? Double) ?? 0,
            toX: (input["toX"] as? Double) ?? 0,
            toY: (input["toY"] as? Double) ?? 0,
            durationMs: (input["durationMs"] as? Double) ?? 300
        ))
    case "scroll":
        let input = try readStdinJSON()
        printResult(scrollWheel(deltaX: (input["deltaX"] as? Int) ?? 0, deltaY: (input["deltaY"] as? Int) ?? 0))
    case "background-safety":
        guard args.count >= 2 else { throw BridgeError.message("Usage: background-safety <bundleID>") }
        printResult(try backgroundSafetyAudit(bundleID: args[1]))
    case "midi-destinations":
        printResult(["destinations": midiDestinations()])
    case "midi-topology":
        printResult(midiTopology(input: try readStdinJSON()))
    case "midi-send":
        printResult(try sendMIDI(input: try readStdinJSON()))
    default:
        throw BridgeError.message("Unknown command: \(command)")
    }
}

do {
    try handle(Array(CommandLine.arguments.dropFirst()))
} catch {
    printError(error)
    exit(1)
}
