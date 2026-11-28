import Foundation
import Testing
@testable import SonicChatKit

@Suite struct SocketIOProtocolTests {
    @Test func websocketURLFromHTTP() {
        let url = SocketIOProtocol.websocketURL(for: URL(string: "http://localhost:3000")!)
        #expect(url?.absoluteString == "ws://localhost:3000/socket.io/?EIO=4&transport=websocket")
    }

    @Test func websocketURLKeepsBasePathAndUsesTLS() {
        let url = SocketIOProtocol.websocketURL(for: URL(string: "https://chat.example.com/api/")!)
        #expect(url?.absoluteString == "wss://chat.example.com/api/socket.io/?EIO=4&transport=websocket")
    }

    @Test func rejectsUnsupportedScheme() {
        #expect(SocketIOProtocol.websocketURL(for: URL(string: "ftp://example.com")!) == nil)
    }

    @Test func decodesOpenHandshake() {
        let packet = SocketIOProtocol.decodeEngine(#"0{"sid":"abc","upgrades":[],"pingInterval":25000,"pingTimeout":20000}"#)
        #expect(packet == .open(pingInterval: 25, pingTimeout: 20))
    }

    @Test func decodesPingAndMessage() {
        #expect(SocketIOProtocol.decodeEngine("2") == .ping(""))
        #expect(SocketIOProtocol.decodeEngine(#"42["x"]"#) == .message(#"2["x"]"#))
    }

    @Test func decodesEventWithObjectPayload() throws {
        let packet = try #require(SocketIOProtocol.decodePacket(#"2["textOutput",{"role":"USER","content":"hi"}]"#))
        guard case let .event(name, arguments) = packet else {
            Issue.record("expected event")
            return
        }
        #expect(name == "textOutput")
        let payload = try #require(arguments.first as? [String: Any])
        #expect(payload["content"] as? String == "hi")
    }

    @Test func decodesEventWithoutPayloadAndWithNamespace() throws {
        let packet = try #require(SocketIOProtocol.decodePacket(#"2/chat,["streamComplete"]"#))
        guard case let .event(name, arguments) = packet else {
            Issue.record("expected event")
            return
        }
        #expect(name == "streamComplete")
        #expect(arguments.isEmpty)
    }

    @Test func decodesConnectError() throws {
        let packet = try #require(SocketIOProtocol.decodePacket(#"4{"message":"Not authorized"}"#))
        guard case let .connectError(message) = packet else {
            Issue.record("expected connect error")
            return
        }
        #expect(message == "Not authorized")
    }

    @Test func encodesEvents() throws {
        #expect(try SocketIOProtocol.encodeEvent("sessionStart", nil) == #"42["sessionStart"]"#)
        #expect(try SocketIOProtocol.encodeEvent("systemPrompt", "a/b") == #"42["systemPrompt","a/b"]"#)
        #expect(try SocketIOProtocol.encodeEvent("promptStart", ["voiceId": "amy"]) == #"42["promptStart",{"voiceId":"amy"}]"#)
    }
}

@Suite struct VoiceLevelTests {
    @Test func silenceAndNoiseFloorAreZero() {
        #expect(VoiceLevel.level(rms: 0) == 0)
        #expect(VoiceLevel.level(rms: 0.01) == 0)
    }

    @Test func loudInputClampsToOne() {
        #expect(VoiceLevel.level(rms: 1) == 1)
    }

    @Test func rmsOfConstantSignal() {
        let samples: [Float] = [0.5, -0.5, 0.5, -0.5]
        let rms = samples.withUnsafeBufferPointer(VoiceLevel.rms)
        #expect(abs(rms - 0.5) < 1e-6)
    }

    @Test func attackIsFasterThanRelease() {
        let rising = VoiceLevel.smooth(current: 0, target: 1, delta: 0.05)
        let falling = 1 - VoiceLevel.smooth(current: 1, target: 0, delta: 0.05)
        #expect(rising > falling)
    }

    @Test func activityHysteresis() {
        #expect(VoiceActivity.idle.next(microphone: 0.1, assistant: 0) == .idle)
        #expect(VoiceActivity.idle.next(microphone: 0.2, assistant: 0) == .microphone)
        #expect(VoiceActivity.microphone.next(microphone: 0.1, assistant: 0) == .microphone)
        #expect(VoiceActivity.idle.next(microphone: 0, assistant: 0.2) == .assistant)
        #expect(VoiceActivity.assistant.next(microphone: 0.3, assistant: 0.2) == .microphone)
    }
}

@MainActor
@Suite struct ChatStoreTests {
    @Test func mergesConsecutiveChunksFromSameRole() {
        let store = ChatStore(defaults: nil)
        store.addTextMessage(role: .user, message: "Hello")
        store.addTextMessage(role: .user, message: "there")
        store.addTextMessage(role: .assistant, message: "Hi!")
        #expect(store.history == [
            ChatMessage(role: .user, message: "Hello there"),
            ChatMessage(role: .assistant, message: "Hi!"),
        ])
    }

    @Test func endTurnMarksHistoryAndClearResets() {
        let store = ChatStore(defaults: nil)
        store.addTextMessage(role: .user, message: "Hi")
        store.endTurn()
        #expect(store.history.first?.endOfResponse == true)
        store.clearHistory()
        #expect(store.history.isEmpty)
    }

    @Test func persistsHistory() throws {
        let suite = "SonicChatTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        ChatStore(defaults: defaults).addTextMessage(role: .user, message: "remember me")
        #expect(ChatStore(defaults: defaults).history == [ChatMessage(role: .user, message: "remember me")])
    }
}

@Suite struct OrbTests {
    @Test func particlesAreStableAndInsideUnitBall() {
        let first = OrbParticles.make(count: 200)
        #expect(first == OrbParticles.make(count: 200))
        for particle in first {
            let radius = (particle.x * particle.x + particle.y * particle.y + particle.z * particle.z).squareRoot()
            #expect(radius >= 0.249 && radius <= 1.0001)
            #expect(particle.w >= 0 && particle.w < 1)
        }
    }

    @Test func uniformsMatchShaderLayout() {
        #expect(MemoryLayout<OrbUniforms>.stride == 48)
        #expect(MemoryLayout<OrbUniforms>.offset(of: \.color) == 32)
    }

    @Test func presetsRoundTrip() {
        for preset in PromptPreset.allCases {
            #expect(PromptPreset.matching(preset.prompt) == preset)
        }
        #expect(PromptPreset.matching("custom") == nil)
    }
}

/// Runs against a live Socket.IO server when `SONICCHAT_TEST_SERVER` is set (e.g. http://127.0.0.1:PORT)
/// that echoes every event back as `echo` with `{name, data}`.
@MainActor
@Suite struct SocketIOClientIntegrationTests {
    nonisolated static let server = ProcessInfo.processInfo.environment["SONICCHAT_TEST_SERVER"].flatMap(URL.init(string:))

    @Test(.enabled(if: server != nil), .timeLimit(.minutes(1)))
    func connectsEmitsAndSurvivesHeartbeats() async throws {
        let client = SocketIOClient()
        var echoes: [(String, Any?)] = []
        client.onEvent = { name, arguments in
            guard name == "echo", let payload = arguments.first as? [String: Any] else { return }
            echoes.append((payload["name"] as? String ?? "", payload["data"]))
        }
        client.connect(to: try #require(Self.server))
        try await waitUntil { client.status == .connected }

        client.emit("sessionStart")
        client.emit("promptStart", ["voiceId": "amy"])
        client.emit("audioInput", "AAAA")
        try await waitUntil { echoes.count == 3 }
        #expect(echoes.map(\.0) == ["sessionStart", "promptStart", "audioInput"])
        #expect((echoes[1].1 as? [String: Any])?["voiceId"] as? String == "amy")
        #expect(echoes[2].1 as? String == "AAAA")

        // The test server pings every second with a 1 s timeout; staying connected proves pongs work.
        try await Task.sleep(for: .seconds(3.5))
        #expect(client.status == .connected)

        await client.emitAndFlush("stopAudio")
        try await waitUntil { echoes.count == 4 }
        client.disconnect()
        #expect(client.status == .disconnected)
    }

    private func waitUntil(_ condition: () -> Bool) async throws {
        for _ in 0..<100 where !condition() { try await Task.sleep(for: .milliseconds(50)) }
        #expect(condition())
    }
}

@Suite struct SessionCookieTests {
    private func cookie(_ name: String, domain: String) -> HTTPCookie {
        HTTPCookie(properties: [.name: name, .value: "v", .domain: domain, .path: "/"])!
    }

    @Test func keepsOnlyLoadBalancerCookiesForTheHost() {
        let cookies = [
            cookie("AWSELBAuthSessionCookie-0", domain: "sonic.example.com"),
            cookie("AWSELBAuthSessionCookie-1", domain: ".example.com"),
            cookie("cognito", domain: "sonic.example.com"),
            cookie("AWSELBAuthSessionCookie-0", domain: "other.example.org"),
        ]
        let kept = SessionCookieStore.sessionCookies(in: cookies, host: "sonic.example.com")
        #expect(kept.map(\.name) == ["AWSELBAuthSessionCookie-0", "AWSELBAuthSessionCookie-1"])
    }
}
