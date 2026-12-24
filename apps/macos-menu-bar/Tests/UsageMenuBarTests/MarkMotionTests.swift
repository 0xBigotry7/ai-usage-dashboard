import Foundation
import XCTest
@testable import UsageMenuBar

final class MarkMotionTests: XCTestCase {
    func testEachBrandWithAMotionGetsItsOwnAndTheRestStayStill() {
        XCTAssertEqual(MarkMotion(providerID: "claude"), .claudeLoader)
        XCTAssertEqual(MarkMotion(providerID: "claude-fable"), .claudeLoader)
        XCTAssertEqual(MarkMotion(providerID: "codex"), .codexSpin)
        XCTAssertEqual(MarkMotion(providerID: "opencode-go"), .openCodeDraw)
        XCTAssertEqual(MarkMotion(providerID: "grok"), .cubeTumble)
        XCTAssertEqual(MarkMotion(providerID: "antigravity"), .breathe)
        XCTAssertEqual(MarkMotion(providerID: "deepseek"), .swim)
        // An extra account moves as its source does.
        XCTAssertEqual(MarkMotion(providerID: "claude--k3f9"), .claudeLoader)
        XCTAssertEqual(MarkMotion(providerID: "grok--local"), .cubeTumble)
        XCTAssertNil(MarkMotion(providerID: "kimi--k3f9"))
        XCTAssertNil(MarkMotion(providerID: "kimi"))
        XCTAssertNil(MarkMotion(providerID: "openai-api"))
    }

    func testAProcessThatIsGoneTakesNoSound() {
        XCTAssertFalse(AudioActivity.isRunning(.input, pid: 999_999))
        XCTAssertFalse(AudioActivity.isRunning(.output, pid: 999_999))
    }

    func testTheBrandColoursAreTheOfficialOnesInBothModes() throws {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("public/brands/palette.json")
        let palette = try JSONDecoder().decode([String: [String]].self, from: Data(contentsOf: url))
        // Coloured marks keep one colour on dark and light alike.
        for id in ["codex", "claude", "claude-fable", "antigravity", "gemini", "kimi", "deepseek"] {
            XCTAssertEqual(palette[id]?[0], palette[id]?[1], id)
        }
        XCTAssertEqual(palette["claude"], ["#D97757", "#D97757"])
        // Codex keeps its cloud: the middle of the official app icon's blue.
        XCTAssertEqual(palette["codex"], ["#7095FE", "#7095FE"])
        // Black-and-white marks swap with the background.
        XCTAssertEqual(palette["grok"], ["#EDECEC", "#26251E"])
        XCTAssertEqual(palette["opencode-go"], ["#EEEEEE", "#1F1F1F"])
    }
}
