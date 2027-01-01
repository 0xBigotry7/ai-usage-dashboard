import Foundation
import WebKit

/// One nonvisual page per opted-in app, sharing the Atlas origin. Membership
/// and the decision to send a score both stay inside WebKit.
@MainActor
final class CircleBackground: NSObject, WKNavigationDelegate {
    static let home = URL(string: "http://127.0.0.1:4317/league/atlas/circle-background.html")!

    static func enabled(in defaults: UserDefaults = .standard,
                        demo: Bool = ProcessInfo.processInfo.arguments.contains("--demo")) -> Bool {
        !demo && !defaults.bool(forKey: CollectorSwitch.stoppedKey) &&
            defaults.bool(forKey: PrivacyNetworkMode.leagueFeatureKey) &&
            PrivacyNetworkMode.stored(in: defaults) == .cloudSync &&
            // Not while somebody is only trying to sign in.
            !SignInConsent.isPending(in: defaults) &&
            defaults.bool(forKey: LeagueReader.liveCirclesKey)
    }

    // Only the network mode holds the updates back: they resume with Cloud Sync.
    static func waitsForCloud(in defaults: UserDefaults = .standard) -> Bool {
        PrivacyNetworkMode.stored(in: defaults) != .cloudSync &&
            defaults.bool(forKey: PrivacyNetworkMode.leagueFeatureKey) &&
            defaults.bool(forKey: LeagueReader.liveCirclesKey)
    }

    private var page: WKWebView?
    private var job: Task<Void, Never>?
    private(set) var shareWindows = Set<UUID>()

    func shareCard(_ id: UUID, open: Bool) {
        if open {
            shareWindows.insert(id)
            if page != nil { stop() }
        } else {
            shareWindows.remove(id)
        }
    }

    func stopIfChanged() {
        if page != nil && !Self.enabled() { stop() }
    }

    func stop() {
        job?.cancel()
        job = nil
        page?.navigationDelegate = nil
        page?.stopLoading()
        if page?.url == Self.home {
            page?.evaluateJavaScript("window.stopLiveCircles?.()", completionHandler: nil)
        }
        page = nil
    }

    // Only the existing one-minute app timer enters here, not manual refreshes
    // or the frequent polls during startup and wake.
    func tick(collectorReady: Bool) {
        guard collectorReady, Self.enabled(), shareWindows.isEmpty else { stop(); return }
        if let page {
            if !page.isLoading { check(page) }
            return
        }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        let view = WKWebView(frame: .zero, configuration: config)
        page = view
        view.navigationDelegate = self
        view.load(URLRequest(url: Self.home, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15))
    }

    private func current(_ view: WKWebView) -> Bool {
        !Task.isCancelled && shareWindows.isEmpty && view === page &&
            view.url == Self.home && Self.enabled()
    }

    private func check(_ view: WKWebView) {
        guard job == nil, current(view) else { return }
        job = Task {
            defer { if view === page { job = nil } }
            do {
                // Atlas checks membership, the foreground heartbeat and
                // cloud policy before reading the collector's overview cache.
                guard current(view) else { return }
                _ = try await view.callAsyncJavaScript(
                    "await window.updateLiveCircles()", arguments: [:], in: nil, contentWorld: .page)
            } catch {
                // Retry on the next ordinary tick. Never log a WebKit error
                // containing a URL, local submission, or membership details.
                if view === page { stop() }
            }
        }
    }

    static func allows(_ request: URLRequest, mainFrame: Bool) -> Bool {
        mainFrame && request.httpMethod == "GET" && request.url == home
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        webView === page && Self.allows(action.request, mainFrame: action.targetFrame?.isMainFrame == true)
            ? .allow : .cancel
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        guard webView === page, response.isForMainFrame, response.response.url == Self.home,
              response.response.mimeType == "text/html", (response.response as? HTTPURLResponse)?.statusCode == 200
        else { return .cancel }
        return .allow
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { check(webView) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if webView === page { stop() }
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if webView === page { stop() }
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if webView === page { stop() }
    }
}
