import SwiftUI

/// Configuration sheet: edits a draft and applies it on Save, like the web dialog.
struct SettingsView: View {
    @Bindable var conversation: ConversationController
    @Environment(\.dismiss) private var dismiss

    @State private var serverURL = ""
    @State private var systemPrompt = ""
    @State private var voice = VoiceID.matthew
    @State private var voiceProcessing = true
    @State private var autoGainControl = true
    @State private var debug = false

    private var settings: AppSettings { conversation.settings }

    var body: some View {
        NavigationStack {
            Form {
                Section("Conversation") {
                    Picker("Preset", selection: presetBinding) {
                        ForEach(PromptPreset.allCases) { Text($0.rawValue).tag(Optional($0)) }
                        Text("Custom").tag(PromptPreset?.none)
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        Text("System Prompt").font(.subheadline)
                        TextEditor(text: $systemPrompt)
                            .font(.body)
                            .frame(minHeight: 120)
                            .scrollContentBackground(.hidden)
                            .padding(6)
                            .background(RoundedRectangle(cornerRadius: 8).fill(Theme.background.opacity(0.6)))
                    }
                    Picker("Voice", selection: $voice) {
                        ForEach(VoiceID.allCases) { Text($0.displayName).tag($0) }
                    }
                }

                Section {
                    Toggle("Echo & noise suppression", isOn: $voiceProcessing)
                    Toggle("Automatic gain control", isOn: $autoGainControl)
                        .disabled(!voiceProcessing)
                } header: {
                    Text("Audio")
                } footer: {
                    Text("Uses Apple voice processing. Changes apply to the next conversation.")
                }

                Section {
                    TextField("Server URL", text: $serverURL, prompt: Text(AppSettings.defaultServerURL))
                        .autocorrectionDisabled()
                        #if os(iOS)
                        .textInputAutocapitalization(.never)
                        .keyboardType(.URL)
                        #endif
                    if conversation.isSignedIn {
                        Button("Sign out", role: .destructive) {
                            Task { await conversation.signOut() }
                        }
                    }
                } header: {
                    Text("Server")
                } footer: {
                    Text("The Sonic Chat API server (Socket.IO). Deployed servers ask you to sign in with their Cognito login.")
                }

                Section("Developer") {
                    Toggle("Debug events", isOn: $debug)
                }

                Section {
                    Button("Clear chat history", role: .destructive) {
                        Task { await conversation.newConversation() }
                    }
                    .disabled(conversation.chat.history.isEmpty)
                }
            }
            .formStyle(.grouped)
            .navigationTitle("Configuration")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { save() }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 520, minHeight: 600)
        #endif
        .onAppear(perform: load)
    }

    private var presetBinding: Binding<PromptPreset?> {
        Binding(
            get: { PromptPreset.matching(systemPrompt) },
            set: { if let preset = $0 { systemPrompt = preset.prompt } }
        )
    }

    private func load() {
        serverURL = settings.serverURL
        systemPrompt = settings.systemPrompt
        voice = settings.voice
        voiceProcessing = settings.voiceProcessing
        autoGainControl = settings.autoGainControl
        debug = settings.debug
    }

    private func save() {
        let trimmedURL = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        let serverChanged = trimmedURL != settings.serverURL
        settings.serverURL = trimmedURL.isEmpty ? AppSettings.defaultServerURL : trimmedURL
        settings.systemPrompt = systemPrompt
        settings.voice = voice
        settings.voiceProcessing = voiceProcessing
        settings.autoGainControl = autoGainControl
        settings.debug = debug
        if !debug { conversation.debugLog.clear() }
        if serverChanged {
            Task {
                await conversation.stopStreaming()
                conversation.disconnect()
                conversation.connect()
            }
        }
        dismiss()
    }
}
