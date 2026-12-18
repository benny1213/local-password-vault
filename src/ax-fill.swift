import ApplicationServices
import Cocoa
import Foundation

struct AxFillInput: Decodable {
    let pid: Int32
    let windowTitleContains: String?
    let username: String?
    let password: String
}

struct AxFillOutput: Encodable {
    let filledUsername: Bool
    let filledPassword: Bool
}

func getAttr(_ el: AXUIElement, _ attr: String) -> AnyObject? {
    var value: AnyObject?
    let err = AXUIElementCopyAttributeValue(el, attr as CFString, &value)
    return err == .success ? value : nil
}

func getStringAttr(_ el: AXUIElement, _ attr: String) -> String {
    return (getAttr(el, attr) as? String) ?? ""
}

func getBoolAttr(_ el: AXUIElement, _ attr: String) -> Bool {
    return (getAttr(el, attr) as? Bool) ?? true
}

func getChildren(_ el: AXUIElement) -> [AXUIElement] {
    return (getAttr(el, kAXChildrenAttribute as String) as? [AXUIElement]) ?? []
}

func findWebAreas(root: AXUIElement, depth: Int = 0, visited: inout Int) -> [AXUIElement] {
    if depth > 20 || visited > 2500 { return [] }
    visited += 1
    let role = getStringAttr(root, kAXRoleAttribute as String)
    if role == "AXWebArea" {
        return [root]
    }
    var result: [AXUIElement] = []
    for child in getChildren(root) {
        result.append(contentsOf: findWebAreas(root: child, depth: depth + 1, visited: &visited))
    }
    return result
}

func collectInputs(root: AXUIElement, depth: Int = 0, visited: inout Int, textFields: inout [AXUIElement], secureFields: inout [AXUIElement]) {
    if depth > 25 || visited > 3000 { return }
    visited += 1
    let role = getStringAttr(root, kAXRoleAttribute as String)
    if role == (kAXTextFieldRole as String) || role == (kAXTextAreaRole as String) {
        let desc = getStringAttr(root, kAXDescriptionAttribute as String)
        if !desc.contains("Address and search bar") && getBoolAttr(root, kAXEnabledAttribute as String) {
            textFields.append(root)
        }
    } else if role == "AXSecureTextField" {
        if getBoolAttr(root, kAXEnabledAttribute as String) {
            secureFields.append(root)
        }
    }
    for child in getChildren(root) {
        collectInputs(root: child, depth: depth + 1, visited: &visited, textFields: &textFields, secureFields: &secureFields)
    }
}

func setAxValue(_ el: AXUIElement, _ value: String) -> Bool {
    AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    let err = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, value as CFString)
    return err == .success
}

let inputData = FileHandle.standardInput.readDataToEndOfFile()
guard let cfg = try? JSONDecoder().decode(AxFillInput.self, from: inputData) else {
    fputs("Invalid JSON input\n", stderr)
    exit(1)
}

guard AXIsProcessTrusted() else {
    fputs("AX_UNTRUSTED\n", stderr)
    exit(2)
}

let appEl = AXUIElementCreateApplication(cfg.pid)
let windows = (getAttr(appEl, kAXWindowsAttribute as String) as? [AXUIElement]) ?? []
if windows.isEmpty {
    fputs("NO_WINDOWS\n", stderr)
    exit(1)
}

var targetWindow = windows[0]
if let match = cfg.windowTitleContains, !match.isEmpty {
    if let found = windows.first(where: { getStringAttr($0, kAXTitleAttribute as String).localizedCaseInsensitiveContains(match) }) {
        targetWindow = found
    }
}

var visited = 0
let webAreas = findWebAreas(root: targetWindow, visited: &visited)
let searchRoots = webAreas.isEmpty ? [targetWindow] : webAreas

var textFields: [AXUIElement] = []
var secureFields: [AXUIElement] = []
visited = 0
for root in searchRoots {
    collectInputs(root: root, visited: &visited, textFields: &textFields, secureFields: &secureFields)
}

var filledUsername = false
var filledPassword = false

if let user = cfg.username, !user.isEmpty, let firstText = textFields.first {
    filledUsername = setAxValue(firstText, user)
}

if let firstSecure = secureFields.first {
    filledPassword = setAxValue(firstSecure, cfg.password)
} else if (cfg.username ?? "").isEmpty, let firstText = textFields.first {
    // Token-only forms sometimes render a plain AXTextField
    filledPassword = setAxValue(firstText, cfg.password)
}

let out = AxFillOutput(filledUsername: filledUsername, filledPassword: filledPassword)
if let json = try? JSONEncoder().encode(out), let str = String(data: json, encoding: .utf8) {
    print(str)
}
exit(filledPassword ? 0 : 1)
