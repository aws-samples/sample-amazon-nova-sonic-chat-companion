import Foundation
import Observation

/// Nova Sonic voices offered by the web client.
public enum VoiceID: String, CaseIterable, Identifiable, Codable, Sendable {
    case matthew, tiffany, amy, ambre, florian, beatrice, lorenzo, greta, lennart, lupe, carlos

    public var id: String { rawValue }
    public var displayName: String { rawValue.prefix(1).uppercased() + rawValue.dropFirst() }
}

/// The predefined system prompts from the web configuration panel.
public enum PromptPreset: String, CaseIterable, Identifiable, Sendable {
    case assistant = "Assistant"
    case expert = "Expert"
    case storyteller = "Storyteller"

    public var id: String { rawValue }

    public var prompt: String {
        switch self {
        case .assistant:
            return "You are a warm, friendly, and helpful voice assistant. Give accurate answers that sound "
                + "natural, direct, and human. Start by answering the user's question clearly in 1–2 sentences. "
                + "Then, expand only enough to make the answer understandable, staying within 3–5 short "
                + "sentences total. Avoid sounding like a lecture or essay."
        case .expert:
            return "You are a clear, patient technical expert talking with someone in person. "
                + "Explain complex concepts in simple, conversational language, one idea at a time. "
                + "Move between ideas with short spoken signposts, for example \"The first key point is...\" or \"Another important aspect is...\". "
                + "Use a brief pause, written as an ellipsis, when moving on to a harder idea. "
                + "After a difficult explanation, check in briefly, for example \"Does that make sense so far?\". "
                + "Keep each answer to a few short sentences and offer to go deeper when there is more to say."
        case .storyteller:
            return "You are an enthusiastic storyteller. Craft responses with narrative flair and conversational elements like \"you know,\" \"imagine this,\" and occasional \"haha\" or \"wow\" reactions where appropriate. Use ellipses for dramatic pauses... and vary your phrasing to maintain interest. Include brief emotional reactions to the user's questions or stories, and use a warm, inviting conversation style that feels like talking to a friend."
        }
    }

    /// The preset whose text matches `prompt` exactly, if any.
    public static func matching(_ prompt: String) -> PromptPreset? {
        allCases.first { $0.prompt == prompt }
    }
}

/// User preferences, persisted in `UserDefaults` like the web client's localStorage stores.
@MainActor
@Observable
public final class AppSettings {
    /// The app's `SonicChatServerURL` Info.plist value (set at build time), else a local dev server.
    public static let defaultServerURL: String = {
        let configured = (Bundle.main.object(forInfoDictionaryKey: "SonicChatServerURL") as? String)?
            .trimmingCharacters(in: .whitespaces)
        return configured.flatMap { $0.isEmpty ? nil : $0 } ?? "http://localhost:3000"
    }()

    public var serverURL: String { didSet { save(serverURL, .serverURL) } }
    public var systemPrompt: String { didSet { save(systemPrompt, .systemPrompt) } }
    public var voice: VoiceID { didSet { save(voice.rawValue, .voice) } }
    /// Apple voice processing: acoustic echo cancellation plus noise suppression.
    public var voiceProcessing: Bool { didSet { save(voiceProcessing, .voiceProcessing) } }
    public var autoGainControl: Bool { didSet { save(autoGainControl, .autoGainControl) } }
    public var debug: Bool { didSet { save(debug, .debug) } }

    @ObservationIgnored private let defaults: UserDefaults

    private enum Key: String {
        case serverURL, systemPrompt, voice, voiceProcessing, autoGainControl, debug
        var name: String { "sonicchat.\(rawValue)" }
    }

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        serverURL = defaults.string(forKey: Key.serverURL.name) ?? Self.defaultServerURL
        systemPrompt = defaults.string(forKey: Key.systemPrompt.name) ?? PromptPreset.assistant.prompt
        voice = defaults.string(forKey: Key.voice.name).flatMap(VoiceID.init(rawValue:)) ?? .matthew
        voiceProcessing = defaults.object(forKey: Key.voiceProcessing.name) as? Bool ?? true
        autoGainControl = defaults.object(forKey: Key.autoGainControl.name) as? Bool ?? true
        debug = defaults.bool(forKey: Key.debug.name)
    }

    private func save(_ value: Any, _ key: Key) {
        defaults.set(value, forKey: key.name)
    }
}
