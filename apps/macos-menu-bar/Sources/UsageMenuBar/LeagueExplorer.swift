import SwiftUI
import WebKit
import UniformTypeIdentifiers

struct LeagueExplorerButton: View {
    let report: LeagueReport
    @State private var visible = false
    private var chinese: Bool { AppLanguage.current == .simplifiedChinese }

    var body: some View {
        Button { visible = true } label: {
            Label(chinese ? "探索联赛 · 趋势、模型与圈子" : "Explore League · Trends, models & circles",
                  systemImage: "circle.hexagongrid")
        }.buttonStyle(.borderedProminent)
        .sheet(isPresented:$visible) {
            VStack(spacing:0) {
                HStack {
                    Text("AI Usage League").font(.headline)
                    Spacer()
                    Button(chinese ? "完成" : "Done") { visible=false }.keyboardShortcut(.cancelAction)
                }.padding(12)
                LeagueExplorer(report:report,chinese:chinese)
            }.frame(minWidth:640,idealWidth:980,minHeight:510,idealHeight:720)
        }
    }
}

private struct LeagueExplorer: NSViewRepresentable {
    let report: LeagueReport
    let chinese: Bool

    func makeCoordinator() -> Coordinator { Coordinator(report:report,chinese:chinese) }
    func makeNSView(context:Context) -> WKWebView {
        let config=WKWebViewConfiguration()
        config.userContentController.add(context.coordinator,name:"atlas")
        let view=WKWebView(frame:.zero,configuration:config)
        view.navigationDelegate=context.coordinator
        view.load(URLRequest(url:Coordinator.home,cachePolicy:.reloadIgnoringLocalCacheData))
        return view
    }
    func updateNSView(_ view:WKWebView,context:Context) {}
    static func dismantleNSView(_ view:WKWebView,coordinator:Coordinator) {
        view.stopLoading()
        view.configuration.userContentController.removeScriptMessageHandler(forName:"atlas")
    }

    @MainActor final class Coordinator:NSObject,WKScriptMessageHandler,WKNavigationDelegate {
        static let home=URL(string:"http://127.0.0.1:4317/league/atlas/index.html")!
        let report:LeagueReport
        let chinese:Bool
        init(report:LeagueReport,chinese:Bool) { self.report=report; self.chinese=chinese }
        func webView(_ webView:WKWebView,decidePolicyFor navigationAction:WKNavigationAction) async -> WKNavigationActionPolicy {
            navigationAction.request.url == Self.home ? .allow : .cancel
        }
        func userContentController(_ userContentController:WKUserContentController,didReceive message:WKScriptMessage) {
            guard message.frameInfo.isMainFrame,let view=message.webView,view.url==Self.home,
                  let body=message.body as? String else { return }
            if body.hasPrefix("png:") {
                guard body.utf8.count<10_000_000,let data=Data(base64Encoded:String(body.dropFirst(4))),
                      data.starts(with:[137,80,78,71,13,10,26,10]) else { return }
                let panel=NSSavePanel()
                panel.allowedContentTypes=[.png]
                panel.nameFieldStringValue="League-Circle.png"
                if panel.runModal() == .OK,let url=panel.url {
                    do { try data.write(to:url,options:.atomic) } catch { NSAlert(error:error).runModal() }
                }
                return
            }
            guard body=="ready" else { return }
            let rows:[[String:Any]]=report.rows.map { ["date":$0.date,"source":$0.source,"model":$0.model,"total":$0.total] }
            let input:[String:Any]=["rows":rows,"partial":report.partial,"zh":chinese]
            view.callAsyncJavaScript("window.atlasReceive(input)",arguments:["input":input],in:nil,in:.page,completionHandler:nil)
        }
    }
}
