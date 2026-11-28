import SonicChatKit
import SwiftUI

@main
struct SonicChatApp: App {
    #if os(macOS)
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    #endif

    var body: some Scene {
        WindowGroup("Sonic Chat") {
            SonicChatRootView()
                #if os(macOS)
                .frame(minWidth: 420, minHeight: 560)
                #endif
        }
        #if os(macOS)
        .defaultSize(width: 960, height: 720)
        .windowStyle(.hiddenTitleBar)
        #endif
    }
}

#if os(macOS)
import AppKit

/// Lets `swift run` launch a regular, focusable app even without an .app bundle.
final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        NSApp.activate()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}
#endif
