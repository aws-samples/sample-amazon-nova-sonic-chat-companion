import SwiftUI

/// The full voice experience. Embed this in any SwiftUI app (macOS or iOS).
public struct SonicChatRootView: View {
    @State private var conversation: ConversationController
    @State private var chatVisible = false
    @State private var showSettings = false
    @State private var showSignIn = false

    public init(conversation: ConversationController? = nil) {
        _conversation = State(initialValue: conversation ?? ConversationController())
    }

    public var body: some View {
        GeometryReader { proxy in
            let panelWidth = min(448, proxy.size.width)
            let compact = proxy.size.width < 768

            ZStack(alignment: .trailing) {
                OrganicBackground()

                VStack(spacing: 0) {
                    TopBar(conversation: conversation)
                    LiveTranscript(
                        messages: conversation.chat.history,
                        thinking: conversation.chat.waitingForAssistantResponse,
                        welcome: welcomeState)
                        .frame(maxHeight: .infinity)
                        .animation(.easeInOut(duration: 0.3), value: conversation.chat.history.isEmpty)
                    if conversation.signInRequired {
                        SignInPrompt(host: conversation.serverURL?.host() ?? "the server") { showSignIn = true }
                            .padding(.bottom, 12)
                    }
                    ControlsBar(conversation: conversation) { showSettings = true }
                }
                .padding(16)
                .offset(x: chatVisible && compact ? -proxy.size.width * 0.9 : 0)

                if showsHistoryTab(compact: compact) {
                    HistoryTab(open: chatVisible) { chatVisible.toggle() }
                        .offset(x: chatVisible ? -panelWidth : 0)
                }

                if chatVisible {
                    ChatHistoryPanel(chat: conversation.chat) { chatVisible = false }
                        .frame(width: panelWidth)
                        .transition(.move(edge: .trailing))
                }
            }
            .animation(.easeInOut(duration: 0.3), value: chatVisible)
            .overlay(alignment: .topLeading) {
                if conversation.settings.debug { DebugOverlay(log: conversation.debugLog) }
            }
            .overlay(alignment: .bottomTrailing) {
                NoticeOverlay(notices: conversation.notices)
                    .padding(.bottom, 130)
            }
            .contentShape(Rectangle())
            .gesture(swipe)
        }
        .foregroundStyle(Theme.foreground)
        .background(Theme.background)
        .preferredColorScheme(.dark)
        .sheet(isPresented: $showSettings) {
            SettingsView(conversation: conversation)
        }
        .sheet(isPresented: $showSignIn) {
            if let server = conversation.serverURL {
                if let config = conversation.agentCore {
                    CognitoSignInView(config: config, server: server) { tokens in
                        conversation.completeSignIn(tokens: tokens)
                    }
                } else {
                    SignInView(server: server) { cookies in conversation.completeSignIn(cookies: cookies) }
                }
            }
        }
        .onChange(of: conversation.chat.history.isEmpty) { _, empty in
            if empty { chatVisible = false }
        }
        .task { conversation.connect() }
        .onDisappear {
            Task {
                await conversation.stopStreaming()
                conversation.disconnect()
            }
        }
    }

    private var welcomeState: LiveTranscript.WelcomeState {
        if conversation.signInRequired { return .signInRequired }
        if conversation.isStreaming { return .listening }
        return conversation.isConnected ? .ready : .connecting
    }

    /// Wide layouts and macOS get an edge tab; compact iOS layouts use the swipe gesture.
    private func showsHistoryTab(compact: Bool) -> Bool {
        #if os(macOS)
        let wantsTab = true
        #else
        let wantsTab = !compact
        #endif
        return wantsTab && !conversation.chat.history.isEmpty
    }

    /// Swipe left to reveal the history, right to hide it.
    private var swipe: some Gesture {
        DragGesture(minimumDistance: 30)
            .onEnded { value in
                let horizontal = value.translation.width
                guard abs(horizontal) > 50, abs(horizontal) > abs(value.translation.height) else { return }
                if horizontal < 0, !conversation.chat.history.isEmpty {
                    chatVisible = true
                } else if horizontal > 0 {
                    chatVisible = false
                }
            }
    }
}

/// Top of the main screen: starts a new conversation (clears the transcript and history).
private struct TopBar: View {
    @Bindable var conversation: ConversationController

    var body: some View {
        HStack {
            Spacer()
            if !conversation.chat.history.isEmpty {
                Button {
                    Task { await conversation.newConversation() }
                } label: {
                    Label("New conversation", systemImage: "square.and.pencil")
                        .font(.subheadline.weight(.medium))
                        .padding(.horizontal, 14)
                        .frame(height: 34)
                        .foregroundStyle(Theme.foreground)
                        .overlay(Capsule().stroke(Theme.border, lineWidth: 1))
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                // The server receives history when a conversation starts, so a running one keeps its context.
                .disabled(conversation.isStreaming)
                .opacity(conversation.isStreaming ? 0.4 : 1)
                .help(conversation.isStreaming ? "Stop the conversation to start a new one" : "Start a new conversation")
                .keyboardShortcut("n", modifiers: .command)
                .transition(.opacity)
            }
        }
        .frame(height: 40)
        .animation(.easeInOut(duration: 0.3), value: conversation.chat.history.isEmpty)
    }
}

/// Shown when the server is behind the deployed site's Cognito login.
private struct SignInPrompt: View {
    var host: String
    var action: () -> Void

    var body: some View {
        VStack(spacing: 10) {
            Text("\(host) requires you to sign in.")
                .font(.callout)
                .foregroundStyle(Theme.mutedForeground)
                .multilineTextAlignment(.center)
            Button(action: action) {
                Label("Sign in", systemImage: "person.crop.circle")
                    .font(.body.weight(.medium))
                    .padding(.horizontal, 18)
                    .frame(height: 40)
                    .background(Capsule().fill(Theme.primary))
                    .foregroundStyle(Theme.primaryForeground)
            }
            .buttonStyle(.plain)
        }
    }
}

/// Edge tab that opens and closes the history on wide layouts.
private struct HistoryTab: View {
    var open: Bool
    var action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: open ? "chevron.right" : "message")
                .font(.system(size: 17))
                .frame(width: 36, height: 48)
                .foregroundStyle(Theme.primary.opacity(hovering ? 0.6 : 0.35))
                .background(UnevenRoundedRectangle(topLeadingRadius: 8, bottomLeadingRadius: 8).fill(Theme.background))
                .overlay(UnevenRoundedRectangle(topLeadingRadius: 8, bottomLeadingRadius: 8)
                    .stroke(Theme.border, lineWidth: 2))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .keyboardShortcut("h", modifiers: [.command, .shift])
        .onHover { hovering = $0 }
        .accessibilityLabel(open ? "Hide chat history" : "Show chat history")
    }
}
