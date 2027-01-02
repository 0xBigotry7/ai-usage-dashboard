import XCTest
@testable import UsageMenuBar

final class DeviceMarksTests: XCTestCase {
    private let suite = "DeviceMarksTests"
    private var defaults: UserDefaults!

    override func setUp() {
        defaults = UserDefaults(suiteName: suite)
        defaults.removePersistentDomain(forName: suite)
    }

    override func tearDown() { defaults.removePersistentDomain(forName: suite) }

    private func card(_ id: String, _ name: String, alias: String? = nil) throws -> UsageProvider {
        let cloud = id.contains("--cloud") ? #","sourceKind":"remote_snapshot""# : ""
        let source = alias.map { #","sourceName":"\#(name)","accountAlias":"\#($0)""# } ?? ""
        let title = name + (alias.map { " · " + $0 } ?? "")
        let json = ##"{"id":"\##(id)","name":"\##(title)","shortName":"x","accent":"#fff","state":"ready","windows":[]\##(cloud)\##(source)}"##
        return try JSONDecoder().decode(UsageProvider.self, from: Data(json.utf8))
    }

    func testADevicesNameAndMarkReachAllItsAccountsAndNoOther() throws {
        let claude = try card("claude--cloud012345abcdef", "Claude Code", alias: "macOS Device")
        let codex = try card("codex--cloud012345abcdef", "OpenAI Codex", alias: "macOS Device")
        let other = try card("codex--cloudffffffffffff", "OpenAI Codex", alias: "Linux Device")
        let own = try card("claude", "Claude Code")
        XCTAssertEqual(claude.deviceID, codex.deviceID)
        XCTAssertNotEqual(claude.deviceID, other.deviceID)
        XCTAssertNil(own.deviceID)

        var names = CardNames(defaults: defaults)
        var marks = DeviceMarks(defaults: defaults)
        let device = try XCTUnwrap(claude.deviceID)
        names.set("Studio", for: CardNames.key(device: device))
        marks.set(.ubuntu, of: device)
        // Read back as the next launch does.
        names = CardNames(defaults: defaults)
        marks = DeviceMarks(defaults: defaults)
        XCTAssertEqual(names.presenting(claude).cardTitle, "Claude Code · Studio")
        XCTAssertEqual(names.presenting(codex).cardTitle, "OpenAI Codex · Studio")
        XCTAssertEqual(names.presenting(other).cardTitle, "OpenAI Codex · Linux Device")
        XCTAssertEqual(marks.presenting(codex).deviceMark, .ubuntu)
        XCTAssertEqual(marks.presenting(other).deviceMark, .cloud)
        XCTAssertNil(marks.presenting(own).deviceMark)

        // A name given to the one account goes before the device's.
        names.set("Main", for: claude.id)
        XCTAssertEqual(names.presenting(claude).cardTitle, "Main")
    }

    func testACardIsHiddenInOnePlaceOnly() {
        var hidden = HiddenCards(defaults: defaults)
        hidden.set(true, "a", in: .notch)
        hidden.set(true, "a", in: .notch)
        hidden = HiddenCards(defaults: defaults)
        XCTAssertTrue(hidden.contains("a", in: .notch))
        XCTAssertFalse(hidden.contains("a", in: .menuBar))
        XCTAssertFalse(hidden.contains("b", in: .notch))
        hidden.set(false, "a", in: .notch)
        XCTAssertFalse(HiddenCards(defaults: defaults).contains("a", in: .notch))
    }

    func testTheWidgetsListSurvivesSavingAndOldSettingsHaveNone() throws {
        var choices = try JSONDecoder().decode(DesktopChoices.self, from: Data(#"{"version":1}"#.utf8))
        XCTAssertEqual(choices.widgetHidden, [])
        choices.widgetHidden = ["a"]
        let kept = try JSONDecoder().decode(DesktopChoices.self, from: JSONEncoder().encode(choices))
        XCTAssertEqual(kept.widgetHidden, ["a"])
        let edited = Data(#"{"version":1,"widgetHidden":["a",7,null,"b"]}"#.utf8)
        XCTAssertEqual(try JSONDecoder().decode(DesktopChoices.self, from: edited).widgetHidden, ["a", "b"])
    }

    func testSidebarFoldersFollowTheCardsAndPutDevicesLast() throws {
        let plans = try [
            card("codex", "OpenAI Codex"), card("claude--cloud012345abcdef", "Claude Code", alias: "Mac"),
            card("claude", "Claude Code"), card("codex--b2", "OpenAI Codex", alias: "Work"),
            card("codex--cloud012345abcdef", "OpenAI Codex", alias: "Mac"),
        ]
        let groups = SidebarGroup.groups(plans)
        XCTAssertEqual(groups.map(\.id), ["codex", "claude", "device:012345abcdef"])
        XCTAssertEqual(groups.map { $0.plans.count }, [2, 1, 2])
        XCTAssertEqual(groups.map(\.folds), [true, false, true])
        XCTAssertEqual(SidebarGroup.groups([plans[2], plans[0], plans[3]]).map(\.id), ["claude", "codex"])
    }

    func testAFolderClosesAndOpens() {
        let closed = ClosedFolders.toggled("codex", in: "")
        XCTAssertEqual(KeptOrder.decode(closed), ["codex"])
        XCTAssertEqual(KeptOrder.decode(ClosedFolders.toggled("codex", in: closed)), [])
    }

    func testEveryMarkHasAPicture() throws {
        let brands = URL(fileURLWithPath: #filePath).appendingPathComponent("../../../../../public/brands").standardized
        for mark in DeviceMark.allCases where mark.symbol == nil {
            let name = try XCTUnwrap(BrandAssets.assetName(for: mark.asset), mark.asset)
            XCTAssertNotNil(NSImage(contentsOf: brands.appendingPathComponent(name + ".svg")), name)
        }
    }
}
