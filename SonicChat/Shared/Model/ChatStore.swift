import Foundation
import Observation

public enum ChatRole: String, Codable, Sendable {
    case user = "USER"
    case assistant = "ASSISTANT"
    case system = "SYSTEM"
}

/// One conversation turn. Encodes to the shape the server's `history` event expects.
public struct ChatMessage: Codable, Hashable, Sendable {
    public var role: ChatRole
    public var message: String
    public var endOfResponse: Bool?

    public init(role: ChatRole, message: String, endOfResponse: Bool? = nil) {
        self.role = role
        self.message = message
        self.endOfResponse = endOfResponse
    }
}

/// Conversation history and turn-taking indicators (port of the web `chatStore`).
@MainActor
@Observable
public final class ChatStore {
    public private(set) var history: [ChatMessage] = [] { didSet { persist() } }
    public var waitingForUserTranscription = false
    public var waitingForAssistantResponse = false
    public var displayAssistantText = false

    @ObservationIgnored private let defaults: UserDefaults?
    @ObservationIgnored private let storageKey = "sonicchat.history"

    /// - Parameter defaults: where history is persisted; `nil` keeps it in memory only.
    public init(defaults: UserDefaults? = .standard) {
        self.defaults = defaults
        if let data = defaults?.data(forKey: storageKey),
           let saved = try? JSONDecoder().decode([ChatMessage].self, from: data) {
            history = saved
        }
    }

    /// Appends a chunk, merging consecutive chunks from the same speaker into one turn.
    public func addTextMessage(role: ChatRole, message: String) {
        if let last = history.last, last.role == role {
            history[history.count - 1] = ChatMessage(role: role, message: last.message + " " + message)
        } else {
            history.append(ChatMessage(role: role, message: message))
        }
    }

    public func endTurn() {
        for index in history.indices { history[index].endOfResponse = true }
    }

    public func clearHistory() {
        history = []
    }

    private func persist() {
        guard let defaults, let data = try? JSONEncoder().encode(history) else { return }
        defaults.set(data, forKey: storageKey)
    }
}
