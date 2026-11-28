import Foundation

/// Minimal Engine.IO v4 / Socket.IO v5 text codec — the subset the Sonic Chat server uses
/// (websocket transport, default namespace, JSON events, no binary attachments or acks).
enum SocketIOProtocol {
    enum EnginePacket: Equatable {
        case open(pingInterval: TimeInterval, pingTimeout: TimeInterval)
        case close
        case ping(String)
        case pong
        case message(String)
        case noop
    }

    enum Packet {
        case connect
        case disconnect
        case event(name: String, arguments: [Any])
        case connectError(message: String)
    }

    // MARK: Decoding

    static func decodeEngine(_ text: String) -> EnginePacket? {
        guard let type = text.first else { return nil }
        let payload = String(text.dropFirst())
        switch type {
        case "0":
            let json = (try? JSONSerialization.jsonObject(with: Data(payload.utf8))) as? [String: Any]
            let interval = (json?["pingInterval"] as? Double ?? 25_000) / 1000
            let timeout = (json?["pingTimeout"] as? Double ?? 20_000) / 1000
            return .open(pingInterval: interval, pingTimeout: timeout)
        case "1": return .close
        case "2": return .ping(payload)
        case "3": return .pong
        case "4": return .message(payload)
        case "6": return .noop
        default: return nil
        }
    }

    static func decodePacket(_ text: String) -> Packet? {
        guard let type = text.first else { return nil }
        var rest = Substring(text.dropFirst())
        // Optional namespace ("/chat,"); the server only uses "/".
        if rest.first == "/" {
            guard let comma = rest.firstIndex(of: ",") else { return nil }
            rest = rest[rest.index(after: comma)...]
        }
        // Optional ack id.
        rest = rest.drop(while: \.isNumber)
        let json = rest.isEmpty ? nil : try? JSONSerialization.jsonObject(with: Data(rest.utf8), options: [.fragmentsAllowed])

        switch type {
        case "0": return .connect
        case "1": return .disconnect
        case "2":
            guard let array = json as? [Any], let name = array.first as? String else { return nil }
            return .event(name: name, arguments: Array(array.dropFirst()))
        case "4":
            let message = (json as? [String: Any])?["message"] as? String ?? (json as? String) ?? "Connection refused"
            return .connectError(message: message)
        default: return nil
        }
    }

    // MARK: Encoding

    static let connectPacket = "40"
    static let pongPacket = "3"

    static func encodeEvent(_ name: String, _ data: Any?) throws -> String {
        var array: [Any] = [name]
        if let data { array.append(data) }
        let json = try JSONSerialization.data(withJSONObject: array, options: [.withoutEscapingSlashes])
        return "42" + String(decoding: json, as: UTF8.self)
    }

    /// `http(s)://host[:port][/base]` → `ws(s)://host[:port][/base]/socket.io/?EIO=4&transport=websocket`
    static func websocketURL(for server: URL) -> URL? {
        guard var components = URLComponents(url: server, resolvingAgainstBaseURL: false) else { return nil }
        switch components.scheme?.lowercased() {
        case "http", "ws": components.scheme = "ws"
        case "https", "wss": components.scheme = "wss"
        default: return nil
        }
        let base = components.path.hasSuffix("/") ? String(components.path.dropLast()) : components.path
        components.path = base + "/socket.io/"
        components.queryItems = [
            URLQueryItem(name: "EIO", value: "4"),
            URLQueryItem(name: "transport", value: "websocket"),
        ]
        return components.url
    }
}
