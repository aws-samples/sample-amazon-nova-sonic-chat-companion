import SwiftUI
import WebKit

/// Shows the deployed site's own Cognito login (via the load balancer) and hands back
/// the resulting session cookies once the load balancer has issued them.
struct SignInView: View {
    var server: URL
    var onSignedIn: ([HTTPCookie]) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var loading = true

    var body: some View {
        NavigationStack {
            LoginWebView(server: server, loading: $loading) { cookies in
                onSignedIn(cookies)
                dismiss()
            }
            .overlay { if loading { ProgressView() } }
            .navigationTitle("Sign in")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 480, minHeight: 640)
        #endif
    }

    /// Removes the web login state too, so the next sign-in asks for credentials again.
    @MainActor
    static func clearWebSession() async {
        let store = WKWebsiteDataStore.default()
        let records = await store.dataRecords(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes())
        await store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), for: records)
    }
}

#if os(macOS)
private typealias WebViewRepresentable = NSViewRepresentable
#else
private typealias WebViewRepresentable = UIViewRepresentable
#endif

private struct LoginWebView: WebViewRepresentable {
    var server: URL
    @Binding var loading: Bool
    var onSignedIn: ([HTTPCookie]) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    #if os(macOS)
    func makeNSView(context: Context) -> WKWebView { makeWebView(context.coordinator) }
    func updateNSView(_ view: WKWebView, context: Context) {}
    #else
    func makeUIView(context: Context) -> WKWebView { makeWebView(context.coordinator) }
    func updateUIView(_ view: WKWebView, context: Context) {}
    #endif

    private func makeWebView(_ coordinator: Coordinator) -> WKWebView {
        let webView = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
        webView.navigationDelegate = coordinator
        webView.load(URLRequest(url: server))
        return webView
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        private let parent: LoginWebView
        private var finished = false

        init(_ parent: LoginWebView) { self.parent = parent }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard !finished, let url = action.request.url, let host = parent.server.host() else { return .allow }
            // Back on the app's own host after the login callback: the session cookie is set.
            guard url.host() == host, !url.path().hasPrefix("/oauth2") else { return .allow }
            let cookies = await webView.configuration.websiteDataStore.httpCookieStore.allCookies()
            let session = SessionCookieStore.sessionCookies(in: cookies, host: host)
            guard !session.isEmpty else { return .allow }
            finished = true
            parent.onSignedIn(session)
            return .cancel
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { parent.loading = false }
        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) { parent.loading = true }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { parent.loading = false }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            parent.loading = false
        }
    }
}
