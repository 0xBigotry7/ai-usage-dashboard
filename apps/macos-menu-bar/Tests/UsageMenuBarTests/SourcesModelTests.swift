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

    func testABalanceIsNamedInTheAppsLanguage() {
        let prepaid = UsageBalance(label: "Available balance (CNY)", value: 8, unit: "CNY", approximate: nil)
        XCTAssertEqual(namedBalance(prepaid), tr("balance") + " ¥8")
        let credits = UsageBalance(label: "Available credits", value: 12, unit: "credits", approximate: nil)
        XCTAssertEqual(namedBalance(credits), tr("%@ credits", "12"))
    }
}
