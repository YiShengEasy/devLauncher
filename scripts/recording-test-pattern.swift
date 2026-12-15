// Only used by the explicitly requested macOS recorder smoke test.
import Cocoa

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
guard CommandLine.arguments.count == 2, let id = UInt32(CommandLine.arguments[1]),
      let screen = NSScreen.screens.first(where: {
          ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id
      }) else {
    print("No matching AppKit screen")
    exit(1)
}
let frame = NSRect(x: screen.frame.midX - 160, y: screen.frame.midY - 120, width: 320, height: 240)
let window = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
window.ignoresMouseEvents = true
window.isOpaque = true
window.hasShadow = false
window.level = .screenSaver
window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
window.backgroundColor = .blue
window.orderFrontRegardless()
var alternate = false
Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { _ in
    alternate.toggle()
    window.backgroundColor = alternate ? .blue : .cyan
}
DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
    guard window.isVisible, window.occlusionState.contains(.visible),
          window.frame.contains(frame.insetBy(dx: 10, dy: 10)) else {
        print("visible=\(window.isVisible) occlusion=\(window.occlusionState.rawValue) frame=\(window.frame) expected=\(frame)")
        exit(2)
    }
    print("READY")
    fflush(stdout)
}
DispatchQueue.main.asyncAfter(deadline: .now() + 20) { exit(3) }
app.run()
