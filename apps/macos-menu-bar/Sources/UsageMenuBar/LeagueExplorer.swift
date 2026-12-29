import SwiftUI
import WebKit
import UniformTypeIdentifiers

struct LeagueExplorer: NSViewRepresentable {
    @Environment(\.colorScheme) private var colorScheme
    let report: LeagueReport
    let language: String
    var tab = "tracker"
    /// The period whose share card opens with the page: today, month or previous.
    var card: String?
    /// Whether logs were read, so that an empty page says it found none.
    var scanned = false
    let revision: UUID
    let loading: Bool
    /// Opens the choice of tools to read, from the button on an empty page.
    var openReading: () -> Void = {}

    init(
        report: LeagueReport,
        language: String,
        tab: String = "tracker",
        card: String? = nil,
        scanned: Bool = false,
        revision: UUID,
        loading: Bool,
        openReading: @escaping () -> Void = {}
    ) {
        self.report = report
        self.language = language
        self.tab = tab
        self.card = card
        self.scanned = scanned
        self.revision = revision
        self.loading = loading
        self.openReading = openReading
    }

    private var themeName: String { Coordinator.themeName(for: colorScheme) }

    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeNSView(context: Context) -> WKWebView {
        let initialTheme = Coordinator.themeName(for: colorScheme)
        context.coordinator.lastTheme = initialTheme
        let config = WKWebViewConfiguration()
        config.userContentController.add(context.coordinator, name: "atlas")
        // Seed native + theme attributes before first paint so WKWebView shows
        // the macOS WindowGlass material immediately with zero dark flash.
        let bootstrap = """
        document.documentElement.dataset.theme = "\(initialTheme)";
        document.documentElement.classList.add("native");
        """
        config.userContentController.addUserScript(
            WKUserScript(source: bootstrap, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        let view = WKWebView(frame: .zero, configuration: config)
        view.appearance = NSAppearance(named: colorScheme == .dark ? .darkAqua : .aqua)
        view.setValue(false, forKey: "drawsBackground")
        view.underPageBackgroundColor = .clear
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.load(URLRequest(url: Coordinator.homeURL(theme: initialTheme), cachePolicy: .reloadIgnoringLocalCacheData))
        return view
    }
    func updateNSView(_ view: WKWebView, context: Context) {
        let previous = context.coordinator.page
        context.coordinator.page = self
        if revision != previous.revision || (report.rows.isEmpty && loading != previous.loading) {
            context.coordinator.sendReport(to: view)
        }
        let desiredAppearance: NSAppearance.Name = colorScheme == .dark ? .darkAqua : .aqua
        if view.appearance?.name != desiredAppearance {
            view.appearance = NSAppearance(named: desiredAppearance)
        }
        let nextTheme = themeName
        if nextTheme != context.coordinator.lastTheme {
            context.coordinator.lastTheme = nextTheme
            view.callAsyncJavaScript(
                "if (window.atlasSetTheme) { window.atlasSetTheme(theme); } else { document.documentElement.dataset.theme = theme; }",
                arguments: ["theme": nextTheme],
                in: nil,
                in: .page,
                completionHandler: nil
            )
        }
    }
    static func dismantleNSView(_ view: WKWebView, coordinator: Coordinator) {
        view.stopLoading()
        view.navigationDelegate = nil
        view.uiDelegate = nil
        view.configuration.userContentController.removeAllUserScripts()
        view.configuration.userContentController.removeScriptMessageHandler(forName: "atlas")
    }

    @MainActor final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
        static let home = URL(string: "http://127.0.0.1:4317/league/atlas/index.html")!
        static let allowedThemes: Set<String> = ["light", "dark"]
        var page: LeagueExplorer
        private var ready = false
        var lastTheme: String = "dark"

        init(_ page: LeagueExplorer) { self.page = page }

        static func themeName(for colorScheme: ColorScheme) -> String {
            colorScheme == .dark ? "dark" : "light"
        }

        static func homeURL(theme: String) -> URL {
            let resolved = allowedThemes.contains(theme) ? theme : "dark"
            var components = URLComponents(url: home, resolvingAgainstBaseURL: false)!
            components.queryItems = [URLQueryItem(name: "theme", value: resolved)]
            return components.url!
        }

        static func isAllowedURL(_ url: URL?) -> Bool {
            guard let url, let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return false }
            guard components.scheme == "http",
                  components.host == "127.0.0.1",
                  components.port == 4317,
                  components.path == "/league/atlas/index.html",
                  components.fragment == nil,
                  components.user == nil,
                  components.password == nil else { return false }
            guard let items = components.queryItems else { return true }
            return items.count == 1 && items[0].name == "theme" && allowedThemes.contains(items[0].value ?? "")
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
            Self.isAllowedURL(navigationAction.request.url) ? .allow : .cancel
        }
        func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                     initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor ([URL]?) -> Void) {
            guard frame.isMainFrame else { completionHandler(nil); return }
            let panel = NSOpenPanel()
            panel.allowedContentTypes = [.json]
            panel.allowsMultipleSelection = false
            completionHandler(panel.runModal() == .OK ? panel.urls : nil)
        }
        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, let view = message.webView, Self.isAllowedURL(view.url),
                  let body = message.body as? String else { return }
            if let action = ["png:", "copy:", "share:"].first(where: body.hasPrefix) {
                guard body.utf8.count < 10_000_000, let data = Data(base64Encoded: String(body.dropFirst(action.count))),
                      data.starts(with: [137, 80, 78, 71, 13, 10, 26, 10]) else { return }
                if action == "copy:" {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setData(data, forType: .png)
                    return
                }
                if action == "share:" {
                    guard let image = NSImage(data: data), let window = view.window else { return }
                    let pointer = view.convert(window.mouseLocationOutsideOfEventStream, from: nil)
                    NSSharingServicePicker(items: [image]).show(relativeTo: NSRect(origin: pointer, size: .zero), of: view, preferredEdge: .minY)
                    return
                }
                let panel = NSSavePanel()
                panel.allowedContentTypes = [.png]
                panel.nameFieldStringValue = "AI-Usage-League.png"
                if panel.runModal() == .OK, let url = panel.url {
                    do { try data.write(to: url, options: .atomic) } catch { NSAlert(error: error).runModal() }
                }
                return
            }
            if body == "read" { return page.openReading() }
            guard body == "ready" else { return }
            ready = true
            sendReport(to: view)
        }

        // Keep the current web view, tab and period while local logs arrive.
        func sendReport(to view: WKWebView) {
            guard ready, Self.isAllowedURL(view.url) else { return }
            let report = page.report
            let rows: [[String: Any]] = report.rows.map { ["date": $0.date, "check": ($0.check as Any?) ?? NSNull(), "source": $0.source, "model": $0.model, "total": $0.total, "device": $0.device ?? "local", "observed": ($0.observed as Any?) ?? NSNull(), "reasoning": ($0.reasoning as Any?) ?? NSNull(), "cache": ($0.cache as Any?) ?? NSNull(), "write": ($0.write as Any?) ?? NSNull(), "output": ($0.output as Any?) ?? NSNull()] }
            let activeTheme = Self.allowedThemes.contains(lastTheme) ? lastTheme : "dark"
            var input: [String: Any] = ["native": true, "pictures": true, "opensReading": true, "scanned": page.scanned, "loading": page.loading, "initialTab": page.tab, "retainedDates": report.retainedDates ?? [], "completeSince": report.reach, "rows": rows, "partial": report.partial, "language": page.language, "theme": activeTheme]
            if let card = page.card { input["card"] = card }
            view.callAsyncJavaScript("window.atlasReceive(input)", arguments: ["input": input], in: nil, in: .page, completionHandler: nil)
        }
    }
}
