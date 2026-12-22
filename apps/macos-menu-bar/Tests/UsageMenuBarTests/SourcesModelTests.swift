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
}
