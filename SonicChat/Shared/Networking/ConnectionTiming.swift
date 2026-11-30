import Foundation

/// How long a Socket.IO connection took, measured from when the client started it.
/// Mirrors packages/web/src/lib/connectionTiming.ts and the server's `clientMetrics` event.
public struct ConnectionTiming: Equatable, Sendable {
    public enum Kind: String, Sendable { case new, reconnect }

    /// `.new`: a new connection (a new runtime session on AgentCore); `.reconnect`: after a drop.
    public var connection: Kind
    /// Until the WebSocket upgrade completed (HTTP 101).
    public var webSocketOpenMs: Int?
    /// Until Engine.IO's open packet arrived.
    public var handshakeMs: Int?
    /// Until the Socket.IO connection was usable.
    public var connectMs: Int

    /// The `clientMetrics` event payload.
    func payload(client: String) -> [String: Any] {
        var payload: [String: Any] = ["client": client, "connection": connection.rawValue, "connectMs": connectMs]
        if let webSocketOpenMs { payload["webSocketOpenMs"] = webSocketOpenMs }
        if let handshakeMs { payload["handshakeMs"] = handshakeMs }
        return payload
    }

    var summary: String {
        "\(connectMs) ms (ws \(webSocketOpenMs.map(String.init) ?? "?") · handshake \(handshakeMs.map(String.init) ?? "?"))"
    }

    static func milliseconds(_ duration: Duration) -> Int {
        let (seconds, attoseconds) = duration.components
        return Int(seconds) * 1000 + Int(attoseconds / 1_000_000_000_000_000)
    }
}

/// Reports when a WebSocket task's upgrade completes. Set as the task's own delegate.
final class WebSocketOpenObserver: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    private let onOpen: @Sendable () -> Void

    init(onOpen: @escaping @Sendable () -> Void) {
        self.onOpen = onOpen
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask,
                    didOpenWithProtocol protocol: String?) {
        onOpen()
    }
}
