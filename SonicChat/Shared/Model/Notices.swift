import Foundation
import Observation

/// Transient error / warning toasts (port of the web `errorStore`).
@MainActor
@Observable
public final class NoticeCenter {
    public enum Severity: Sendable { case error, warning, info }

    public struct Notice: Identifiable, Equatable, Sendable {
        public let id = UUID()
        public let message: String
        public let severity: Severity
    }

    public private(set) var notices: [Notice] = []

    public init() {}

    public func post(_ message: String, severity: Severity = .error) {
        // Collapse repeats so a flapping connection does not stack identical toasts.
        guard !notices.contains(where: { $0.message == message }) else { return }
        let notice = Notice(message: message, severity: severity)
        notices.append(notice)
        if notices.count > 3 { notices.removeFirst() }
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(severity == .error ? 8 : 5))
            self?.dismiss(notice.id)
        }
    }

    public func dismiss(_ id: Notice.ID) {
        notices.removeAll { $0.id == id }
    }
}

/// Protocol event log shown when debug mode is on (port of the web `debugStore`).
@MainActor
@Observable
public final class DebugLog {
    public struct Event: Identifiable, Sendable {
        public let id = UUID()
        public let time = Date()
        public let role: String
        public let label: String
        public let detail: String?
    }

    public private(set) var events: [Event] = []

    public init() {}

    public func add(role: String, _ label: String, detail: String? = nil) {
        events.append(Event(role: role, label: label, detail: detail))
        if events.count > 40 { events.removeFirst(events.count - 40) }
    }

    public func clear() { events = [] }
}
