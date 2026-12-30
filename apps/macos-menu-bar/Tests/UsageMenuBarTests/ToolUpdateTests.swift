import XCTest
@testable import UsageMenuBar

@MainActor
final class ToolUpdateTests: XCTestCase {
    private func model(_ sources: String) throws -> SourcesModel {
        let model = SourcesModel(demo: false)
        try model.take(Data(#"{"version":"1.2.3","sources":[\#(sources)]}"#.utf8))
        return model
    }

    private func card(_ id: String, kind: String = "cli") throws -> UsageProvider {
        try JSONDecoder().decode(UsageProvider.self, from: Data("""
        {"id":"\(id)","name":"Card","shortName":"CA","accent":"#D97757","state":"ready","sourceKind":"\(kind)","windows":[]}
        """.utf8))
    }

    func testAnUpdateIsMarkedOnEveryCardThatUsesTheTool() throws {
        let model = try model("""
        {"id":"claude","mode":"on","fields":[],"version":"2.1.299",
         "update":{"name":"Claude Code","installed":"2.1.299","latest":"2.1.358","command":"claude update","auto":false}},
        {"id":"opencode-local","mode":"auto","fields":[],"version":"2.5.1",
         "update":{"name":"OpenCode","installed":"2.5.1","latest":"2.7.0","command":"brew upgrade opencode-v2","auto":false}},
        {"id":"opencode-go","mode":"auto","fields":[],"version":null}
        """)
        XCTAssertEqual(model.update(for: try card("claude"))?.latest, "2.1.358")
        // Another account of Claude is read with the same program.
        XCTAssertEqual(model.update(for: try card("claude--k3f9"))?.command, "claude update")
        XCTAssertEqual(model.update(for: try card("opencode-go"))?.name, "OpenCode")
        XCTAssertEqual(model.update(for: try card("opencode-local")), model.update(for: try card("opencode-go")))
        // The program on another computer is not this one.
        for id in ["claude", "claude--remote", "claude--cloudabcd1234ef56", "claude--agent0123456789ab"] {
            XCTAssertNil(model.update(for: try card(id, kind: "remote_snapshot")), id)
        }
        XCTAssertNil(model.update(for: try card("codex")))
        // The Go plan's line in Sources has no program of its own to update.
        XCTAssertNil(model.statuses["opencode-go"]?.update)
    }

    func testAToolThatUpdatesItselfIsOnlyInSources() throws {
        let model = try model("""
        {"id":"grok","mode":"auto","fields":[],"version":"1.0.121",
         "update":{"name":"Grok Build","installed":"1.0.121","latest":"1.0.122","command":"grok update","auto":true}}
        """)
        XCTAssertNil(model.update(for: try card("grok")))
        XCTAssertEqual(model.statuses["grok"]?.update?.latest, "1.0.122")
    }

    // One field another version of the collector leaves out must not cost the
    // page every source.
    func testAnUpdateWithoutTheSelfUpdatingFieldIsStillRead() throws {
        let model = try model("""
        {"id":"grok","mode":"auto","fields":[],"version":"1.0.1",
         "update":{"name":"Grok Build","installed":"1.0.1","latest":"1.0.2","command":"grok update"}}
        """)
        XCTAssertEqual(model.update(for: try card("grok"))?.latest, "1.0.2")
    }

    func testTheDemoIsNotReplacedByTheRealCollector() async {
        let model = SourcesModel(demo: true)
        await model.lookForUpdates(after: 0)
        XCTAssertEqual(model.statuses["claude"]?.version, "2.1.0")
    }

    func testTheArrowShowsOnEveryAccentColour() {
        NSAppearance(named: .darkAqua)!.performAsCurrentDrawingAppearance {
            for accent in [NSColor.systemBlue, .systemPurple, .systemPink, .systemRed, .systemOrange, .systemGreen, .systemGray] {
                XCTAssertEqual(updateGlyph(on: accent), .white, "\(accent)")
            }
            XCTAssertNotEqual(updateGlyph(on: .systemYellow), .white)
        }
        XCTAssertNotEqual(updateGlyph(on: .systemYellow), .white)
    }

    // The mark goes with the next answer that has no update in it; an older
    // collector never sends one.
    func testTheMarkGoesOnceTheNewerVersionIsThere() throws {
        let model = try model("""
        {"id":"grok","mode":"auto","fields":[],"version":"1.0.1",
         "update":{"name":"Grok Build","installed":"1.0.1","latest":"1.0.2","command":"grok update","auto":false}}
        """)
        XCTAssertNotNil(model.update(for: try card("grok")))
        try model.take(Data(#"{"sources":[{"id":"grok","mode":"auto","fields":[],"version":"1.0.2"}]}"#.utf8))
        XCTAssertNil(model.update(for: try card("grok")))
    }
}
