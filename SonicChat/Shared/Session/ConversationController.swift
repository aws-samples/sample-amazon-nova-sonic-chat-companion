import Foundation
import Observation
import os

/// Drives a voice conversation: socket events in, UI state out.
/// Mirrors the web `socketStore` handlers and the `Controls` start/stop flow.
@MainActor
@Observable
public final class ConversationController {
    public let settings: AppSettings
    public let chat: ChatStore
    public let notices: NoticeCenter
    public let debugLog: DebugLog
    @ObservationIgnored public let audio: AudioPipeline

    public private(set) var isConnected = false
    public private(set) var isStreaming = false
    public private(set) var isToggling = false
    /// The server sits behind the deployed site's Cognito login and needs a session.
    public private(set) var signInRequired = false
    public private(set) var isSignedIn = false

    @ObservationIgnored private let socket: SocketIOClient
    @ObservationIgnored private var sessionInitialized = false
    /// `contentId` → role, since `contentEnd` omits the role.
    @ObservationIgnored private var contentRoles: [String: String] = [:]
    @ObservationIgnored private let log = Logger(subsystem: "SonicChat", category: "conversation")

    public init(
        settings: AppSettings = AppSettings(),
        chat: ChatStore = ChatStore(),
        notices: NoticeCenter = NoticeCenter(),
        debugLog: DebugLog = DebugLog(),
        audio: AudioPipeline = AudioPipeline(),
        socket: SocketIOClient = SocketIOClient()
    ) {
        self.settings = settings
        self.chat = chat
        self.notices = notices
        self.debugLog = debugLog
        self.audio = audio
        self.socket = socket

        socket.onStatusChange = { [weak self] status in self?.socketStatusChanged(status) }
        socket.onConnectError = { [weak self] message in
            self?.connectionFailed(message)
        }
        socket.onEvent = { [weak self] name, arguments in
            self?.handle(event: name, payload: arguments.first)
        }
        audio.onFailure = { [weak self] message in
            guard let self, self.isStreaming else { return }
            self.notices.post(message)
            Task { await self.stopStreaming() }
        }
    }

    // MARK: - Connection

    /// The configured server, if its URL is valid.
    public var serverURL: URL? {
        guard let url = URL(string: settings.serverURL.trimmingCharacters(in: .whitespacesAndNewlines)),
              SocketIOProtocol.websocketURL(for: url) != nil, url.host() != nil
        else { return nil }
        return url
    }

    public func connect() {
        guard let url = serverURL, let host = url.host() else {
            notices.post("Invalid server URL: \(settings.serverURL)")
            return
        }
        let cookies = SessionCookieStore.load(for: host)
        isSignedIn = !cookies.isEmpty
        Task {
            // Deployed servers redirect to Cognito; ask for a login instead of retrying forever.
            if await ServerProbe.check(url, cookies: cookies) == .signInRequired {
                requireSignIn()
                return
            }
            signInRequired = false
            socket.connect(to: url, headers: HTTPCookie.requestHeaderFields(with: cookies))
        }
    }

    /// Stores the load balancer session from the login web view and reconnects with it.
    public func completeSignIn(cookies: [HTTPCookie]) {
        guard let host = serverURL?.host() else { return }
        SessionCookieStore.save(cookies, for: host)
        connect()
    }

    public func signOut() async {
        await stopStreaming()
        if let host = serverURL?.host() { SessionCookieStore.clear(for: host) }
        await SignInView.clearWebSession()
        isSignedIn = false
        socket.disconnect()
        connect()
    }

    private func requireSignIn() {
        socket.disconnect()
        if let host = serverURL?.host() { SessionCookieStore.clear(for: host) }
        isSignedIn = false
        signInRequired = true
    }

    private func connectionFailed(_ message: String) {
        guard let url = serverURL, let host = url.host() else { return }
        Task {
            // An expired session looks like a failed handshake; tell the two apart.
            if await ServerProbe.check(url, cookies: SessionCookieStore.load(for: host)) == .signInRequired {
                requireSignIn()
            } else {
                notices.post("Socket connection error: \(message)", severity: .warning)
            }
        }
    }

    public func disconnect() {
        socket.disconnect()
    }

    private func socketStatusChanged(_ status: SocketIOClient.Status) {
        let wasConnected = isConnected
        isConnected = status == .connected
        if wasConnected && !isConnected {
            // The server session is gone with the socket; stop the local side too.
            if isStreaming {
                notices.post("Connection lost. Reconnecting…", severity: .warning)
                Task { await stopStreaming(notifyServer: false) }
            }
            contentRoles.removeAll()
        }
    }

    // MARK: - Start / stop

    public func toggleStreaming() async {
        guard !isToggling else { return }
        isToggling = true
        defer { isToggling = false }
        if isStreaming {
            await stopStreaming()
        } else {
            await startStreaming()
        }
    }

    private func startStreaming() async {
        guard isConnected else { return }
        guard await AudioPipeline.requestPermission() else {
            notices.post(AudioPipeline.Failure.permissionDenied.localizedDescription)
            return
        }
        do {
            let options = AudioPipeline.Options(
                voiceProcessing: settings.voiceProcessing,
                autoGainControl: settings.autoGainControl)
            let warning = try audio.start(options: options) { [weak self] pcm in
                let encoded = pcm.base64EncodedString()
                // FIFO hop to the main actor keeps audio chunks in capture order.
                DispatchQueue.main.async {
                    MainActor.assumeIsolated { self?.sendAudio(encoded) }
                }
            }
            if let warning { notices.post(warning, severity: .warning) }
        } catch {
            notices.post("Error initializing the audio subsystem: \(error.localizedDescription)")
            audio.stop()
            return
        }
        initializeSession()
        isStreaming = true
        chat.waitingForUserTranscription = true
        chat.waitingForAssistantResponse = false
    }

    private func initializeSession() {
        guard !sessionInitialized else { return }
        socket.emit("sessionStart")
        socket.emit("promptStart", ["voiceId": settings.voice.rawValue])
        socket.emit("systemPrompt", settings.systemPrompt)
        socket.emit("history", historyPayload())
        socket.emit("audioStart")
        sessionInitialized = true
        log.info("Session initialized with voice \(self.settings.voice.rawValue, privacy: .public)")
    }

    private func sendAudio(_ base64: String) {
        guard isStreaming else { return }
        socket.emit("audioInput", base64)
    }

    /// Stops audio, closes the server session, then reconnects so the next start gets a fresh socket.
    public func stopStreaming(notifyServer: Bool = true) async {
        guard isStreaming else { return }
        audio.stop()
        isStreaming = false
        sessionInitialized = false
        chat.waitingForUserTranscription = false
        chat.waitingForAssistantResponse = false
        if notifyServer {
            await socket.emitAndFlush("stopAudio")
            socket.disconnect()
            connect()
        }
    }

    private func historyPayload() -> [[String: Any]] {
        chat.history.map { message in
            var entry: [String: Any] = ["role": message.role.rawValue, "message": message.message]
            if let end = message.endOfResponse { entry["endOfResponse"] = end }
            return entry
        }
    }

    // MARK: - Server events

    private func handle(event: String, payload: Any?) {
        let data = payload as? [String: Any] ?? [:]
        switch event {
        case "contentStart": contentStart(data)
        case "textOutput": textOutput(data)
        case "audioOutput": audioOutput(data)
        case "contentEnd": contentEnd(data)
        case "toolUse":
            debug(role: "TOOL", "Tool use", detail: data["toolName"] as? String)
        case "toolResult":
            debug(role: "TOOL", "Tool result")
        case "streamRenewed":
            debug(role: "SYSTEM", "Stream renewed", detail: data["reason"] as? String)
        case "streamComplete":
            if isStreaming {
                audio.stop()
                isStreaming = false
                sessionInitialized = false
            }
        case "error":
            let message = data["message"] as? String ?? (payload as? String) ?? "Unknown error"
            let details = data["details"] as? String
            notices.post("Server error: \(message)\(details.map { " (\($0))" } ?? "")")
        default:
            log.debug("Unhandled event \(event, privacy: .public)")
        }
    }

    private func contentStart(_ data: [String: Any]) {
        let role = data["role"] as? String ?? "UNKNOWN"
        let type = data["type"] as? String
        debug(role: role, "S \(type ?? "?")")
        if let contentId = data["contentId"] as? String { contentRoles[contentId] = role }

        if type == "TEXT" {
            // Assistant text arrives twice: speculative (as spoken) then final. Show the speculative pass.
            if let fields = data["additionalModelFields"] as? String,
               let json = try? JSONSerialization.jsonObject(with: Data(fields.utf8)) as? [String: Any] {
                chat.displayAssistantText = json["generationStage"] as? String == "SPECULATIVE"
            }
        } else if type == "AUDIO", isStreaming {
            chat.waitingForUserTranscription = true
        }
    }

    private func textOutput(_ data: [String: Any]) {
        guard let content = data["content"] as? String else { return }
        switch data["role"] as? String {
        case "USER":
            chat.waitingForUserTranscription = false
            chat.addTextMessage(role: .user, message: content)
            chat.waitingForAssistantResponse = true
        case "ASSISTANT":
            chat.waitingForAssistantResponse = false
            if chat.displayAssistantText {
                chat.addTextMessage(role: .assistant, message: content)
            }
        default:
            break
        }
    }

    private func audioOutput(_ data: [String: Any]) {
        guard let content = data["content"] as? String else { return }
        guard let pcm = Data(base64Encoded: content) else {
            notices.post("Error processing audio data: invalid base64")
            return
        }
        audio.play(pcm16: pcm)
    }

    private func contentEnd(_ data: [String: Any]) {
        let contentId = data["contentId"] as? String
        let role = contentId.flatMap { contentRoles.removeValue(forKey: $0) }
        let type = data["type"] as? String
        let stopReason = (data["stopReason"] as? String)?.uppercased()
        debug(role: role ?? "UNKNOWN", "E \(type ?? "?")", detail: stopReason)

        if type == "TEXT" {
            switch role {
            case "USER":
                chat.waitingForUserTranscription = false
                chat.waitingForAssistantResponse = true
            case "ASSISTANT":
                chat.waitingForAssistantResponse = false
            default:
                log.error("contentEnd for unknown role")
            }
            if stopReason == "END_TURN" {
                chat.endTurn()
            } else if stopReason == "INTERRUPTED" {
                audio.bargeIn()
            }
        } else if type == "AUDIO", isStreaming {
            chat.waitingForUserTranscription = true
        }
    }

    private func debug(role: String, _ label: String, detail: String? = nil) {
        guard settings.debug else { return }
        debugLog.add(role: role, label, detail: detail)
    }
}
