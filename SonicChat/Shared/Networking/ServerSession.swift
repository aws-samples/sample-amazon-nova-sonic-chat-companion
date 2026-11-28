import Foundation
import Security

/// Load balancer session cookies obtained from the deployed site's Cognito login,
/// kept in the Keychain (they are bearer credentials) and scoped to one server host.
enum SessionCookieStore {
    private static let service = "SonicChat.serverSession"

    static func load(for host: String) -> [HTTPCookie] {
        var query = baseQuery(host)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data,
              let stored = try? JSONDecoder().decode([StoredCookie].self, from: data)
        else { return [] }
        return stored.compactMap(\.cookie)
    }

    static func save(_ cookies: [HTTPCookie], for host: String) {
        clear(for: host)
        guard let data = try? JSONEncoder().encode(cookies.map(StoredCookie.init)) else { return }
        var query = baseQuery(host)
        query[kSecValueData as String] = data
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(query as CFDictionary, nil)
    }

    static func clear(for host: String) {
        SecItemDelete(baseQuery(host) as CFDictionary)
    }

    /// The load balancer's auth cookies (`AWSELBAuthSessionCookie-0`, `-1`, …) for `host`.
    static func sessionCookies(in cookies: [HTTPCookie], host: String) -> [HTTPCookie] {
        cookies.filter { cookie in
            let domain = cookie.domain.hasPrefix(".") ? String(cookie.domain.dropFirst()) : cookie.domain
            return cookie.name.hasPrefix("AWSELBAuthSessionCookie") && (host == domain || host.hasSuffix("." + domain))
        }
    }

    private static func baseQuery(_ host: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: host,
        ]
    }

    private struct StoredCookie: Codable {
        var name, value, domain, path: String
        var expires: Date?

        init(_ cookie: HTTPCookie) {
            name = cookie.name
            value = cookie.value
            domain = cookie.domain
            path = cookie.path
            expires = cookie.expiresDate
        }

        var cookie: HTTPCookie? {
            if let expires, expires < Date() { return nil }
            var properties: [HTTPCookiePropertyKey: Any] = [
                .name: name, .value: value, .domain: domain, .path: path, .secure: "TRUE",
            ]
            if let expires { properties[.expires] = expires }
            return HTTPCookie(properties: properties)
        }
    }
}

/// Asks the server whether it needs the browser login before opening the socket.
enum ServerProbe {
    enum Result: Equatable { case reachable, signInRequired, unreachable }

    static func check(_ server: URL, cookies: [HTTPCookie]) async -> Result {
        var request = URLRequest(url: server.appending(path: "health"), timeoutInterval: 10)
        request.httpShouldHandleCookies = false
        for (field, value) in HTTPCookie.requestHeaderFields(with: cookies) {
            request.setValue(value, forHTTPHeaderField: field)
        }
        do {
            let (_, response) = try await URLSession.shared.data(for: request, delegate: NoRedirects())
            guard let status = (response as? HTTPURLResponse)?.statusCode else { return .unreachable }
            // The ALB answers unauthenticated requests with a redirect to the Cognito login.
            return (300..<400).contains(status) || status == 401 || status == 403 ? .signInRequired : .reachable
        } catch {
            return .unreachable
        }
    }

    private final class NoRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest) async -> URLRequest? { nil }
    }
}
