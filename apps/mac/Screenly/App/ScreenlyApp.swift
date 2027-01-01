import AppKit
import SwiftUI

@main
struct ScreenlyApp: App {
    @NSApplicationDelegateAdaptor(ScreenlyDelegate.self) private var delegate

    var body: some Scene {
        MenuBarExtra {
            MenuBarView(appModel: delegate.appModel)
        } label: {
            MenuBarLabel(recorder: delegate.appModel.recorder)
        }
        .menuBarExtraStyle(.window)

        Settings {
            SettingsView(appModel: delegate.appModel)
        }
    }
}

@MainActor
private final class ScreenlyDelegate: NSObject, NSApplicationDelegate {
    let appModel = AppModel()
    private var terminating = false

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if !terminating {
            terminating = true
            Task {
                await appModel.recorder.prepareForTermination()
                sender.reply(toApplicationShouldTerminate: true)
            }
        }
        return .terminateLater
    }
}

private struct MenuBarLabel: View {
    @ObservedObject var recorder: RecordingController

    var body: some View {
        Label("Screenly", systemImage: menuBarIcon)
    }

    private var menuBarIcon: String {
        switch recorder.state {
        case .recording, .paused:
            "record.circle.fill"
        case .uploading:
            "arrow.up.circle"
        case .uploaded:
            "checkmark.circle"
        case .failed:
            "exclamationmark.circle"
        default:
            "record.circle"
        }
    }
}
