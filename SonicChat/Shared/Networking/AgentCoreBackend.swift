import CryptoKit
import Foundation
import Security

/// The AgentCore deployment's `/config.json` (see packages/web/src/lib/backendConfig.ts).
/// When a server publishes it, the app signs in with Cognito and connects straight to the
/// Amazon Bedrock AgentCore Runtime WebSocket endpoint instead of `<server>/socket.io/`.
public struct AgentCoreConfig: Decodable, Equatable, Sendable {
    public struct Cognito: Decodable, Equatable, Sendable {
        public var domain: String
        public var clientId: String
        public var scopes: [String]?
    }

    public var mode: String
    public var region: String
    public var runtimeArn: String
    public var qualifier: String?
    public var cognito: Cognito

    /// Fetches `<server>/config.json`; nil when the server isn't an AgentCore deployment.
    static func fetch(from server: URL) async -> AgentCoreConfig? {
        var request = URLRequest(url: server.appending(path: "config.json"), timeoutInterval: 10)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.httpShouldHandleCookies = false
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              let http = response as? HTTPURLResponse, http.statusCode == 200
        else { return nil }
        return decode(data)
    }

    static func decode(_ data: Data) -> AgentCoreConfig? {
        guard let config = try? JSONDecoder().decode(AgentCoreConfig.self, from: data),
              config.mode == "agentcore"
        else { return nil }
        return config
    }

    /// `wss://bedrock-agentcore.<region>.amazonaws.com/runtimes/<url-encoded ARN>/ws?…`
    /// One runtime session per conversation; reconnects with the same URL return to it.
    func websocketURL(sessionId: String) -> URL? {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        guard let arn = runtimeArn.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
        var components = URLComponents()
        components.scheme = "wss"
        components.host = "bedrock-agentcore.\(region).amazonaws.com"
        components.percentEncodedPath = "/runtimes/\(arn)/ws"
        components.queryItems = [
            URLQueryItem(name: "X-Amzn-Bedrock-AgentCore-Runtime-Session-Id", value: sessionId),
            URLQueryItem(name: "qualifier", value: qualifier ?? "DEFAULT"),
        ]
        return components.url
    }
}

/// Cognito tokens for one server host.
public struct OAuthTokens: Codable, Equatable, Sendable {
    public var accessToken: String
    public var idToken: String?
    public var refreshToken: String?
    public var expiresAt: Date

    /// Renew five minutes early so a connection never starts with a dying token.
    func needsRenewal(now: Date = Date()) -> Bool {
        expiresAt.timeIntervalSince(now) < 5 * 60
    }
}

/// OAuth 2.0 authorization code flow with PKCE for the pool's public app client.
enum CognitoAuth {
    struct PendingLogin: Sendable {
        var verifier: String
        var state: String
        var url: URL
    }

    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func challenge(for verifier: String) -> String {
        base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
    }

    static func randomString(bytes: Int = 32) -> String {
        var data = Data(count: bytes)
        _ = data.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, bytes, $0.baseAddress!) }
        return base64URL(data)
    }

    /// The web app's address is the registered redirect URI, so no extra callback is needed.
    static func redirectURI(for server: URL) -> String {
        var components = URLComponents()
        components.scheme = server.scheme ?? "https"
        components.host = server.host()
        components.port = server.port
        components.path = "/"
        return components.string ?? "https://\(server.host() ?? "")/"
    }

    static func beginLogin(_ config: AgentCoreConfig, server: URL) -> PendingLogin? {
        let verifier = randomString(bytes: 48)
        let state = randomString(bytes: 16)
        guard let url = authorizeURL(config, redirectURI: redirectURI(for: server), state: state,
                                     challenge: challenge(for: verifier))
        else { return nil }
        return PendingLogin(verifier: verifier, state: state, url: url)
    }

    static func authorizeURL(_ config: AgentCoreConfig, redirectURI: String, state: String, challenge: String) -> URL? {
        var components = URLComponents()
        components.scheme = "https"
        components.host = config.cognito.domain
        components.path = "/oauth2/authorize"
        components.queryItems = [
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "client_id", value: config.cognito.clientId),
            URLQueryItem(name: "redirect_uri", value: redirectURI),
            URLQueryItem(name: "scope", value: (config.cognito.scopes ?? ["openid", "email", "profile"]).joined(separator: " ")),
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "code_challenge", value: challenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
        ]
        return components.url
    }

    static func exchange(code: String, login: PendingLogin, config: AgentCoreConfig, server: URL) async throws -> OAuthTokens {
        try await tokenRequest(config, form: [
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": redirectURI(for: server),
            "code_verifier": login.verifier,
        ], previousRefreshToken: nil)
    }

    static func refresh(_ tokens: OAuthTokens, config: AgentCoreConfig) async throws -> OAuthTokens {
        guard let refreshToken = tokens.refreshToken else { throw URLError(.userAuthenticationRequired) }
        return try await tokenRequest(config, form: [
            "grant_type": "refresh_token",
            "refresh_token": refreshToken,
        ], previousRefreshToken: refreshToken)
    }

    /// `application/x-www-form-urlencoded` with everything but unreserved characters escaped.
    static func formEncode(_ fields: [String: String]) -> String {
        var unreserved = CharacterSet.alphanumerics
        unreserved.insert(charactersIn: "-._~")
        let escape = { (s: String) in s.addingPercentEncoding(withAllowedCharacters: unreserved) ?? "" }
        return fields.sorted { $0.key < $1.key }.map { "\(escape($0.key))=\(escape($0.value))" }.joined(separator: "&")
    }

    private struct TokenResponse: Decodable {
        var access_token: String
        var id_token: String?
        var refresh_token: String?
        var expires_in: Double
    }

    private static func tokenRequest(_ config: AgentCoreConfig, form: [String: String],
                                     previousRefreshToken: String?) async throws -> OAuthTokens {
        var request = URLRequest(url: URL(string: "https://\(config.cognito.domain)/oauth2/token")!)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        var fields = form
        fields["client_id"] = config.cognito.clientId
        request.httpBody = Data(formEncode(fields).utf8)
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.userAuthenticationRequired) }
        let token = try JSONDecoder().decode(TokenResponse.self, from: data)
        return OAuthTokens(
            accessToken: token.access_token,
            idToken: token.id_token,
            refreshToken: token.refresh_token ?? previousRefreshToken,
            expiresAt: Date().addingTimeInterval(token.expires_in)
        )
    }
}

/// Cognito tokens in the Keychain (they are bearer credentials), one item per server host.
enum TokenStore {
    private static let service = "SonicChat.cognitoTokens"

    static func load(for host: String) -> OAuthTokens? {
        var query = baseQuery(host)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data
        else { return nil }
        return try? JSONDecoder().decode(OAuthTokens.self, from: data)
    }

    static func save(_ tokens: OAuthTokens, for host: String) {
        clear(for: host)
        guard let data = try? JSONEncoder().encode(tokens) else { return }
        var query = baseQuery(host)
        query[kSecValueData as String] = data
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(query as CFDictionary, nil)
    }

    static func clear(for host: String) {
        SecItemDelete(baseQuery(host) as CFDictionary)
    }

    private static func baseQuery(_ host: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: host,
        ]
    }
}
