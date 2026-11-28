import SwiftUI

/// Connection status, the orb (start / stop), and settings.
struct ControlsBar: View {
    @Bindable var conversation: ConversationController
    var onSettings: () -> Void

    var body: some View {
        HStack(spacing: 16) {
            HStack {
                Image(systemName: conversation.isConnected ? "bolt.fill" : "bolt.slash")
                    .font(.system(size: 20, weight: .medium))
                    .foregroundStyle(conversation.isConnected ? Theme.foreground : Theme.mutedForeground)
                    .help(conversation.isConnected ? "Connected" : "Disconnected")
                    .accessibilityLabel(conversation.isConnected ? "Connected" : "Disconnected")
                Spacer()
            }
            .frame(maxWidth: .infinity)

            OrbButton(conversation: conversation)

            HStack {
                Spacer()
                Button(action: onSettings) {
                    Image(systemName: "gearshape")
                        .font(.system(size: 15, weight: .medium))
                        .frame(width: 40, height: 40)
                        .foregroundStyle(Theme.foreground)
                        .overlay(Circle().stroke(Theme.border, lineWidth: 1))
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .help("Configuration")
                .accessibilityLabel("Configuration")
                .keyboardShortcut(",", modifiers: .command)
            }
            .frame(maxWidth: .infinity)
        }
        .padding(.top, 8)
    }
}

private struct OrbButton: View {
    @Bindable var conversation: ConversationController
    @FocusState private var focused: Bool

    private var disabled: Bool {
        conversation.isToggling || (!conversation.isConnected && !conversation.isStreaming)
    }

    private var title: String {
        if conversation.isToggling { return "Updating conversation…" }
        return conversation.isStreaming ? "Stop conversation" : "Start conversation"
    }

    var body: some View {
        Button {
            Task { await conversation.toggleStreaming() }
        } label: {
            // The particle cloud renders 25% larger than the hit area, like the web control.
            VoiceOrbView(isPlaying: conversation.isStreaming) { [audio = conversation.audio] in
                audio.currentLevels()
            }
            .frame(width: 140, height: 140)
            .frame(width: 112, height: 112)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .focused($focused)
        .overlay(Circle().stroke(Theme.primary.opacity(focused ? 0.7 : 0), lineWidth: 2).padding(-2))
        .disabled(disabled)
        .help(title)
        .accessibilityLabel(title)
        .accessibilityAddTraits(conversation.isStreaming ? .isSelected : [])
        .keyboardShortcut(.return, modifiers: .command)
    }
}
