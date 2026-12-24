import XCTest
@testable import UsageMenuBar

final class ProblemReportTests: XCTestCase {
    private func fields(_ url: URL) -> [String: String] {
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        return Dictionary(items.map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { first, _ in first })
    }

    func testTheReportFillsTheBugFormWithVersionsAndSourceStates() throws {
        let facts = ProblemReport.Facts(
            appVersion: "0.10.2", released: false,
            macOS: OperatingSystemVersion(majorVersion: 26, minorVersion: 2, patchVersion: 0),
            collector: "running",
            sources: [("claude", nil, "ready"), ("grok--local", nil, "error")]
        )
        let url = try XCTUnwrap(ProblemReport.url(repository: "o/r", facts: facts, node: "v22.13.0"))
        XCTAssertEqual(url.host, "github.com")
        XCTAssertEqual(url.path, "/o/r/issues/new")
        let form = fields(url)
        XCTAssertEqual(form["template"], "bug_report.yml")
        XCTAssertEqual(form["os"], "macOS 26.2.0")
        XCTAssertEqual(form["node-version"], "v22.13.0")
        let filled = try XCTUnwrap(form["collector-log"])
        XCTAssertTrue(filled.contains("App: 0.10.2 (built on this Mac)"))
        XCTAssertTrue(filled.contains("Collector: running"))
        XCTAssertTrue(filled.contains("claude: ready"))
        XCTAssertTrue(filled.contains("grok--local: error"))
    }

    // GitHub drops a value the form's menu doesn't have, without a word.
    func testTheInstallMethodIsOneTheFormOffers() throws {
        let form = try String(contentsOf: URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .appendingPathComponent("../../../../.github/ISSUE_TEMPLATE/bug_report.yml"), encoding: .utf8)
        for released in [true, false] {
            let facts = ProblemReport.Facts(
                appVersion: "0.10.2", released: released,
                macOS: OperatingSystemVersion(majorVersion: 15, minorVersion: 5, patchVersion: 0),
                collector: "running", sources: []
            )
            let url = try XCTUnwrap(ProblemReport.url(repository: "o/r", facts: facts, node: nil))
            let method = try XCTUnwrap(fields(url)["install-method"])
            XCTAssertTrue(form.contains("        - \(method)\n"), "not an option of the form: \(method)")
            XCTAssertEqual(method.contains("release"), released)
        }
    }

    // Nothing that names the Mac or its user: no host name, no home folder,
    // and no label someone gave an account.
    func testTheReportLeavesOutWhatIdentifiesTheMac() throws {
        let facts = ProblemReport.Facts(
            appVersion: "0.10.2", released: true,
            macOS: OperatingSystemVersion(majorVersion: 15, minorVersion: 5, patchVersion: 0),
            collector: "stopped by the user",
            sources: [("grok@someone@example.com", nil, "ready"), ("Work Account", nil, "ready"),
                      ("codex--work", 2, "ready"), ("deepseek--b", nil, "error"), ("grok--remote", nil, "ready")]
        )
        let url = try XCTUnwrap(ProblemReport.url(repository: "o/r", facts: facts, node: nil))
        let text = url.absoluteString.removingPercentEncoding ?? ""
        XCTAssertFalse(text.contains(ProcessInfo.processInfo.hostName))
        XCTAssertFalse(text.contains(NSHomeDirectory()))
        XCTAssertFalse(text.contains("example.com"))
        XCTAssertFalse(text.contains("Work"))
        // The key someone gave an extra account stays out; its number stands for it.
        XCTAssertFalse(text.contains("--work"))
        XCTAssertFalse(text.contains("--b"))
        XCTAssertTrue(text.contains("codex #2: ready"))
        XCTAssertTrue(text.contains("deepseek (another account): error"))
        XCTAssertTrue(text.contains("grok--remote: ready"))
        XCTAssertTrue(text.contains("(release build)"))
        XCTAssertEqual(fields(url)["node-version"], "not found")
    }

    func testTheGuideFollowsTheLanguage() {
        XCTAssertEqual(ProblemReport.guideURL(repository: "o/r", language: .simplifiedChinese)?.absoluteString,
                       "https://github.com/o/r/blob/main/README.zh-CN.md")
        XCTAssertEqual(ProblemReport.guideURL(repository: "o/r", language: .french)?.absoluteString,
                       "https://github.com/o/r#readme")
    }
}
