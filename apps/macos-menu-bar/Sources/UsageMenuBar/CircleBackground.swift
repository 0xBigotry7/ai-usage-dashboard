import Foundation
import WebKit

/// One nonvisual page per opted-in app, sharing the Atlas origin. Membership
/// and the decision to send a score both stay inside WebKit.
@MainActor
final class CircleBackground: NSObject, WKNavigationDelegate {
    static let home = URL(string: "http://127.0.0.1:4317/league/atlas/circle-background.html")!

    struct Settings: Equatable {
        let saved: String
        let added: String?

        init?(_ defaults: UserDefaults = .standard, demo: Bool = ProcessInfo.processInfo.arguments.contains("--demo")) {
            guard !demo, !defaults.bool(forKey: CollectorSwitch.stoppedKey),
                  defaults.bool(forKey: PrivacyNetworkMode.leagueFeatureKey),
                  PrivacyNetworkMode.stored(in: defaults) == .cloudSync,
                  defaults.bool(forKey: LeagueReader.liveCirclesKey) else { return nil }
            saved = defaults.string(forKey: "league.selectedSources") ?? "*"
            added = defaults.string(forKey: "league.addedSources")
            guard !saved.isEmpty else { return nil }
        }
    }

    struct Totals: Equatable {
        let day: String
        let today: Int
        let month: Int

        init?(_ report: LeagueReport, selected: Set<String>, now: Date = Date()) {
            guard report.completeRead == .init(sources: selected, retain: false, all: false),
                  !report.partial, (report.imports ?? 0) == 0, !report.needsLocalRead(now: now),
                  report.lastScan?.ISO8601Format().prefix(10) == now.ISO8601Format().prefix(10) else { return nil }
            let day = String(now.ISO8601Format().prefix(10))
            let prefix = day.prefix(8)
            var today = 0, month = 0
            for row in report.rows {
                // Never silently submit a smaller score for a mixed report.
                guard row.device == nil || row.device == "local",
                      selected.contains(row.source), LeagueReader.labels[row.source] != nil,
                      row.date.utf8.count == 10, row.date <= day, row.total >= 0 else { return nil }
                guard row.date.hasPrefix(prefix) else { continue }
                guard row.date.suffix(2).allSatisfy({ $0.isASCII && $0.isNumber }),
                      row.date.suffix(2) != "00", row.total <= 10_000_000_000_000 - month else { return nil }
                month += row.total
                if row.date == day { today += row.total }
            }
            guard month > 0 else { return nil }
            self.day = day
            self.today = today
            self.month = month
        }
    }

    private var page: WKWebView?
    private var active: Settings?
    private var job: Task<Void, Never>?
    private(set) var foregroundReaders = Set<UUID>()

    // A returning Atlas can start discovery before its first WebKit heartbeat.
    // Give that read priority, including when another window is already open.
    func foreground(_ id: UUID, busy: Bool) {
        if busy {
            foregroundReaders.insert(id)
            if job != nil { stop() }
        } else {
            foregroundReaders.remove(id)
        }
    }

    func stopIfChanged() {
        if let active, Settings() != active { stop() }
    }

    func stop() {
        active = nil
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
        guard collectorReady, let settings = Settings() else { stop(); return }
        guard foregroundReaders.isEmpty else { return }
        if active != settings { stop() }
        if let page {
            if !page.isLoading { check(page) }
            return
        }
        active = settings
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        let view = WKWebView(frame: .zero, configuration: config)
        page = view
        view.navigationDelegate = self
        view.load(URLRequest(url: Self.home, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15))
    }

    private func current(_ view: WKWebView) -> Bool {
        !Task.isCancelled && foregroundReaders.isEmpty && view === page && view.url == Self.home &&
            active != nil && Settings() == active
    }

    private func check(_ view: WKWebView) {
        guard job == nil, let settings = active, current(view) else { return }
        job = Task {
            defer { if view === page { job = nil } }
            do {
                // The module checks consent and the foreground heartbeat before
                // *any* local discovery, and again before publishing a total.
                guard current(view), try await view.callAsyncJavaScript(
                    "return await window.hasLiveCircles()", arguments: [:], in: nil, contentWorld: .page
                ) as? Bool == true, current(view) else { return }
                let discovered = try await LeagueReader.discover()
                let selected = LeaguePage.LogChoices(saved: settings.saved, added: settings.added,
                                                     discovered: discovered).selected
                guard current(view), !selected.isEmpty else { return }
                let result = try await LeagueReader.read(selected, history: false, retain: false, firstRows: { _ in })
                guard current(view), let totals = Totals(result.report, selected: selected) else { return }
                _ = try await view.callAsyncJavaScript(
                    "await window.updateLiveCircles(day, todayTokens, monthTokens)",
                    arguments: ["day": totals.day, "todayTokens": totals.today, "monthTokens": totals.month],
                    in: nil, contentWorld: .page)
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
