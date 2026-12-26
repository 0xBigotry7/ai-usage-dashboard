import SwiftUI
import WebKit
import UniformTypeIdentifiers

struct LeagueExplorer: NSViewRepresentable {
    let report: LeagueReport
    let language: String
    var tab = "tracker"
    /// The period whose share card opens with the page: today, month or previous.
    var card: String?
    /// Whether logs were read, so that an empty page says it found none.
    var scanned = false
    /// Opens the choice of tools to read, from the button on an empty page.
    var openReading: () -> Void = {}

    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeNSView(context:Context) -> WKWebView {
        let config=WKWebViewConfiguration()
        config.userContentController.add(context.coordinator,name:"atlas")
        let view=WKWebView(frame:.zero,configuration:config)
        view.navigationDelegate=context.coordinator
        view.uiDelegate=context.coordinator
        view.load(URLRequest(url:Coordinator.home,cachePolicy:.reloadIgnoringLocalCacheData))
        return view
    }
    func updateNSView(_ view:WKWebView,context:Context) {
        context.coordinator.page = self
    }
    static func dismantleNSView(_ view:WKWebView,coordinator:Coordinator) {
        view.stopLoading()
        view.navigationDelegate = nil
        view.uiDelegate = nil
        view.configuration.userContentController.removeScriptMessageHandler(forName:"atlas")
    }

    @MainActor final class Coordinator:NSObject,WKScriptMessageHandler,WKNavigationDelegate,WKUIDelegate {
        static let home=URL(string:"http://127.0.0.1:4317/league/atlas/index.html")!
        var page:LeagueExplorer
        init(_ page:LeagueExplorer) { self.page=page }
        func webView(_ webView:WKWebView,decidePolicyFor navigationAction:WKNavigationAction) async -> WKNavigationActionPolicy {
            navigationAction.request.url == Self.home ? .allow : .cancel
        }
        func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                     initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor ([URL]?) -> Void) {
            guard frame.isMainFrame else { completionHandler(nil); return }
            let panel = NSOpenPanel()
            panel.allowedContentTypes = [.json]
            panel.allowsMultipleSelection = false
            completionHandler(panel.runModal() == .OK ? panel.urls : nil)
        }
        func userContentController(_ userContentController:WKUserContentController,didReceive message:WKScriptMessage) {
            guard message.frameInfo.isMainFrame,let view=message.webView,view.url==Self.home,
                  let body=message.body as? String else { return }
            if let action=["png:","copy:","share:"].first(where:body.hasPrefix) {
                guard body.utf8.count<10_000_000,let data=Data(base64Encoded:String(body.dropFirst(action.count))),
                      data.starts(with:[137,80,78,71,13,10,26,10]) else { return }
                if action=="copy:" {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setData(data,forType:.png)
                    return
                }
                if action=="share:" {
                    guard let image=NSImage(data:data),let window=view.window else { return }
                    let pointer=view.convert(window.mouseLocationOutsideOfEventStream,from:nil)
                    NSSharingServicePicker(items:[image]).show(relativeTo:NSRect(origin:pointer,size:.zero),of:view,preferredEdge:.minY)
                    return
                }
                let panel=NSSavePanel()
                panel.allowedContentTypes=[.png]
                panel.nameFieldStringValue="AI-Usage-League.png"
                if panel.runModal() == .OK,let url=panel.url {
                    do { try data.write(to:url,options:.atomic) } catch { NSAlert(error:error).runModal() }
                }
                return
            }
            if body=="read" { return page.openReading() }
            guard body=="ready" else { return }
            let report=page.report
            let rows:[[String:Any]]=report.rows.map { ["date":$0.date,"check":($0.check as Any?) ?? NSNull(),"source":$0.source,"model":$0.model,"total":$0.total,"device":$0.device ?? "local","observed":($0.observed as Any?) ?? NSNull(),"reasoning":($0.reasoning as Any?) ?? NSNull(),"cache":($0.cache as Any?) ?? NSNull(),"write":($0.write as Any?) ?? NSNull(),"output":($0.output as Any?) ?? NSNull()] }
            var input:[String:Any]=["native":true,"pictures":true,"opensReading":true,"scanned":page.scanned,"initialTab":page.tab,"retainedDates":report.retainedDates ?? [],"completeSince":report.reach,"rows":rows,"partial":report.partial,"language":page.language]
            if let card=page.card { input["card"]=card }
            view.callAsyncJavaScript("window.atlasReceive(input)",arguments:["input":input],in:nil,in:.page,completionHandler:nil)
        }
    }
}
