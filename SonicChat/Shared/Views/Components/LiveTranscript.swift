import SwiftUI

/// The conversation, filling the space above the controls. Follows new speech, fades out at
/// the top and bottom margins, and shows a welcome message while the conversation is empty.
struct LiveTranscript: View {
    var messages: [ChatMessage]
    var thinking: Bool
    var welcome: WelcomeState

    enum WelcomeState: Equatable { case ready, listening, connecting, signInRequired }

    private static let fade: CGFloat = 28

    var body: some View {
        if messages.isEmpty {
            WelcomeMessage(state: welcome)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .transition(.opacity)
        } else {
            transcript
        }
    }

    private var transcript: some View {
        ScrollViewReader { reader in
            ScrollView {
                LazyVStack(spacing: 22) {
                    ForEach(Array(messages.enumerated()), id: \.offset) { index, message in
                        Text(message.message)
                            .font(Theme.transcript(message.role == .user ? 17 : 19))
                            .lineSpacing(5)
                            .multilineTextAlignment(.center)
                            .foregroundStyle(message.role == .user ? Theme.mutedForeground : Theme.foreground)
                            .frame(maxWidth: 680)
                            .textSelection(.enabled)
                            .id(index)
                    }
                    if thinking {
                        Text("thinking...")
                            .font(Theme.transcript())
                            .italic()
                            .foregroundStyle(Theme.mutedForeground)
                            .transition(.opacity)
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(.horizontal, 24)
                .padding(.vertical, Self.fade + 8)
                .frame(maxWidth: .infinity)
            }
            .scrollIndicators(.hidden)
            .defaultScrollAnchor(.bottom)
            .mask(edgeFade)
            .onChange(of: messages) {
                withAnimation(.easeOut(duration: 0.25)) { reader.scrollTo("end", anchor: .bottom) }
            }
            .onChange(of: thinking) {
                withAnimation(.easeOut(duration: 0.25)) { reader.scrollTo("end", anchor: .bottom) }
            }
        }
        .accessibilityLabel("Conversation transcript")
    }

    /// Text dissolves into the margins instead of being cut off at the edges.
    private var edgeFade: some View {
        VStack(spacing: 0) {
            LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom).frame(height: Self.fade)
            Color.black
            LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom).frame(height: Self.fade)
        }
    }
}

private struct WelcomeMessage: View {
    var state: LiveTranscript.WelcomeState

    var body: some View {
        VStack(spacing: 14) {
            Text("Hi, I'm Sonic")
                .font(.system(size: 34, weight: .light))
                .foregroundStyle(Theme.foreground)
            Text(subtitle)
                .font(Theme.transcript(18))
                .foregroundStyle(Theme.mutedForeground)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 420)
                .contentTransition(.opacity)
        }
        .padding(.horizontal, 32)
        .animation(.easeInOut(duration: 0.3), value: state)
        .accessibilityElement(children: .combine)
    }

    private var subtitle: String {
        switch state {
        case .ready: return "Tap the orb and start talking. Ask me anything, from the weather to the latest news."
        case .listening: return "I'm listening. Go ahead and say something."
        case .connecting: return "Connecting to the server…"
        case .signInRequired: return "Sign in to start a conversation."
        }
    }
}
