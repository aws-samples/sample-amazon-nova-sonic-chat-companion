import Foundation
import os

/// A small Socket.IO v4 client over `URLSessionWebSocketTask`, with heartbeat and auto-reconnect.
@MainActor
public final class SocketIOClient {
    public enum Status: Equatable, Sendable { case disconnected, connecting, connected }

    public private(set) var status: Status = .disconnected {
        didSet { if status != oldValue { onStatusChange?(status) } }
    }

    public var onStatusChange: ((Status) -> Void)?
    public var onEvent: ((_ name: String, _ arguments: [Any]) -> Void)?
    public var onConnectError: ((String) -> Void)?
    /// Called on every successful connect with how long it took.
    public var onConnected: ((ConnectionTiming) -> Void)?

    private let session: URLSession
    private var serverURL: URL?
    /// A full WebSocket URL used as-is, e.g. an AgentCore Runtime `/ws` endpoint.
    private var websocketURL: URL?
    private var headers: [String: String] = [:]
    private var task: URLSessionWebSocketTask?
    /// Bumped on every new connection so callbacks from stale sockets are ignored.
    private var generation = 0
    private var wantsConnection = false
    private var reconnectAttempt = 0
    private var reconnectTask: Task<Void, Never>?
    private var watchdog: Task<Void, Never>?
    private var heartbeatDeadline: TimeInterval = 45
    private var attemptStartedAt = ContinuousClock.now
    private var attemptKind = ConnectionTiming.Kind.new
    private var webSocketOpenMs: Int?
    private var handshakeMs: Int?
    private let log = Logger(subsystem: "SonicChat", category: "socket")

    public init(session: URLSession = .shared) {
        self.session = session
    }

    /// - Parameter headers: extra handshake headers, e.g. the load balancer session `Cookie`.
    public func connect(to server: URL, headers: [String: String] = [:]) {
        serverURL = server
        websocketURL = nil
        self.headers = headers
        wantsConnection = true
        reconnectAttempt = 0
        open()
    }

    /// Connects to a complete WebSocket URL (no `/socket.io/` path is added).
    public func connect(websocketURL url: URL, headers: [String: String] = [:]) {
        serverURL = nil
        websocketURL = url
        self.headers = headers
        wantsConnection = true
        reconnectAttempt = 0
        open()
    }

    /// Replaces the handshake headers used by the next (re)connect, e.g. a refreshed token.
    public func updateHeaders(_ headers: [String: String]) {
        self.headers = headers
    }

    public func disconnect() {
        wantsConnection = false
        reconnectTask?.cancel()
        close(code: .normalClosure)
        status = .disconnected
    }

    /// Fire-and-forget emit; messages are delivered in call order.
    public func emit(_ event: String, _ data: Any? = nil) {
        guard let task, status == .connected else {
            log.debug("Dropping \(event, privacy: .public): socket not connected")
            return
        }
        do {
            let text = try SocketIOProtocol.encodeEvent(event, data)
            task.send(.string(text)) { [log] error in
                if let error { log.error("Send \(event, privacy: .public) failed: \(error.localizedDescription)") }
            }
        } catch {
            log.error("Could not encode \(event, privacy: .public): \(error.localizedDescription)")
        }
    }

    /// Emits and waits until the frame has been handed to the network (used before reconnecting).
    public func emitAndFlush(_ event: String, _ data: Any? = nil) async {
        guard let task, status == .connected,
              let text = try? SocketIOProtocol.encodeEvent(event, data) else { return }
        try? await task.send(.string(text))
    }

    // MARK: - Connection lifecycle

    private func open() {
        reconnectTask?.cancel()
        close(code: .goingAway)
        guard let url = websocketURL ?? serverURL.flatMap(SocketIOProtocol.websocketURL(for:)) else {
            onConnectError?("Invalid server URL")
            status = .disconnected
            return
        }
        generation += 1
        let current = generation
        var request = URLRequest(url: url)
        request.httpShouldHandleCookies = false
        for (field, value) in headers { request.setValue(value, forHTTPHeaderField: field) }
        let task = session.webSocketTask(with: request)
        task.maximumMessageSize = 16 * 1024 * 1024
        attemptStartedAt = .now
        attemptKind = reconnectAttempt > 0 ? .reconnect : .new
        webSocketOpenMs = nil
        handshakeMs = nil
        task.delegate = WebSocketOpenObserver { [weak self] in
            Task { @MainActor in self?.markWebSocketOpen(generation: current) }
        }
        self.task = task
        status = .connecting
        task.resume()
        receive(on: task, generation: current)
        armWatchdog(generation: current)
    }

    private func close(code: URLSessionWebSocketTask.CloseCode) {
        watchdog?.cancel()
        task?.cancel(with: code, reason: nil)
        task = nil
        generation += 1
    }

    private func receive(on task: URLSessionWebSocketTask, generation: Int) {
        Task { [weak self] in
            while true {
                let message: URLSessionWebSocketTask.Message
                do {
                    message = try await task.receive()
                } catch {
                    self?.connectionLost(generation: generation, reason: error.localizedDescription)
                    return
                }
                guard let self, self.generation == generation else { return }
                if case .string(let text) = message { self.handle(text, generation: generation) }
            }
        }
    }

    private func handle(_ text: String, generation: Int) {
        guard let packet = SocketIOProtocol.decodeEngine(text) else { return }
        switch packet {
        case let .open(pingInterval, pingTimeout):
            if handshakeMs == nil { handshakeMs = elapsedMs() }
            heartbeatDeadline = pingInterval + pingTimeout
            armWatchdog(generation: generation)
            task?.send(.string(SocketIOProtocol.connectPacket)) { _ in }
        case .ping:
            armWatchdog(generation: generation)
            task?.send(.string(SocketIOProtocol.pongPacket)) { _ in }
        case .close:
            connectionLost(generation: generation, reason: "Server closed the connection")
        case .message(let payload):
            handleSocketPacket(payload, generation: generation)
        case .pong, .noop:
            break
        }
    }

    private func handleSocketPacket(_ payload: String, generation: Int) {
        guard let packet = SocketIOProtocol.decodePacket(payload) else { return }
        switch packet {
        case .connect:
            reconnectAttempt = 0
            status = .connected
            onConnected?(ConnectionTiming(connection: attemptKind, webSocketOpenMs: webSocketOpenMs,
                                          handshakeMs: handshakeMs, connectMs: elapsedMs()))
        case .disconnect:
            connectionLost(generation: generation, reason: "Server disconnected the socket")
        case .connectError(let message):
            connectionLost(generation: generation, reason: message)
        case let .event(name, arguments):
            onEvent?(name, arguments)
        }
    }

    private func elapsedMs() -> Int {
        ConnectionTiming.milliseconds(ContinuousClock.now - attemptStartedAt)
    }

    private func markWebSocketOpen(generation: Int) {
        guard self.generation == generation, webSocketOpenMs == nil else { return }
        webSocketOpenMs = elapsedMs()
    }

    /// Treats a missing heartbeat as a dead connection, like the Socket.IO JS client.
    private func armWatchdog(generation: Int) {
        watchdog?.cancel()
        let deadline = heartbeatDeadline
        watchdog = Task { [weak self] in
            try? await Task.sleep(for: .seconds(deadline))
            guard !Task.isCancelled else { return }
            self?.connectionLost(generation: generation, reason: "Heartbeat timeout")
        }
    }

    private func connectionLost(generation: Int, reason: String) {
        guard self.generation == generation else { return }
        log.info("Socket closed: \(reason, privacy: .public)")
        // Report the first failure of a streak; retries stay quiet until the next success.
        if status == .connecting && reconnectAttempt == 0 { onConnectError?(reason) }
        close(code: .abnormalClosure)
        status = .disconnected
        guard wantsConnection else { return }
        let delay = min(10, pow(2, Double(reconnectAttempt)))
        reconnectAttempt += 1
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, let self, self.wantsConnection else { return }
            self.open()
        }
    }
}
