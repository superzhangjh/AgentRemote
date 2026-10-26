import Cocoa
import FlutterMacOS

@main
class AppDelegate: FlutterAppDelegate {
  override func applicationDidFinishLaunching(_ notification: Notification) {
    if let bundleID = Bundle.main.bundleIdentifier,
       let existing = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID)
         .filter({ $0.processIdentifier != ProcessInfo.processInfo.processIdentifier })
         .min(by: { $0.processIdentifier < $1.processIdentifier }) {
      existing.activate(options: [.activateAllWindows])
      NSApp.terminate(nil)
      return
    }
    super.applicationDidFinishLaunching(notification)
  }

  override func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    return false
  }

  /// Closing the window only hides it; clicking the Dock icon (or choosing the
  /// app again) brings the same window back instead of starting a new one.
  override func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if let window = sender.windows.compactMap({ $0 as? MainFlutterWindow }).first {
      window.deminiaturize(nil)
      window.makeKeyAndOrderFront(nil)
    }
    return true
  }

  override func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool {
    return true
  }
}
