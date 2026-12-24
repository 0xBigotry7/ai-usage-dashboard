import XCTest
@testable import UsageMenuBar

@MainActor
final class SourcesModelTests: XCTestCase {
    func testTheDemoShowsTheVersionOfTheAppItRunsIn() async {
        let model = SourcesModel()
        await model.check(demo: true)
        XCTAssertFalse(model.statuses.isEmpty)
        XCTAssertEqual(
            model.collectorVersion,
            Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        )
    }

    // An older collector left running by `npx ai-usage-hub` is used as it is.
    func testACollectorOfAnotherVersionIsSaidToComeFromOutsideTheApp() {
        XCTAssertEqual(collectorVersionLine("0.10.2", app: "0.10.2"), tr("Version %@", "0.10.2"))
        // A `swift run` build has no version to compare with.
        XCTAssertEqual(collectorVersionLine("0.10.2", app: nil), tr("Version %@", "0.10.2"))
        let other = collectorVersionLine("0.10.1", app: "0.10.2")
        XCTAssertTrue(other.contains("0.10.1") && other.contains("0.10.2"), other)
        XCTAssertNotEqual(other, tr("Version %@", "0.10.1"))
    }

    func testABalanceIsNamedInTheAppsLanguage() {
        let prepaid = UsageBalance(label: "Available balance (CNY)", value: 8, unit: "CNY", approximate: nil)
        XCTAssertEqual(namedBalance(prepaid), tr("balance %@", "¥8.00"))
        let credits = UsageBalance(label: "Available credits", value: 12, unit: "credits", approximate: nil)
        XCTAssertEqual(namedBalance(credits), tr("%@ credits", "12"))
    }
}
