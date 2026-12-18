import AppKit
import Foundation

let pasteboard = NSPasteboard.general

if CommandLine.arguments.contains("--clear") {
    pasteboard.clearContents()
    exit(0)
}

let inputData = FileHandle.standardInput.readDataToEndOfFile()
guard let secret = String(data: inputData, encoding: .utf8) else {
    fputs("Failed to read UTF-8 secret from stdin\n", stderr)
    exit(1)
}

let transientType = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")
let concealedType = NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType")

pasteboard.clearContents()
pasteboard.declareTypes([.string, transientType, concealedType], owner: nil)
pasteboard.setString(secret, forType: .string)
pasteboard.setData(Data(), forType: transientType)
pasteboard.setData(Data(), forType: concealedType)
