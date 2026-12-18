import Foundation
import LocalAuthentication

let reason = CommandLine.arguments.count > 1
    ? CommandLine.arguments[1]
    : "批准 Agent 读取本地密码箱中的密码"

let context = LAContext()
context.localizedFallbackTitle = "使用系统密码"
context.localizedCancelTitle = "拒绝"

var authError: NSError?
guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &authError) else {
    print("UNAVAILABLE")
    exit(2)
}

let semaphore = DispatchSemaphore(value: 0)
var approved = false

context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, _ in
    approved = success
    semaphore.signal()
}

semaphore.wait()
if approved {
    print("APPROVED")
    exit(0)
} else {
    print("DENIED")
    exit(1)
}
