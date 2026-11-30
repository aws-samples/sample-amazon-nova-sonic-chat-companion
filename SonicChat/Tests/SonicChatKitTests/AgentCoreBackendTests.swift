import Foundation
import Testing
@testable import SonicChatKit

@Suite struct AgentCoreBackendTests {
    let json = Data(#"""
    {"mode":"agentcore","region":"us-east-1",
     "runtimeArn":"arn:aws:bedrock-agentcore:us-east-1:111122223333:runtime/sonic_ac-abc123",
     "qualifier":"DEFAULT",
     "cognito":{"domain":"users.auth.us-east-1.amazoncognito.com","clientId":"client123"}}
    """#.utf8)

    @Test func decodesOnlyAgentCoreConfigs() throws {
        let config = try #require(AgentCoreConfig.decode(json))
        #expect(config.cognito.clientId == "client123")
        #expect(AgentCoreConfig.decode(Data(#"{"mode":"server"}"#.utf8)) == nil)
        #expect(AgentCoreConfig.decode(Data("<html>".utf8)) == nil)
    }

    @Test func buildsTheRuntimeWebSocketURL() throws {
        let config = try #require(AgentCoreConfig.decode(json))
        let url = try #require(config.websocketURL(sessionId: "s-1"))
        #expect(url.absoluteString ==
            "wss://bedrock-agentcore.us-east-1.amazonaws.com/runtimes/arn%3Aaws%3Abedrock-agentcore%3Aus-east-1%3A111122223333%3Aruntime%2Fsonic_ac-abc123/ws?X-Amzn-Bedrock-AgentCore-Runtime-Session-Id=s-1&qualifier=DEFAULT")
    }

    @Test func pkceChallengeIsBase64URLSHA256() {
        #expect(CognitoAuth.challenge(for: "verifier-0123456789-abcdefghijklmnopqrstuvwxyz")
            == "P2z9-HISyfGmQCy3zRro9mnHlNQpSqpAR_U0x5EiBdU")
    }

    @Test func authorizeURLUsesTheCodeFlowWithPKCE() throws {
        let config = try #require(AgentCoreConfig.decode(json))
        let redirect = CognitoAuth.redirectURI(for: URL(string: "https://chat.example.com/some/path")!)
        #expect(redirect == "https://chat.example.com/")
        let url = try #require(CognitoAuth.authorizeURL(config, redirectURI: redirect, state: "st", challenge: "ch"))
        let items = Dictionary(uniqueKeysWithValues: (URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? [])
            .map { ($0.name, $0.value ?? "") })
        #expect(url.host() == "users.auth.us-east-1.amazoncognito.com")
        #expect(items["response_type"] == "code")
        #expect(items["code_challenge_method"] == "S256")
        #expect(items["redirect_uri"] == "https://chat.example.com/")
        #expect(items["scope"] == "openid email profile")
    }

    @Test func formEncodingEscapesReservedCharacters() {
        #expect(CognitoAuth.formEncode(["b": "x+y&z=1", "a": "https://h/"]) == "a=https%3A%2F%2Fh%2F&b=x%2By%26z%3D1")
    }

    @Test func tokensRenewFiveMinutesEarly() {
        let now = Date()
        #expect(!OAuthTokens(accessToken: "a", expiresAt: now.addingTimeInterval(600)).needsRenewal(now: now))
        #expect(OAuthTokens(accessToken: "a", expiresAt: now.addingTimeInterval(240)).needsRenewal(now: now))
    }
}

@Suite struct ConnectionTimingTests {
    @Test func payloadMatchesTheClientMetricsEvent() throws {
        let timing = ConnectionTiming(connection: .reconnect, webSocketOpenMs: 812, handshakeMs: nil, connectMs: 1012)
        let payload = timing.payload(client: "ios")
        #expect(payload["client"] as? String == "ios")
        #expect(payload["connection"] as? String == "reconnect")
        #expect(payload["webSocketOpenMs"] as? Int == 812)
        #expect(payload["handshakeMs"] == nil)
        #expect(payload["connectMs"] as? Int == 1012)
        #expect(try SocketIOProtocol.encodeEvent("clientMetrics", payload).hasPrefix(#"42["clientMetrics",{"#))
    }

    @Test func convertsDurationsToWholeMilliseconds() {
        #expect(ConnectionTiming.milliseconds(.milliseconds(1234)) == 1234)
        #expect(ConnectionTiming.milliseconds(.microseconds(999_999)) == 999)
        #expect(ConnectionTiming.milliseconds(.seconds(2)) == 2000)
    }
}
