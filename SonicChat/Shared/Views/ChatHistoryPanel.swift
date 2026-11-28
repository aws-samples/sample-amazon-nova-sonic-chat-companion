import SwiftUI

/// Slide-in conversation history with bubbles and turn-taking indicators.
struct ChatHistoryPanel: View {
    @Bindable var chat: ChatStore
    var onClose: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text("Chat History").font(.headline)
                Spacer()
                Button(action: onClose) {
                    Image(systemName: "xmark")
                        .frame(width: 32, height: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close chat history")
                .keyboardShortcut(.cancelAction)
            }
            .padding(12)
            .background(Theme.background.opacity(0.9))
            .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }

            ScrollViewReader { reader in
                ScrollView {
                    LazyVStack(spacing: 16) {
                        ForEach(Array(chat.history.enumerated()), id: \.offset) { index, message in
                            MessageBubble(message: message).id(index)
                        }
                        if chat.waitingForUserTranscription {
                            ThinkingBubble(role: .user, text: "Listening")
                        }
                        if chat.waitingForAssistantResponse {
                            ThinkingBubble(role: .assistant, text: "Thinking")
                        }
                        Color.clear.frame(height: 1).id("end")
                    }
                    .padding(16)
                }
                .defaultScrollAnchor(.bottom)
                .onChange(of: chat.history) { reader.scrollTo("end", anchor: .bottom) }
                .onChange(of: chat.waitingForAssistantResponse) { reader.scrollTo("end", anchor: .bottom) }
            }
        }
        .foregroundStyle(Theme.foreground)
        .background(Theme.card)
        .overlay(alignment: .leading) { Theme.border.frame(width: 1) }
        .shadow(color: .black.opacity(0.35), radius: 18)
    }
}

private struct MessageBubble: View {
    var message: ChatMessage

    var body: some View {
        if message.role == .system {
            Text(message.message)
                .font(.subheadline).italic()
                .foregroundStyle(Theme.mutedForeground)
                .padding(.vertical, 8).padding(.horizontal, 16)
                .background(Capsule().fill(Theme.muted.opacity(0.5)))
                .frame(maxWidth: .infinity)
        } else {
            let isUser = message.role == .user
            HStack {
                if isUser { Spacer(minLength: 60) }
                VStack(alignment: .leading, spacing: 4) {
                    Text(message.role.rawValue)
                        .font(.caption2.weight(.semibold))
                        .opacity(0.7)
                    Text(message.message)
                        .textSelection(.enabled)
                }
                .padding(14)
                .foregroundStyle(isUser ? Theme.primaryForeground : Theme.foreground)
                .background(BubbleShape(isUser: isUser).fill(isUser ? Theme.primary : Theme.secondary))
                if !isUser { Spacer(minLength: 60) }
            }
        }
    }
}

private struct ThinkingBubble: View {
    var role: ChatRole
    var text: String
    @State private var pulse = false

    var body: some View {
        let isUser = role == .user
        HStack {
            if isUser { Spacer(minLength: 60) }
            HStack(spacing: 8) {
                Text(role.rawValue).font(.caption2.weight(.semibold)).opacity(0.7)
                Text(text).italic()
                HStack(spacing: 4) {
                    ForEach(0..<3, id: \.self) { index in
                        Circle()
                            .frame(width: 7, height: 7)
                            .opacity(pulse ? 1 : 0.3)
                            .animation(.easeInOut(duration: 0.9).repeatForever().delay(Double(index) * 0.3), value: pulse)
                    }
                }
            }
            .padding(14)
            .foregroundStyle(isUser ? Theme.primaryForeground : Theme.foreground)
            .background(BubbleShape(isUser: isUser).fill((isUser ? Theme.primary : Theme.secondary).opacity(0.7)))
            if !isUser { Spacer(minLength: 60) }
        }
        .onAppear { pulse = true }
        .accessibilityElement(children: .combine)
    }
}

/// Rounded bubble with a square corner pointing at the speaker.
private struct BubbleShape: Shape {
    var isUser: Bool

    func path(in rect: CGRect) -> Path {
        let radius: CGFloat = 10
        let radii = isUser
            ? RectangleCornerRadii(topLeading: radius, bottomLeading: radius, bottomTrailing: 0, topTrailing: radius)
            : RectangleCornerRadii(topLeading: radius, bottomLeading: 0, bottomTrailing: radius, topTrailing: radius)
        return UnevenRoundedRectangle(cornerRadii: radii, style: .continuous).path(in: rect)
    }
}
