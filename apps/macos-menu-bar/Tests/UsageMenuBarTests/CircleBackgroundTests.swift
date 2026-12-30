import XCTest
@testable import UsageMenuBar

final class CircleBackgroundTests: XCTestCase {
    @MainActor
    func testForegroundReadPrioritySurvivesDuplicateEventsAndOverlappingWindows() {
        let background = CircleBackground()
        let first = UUID(), second = UUID()
        background.foreground(first, busy: true)
        background.foreground(first, busy: true)
        background.foreground(second, busy: true)
        background.foreground(first, busy: false)
        XCTAssertEqual(background.foregroundReaders, [second])
        background.foreground(second, busy: false)
        XCTAssertTrue(background.foregroundReaders.isEmpty)
    }

    @MainActor
    func testRequiresActiveCollectorCloudConsentMembershipAndSelection() throws {
        let name = "CircleBackgroundTests." + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        func settings() -> CircleBackground.Settings? { CircleBackground.Settings(defaults, demo: false) }
        defaults.set(PrivacyNetworkMode.cloudSync.rawValue, forKey: PrivacyNetworkMode.storageKey)
        defaults.set(true, forKey: PrivacyNetworkMode.leagueFeatureKey)
        XCTAssertNil(settings())
        defaults.set(true, forKey: LeagueReader.liveCirclesKey)
        XCTAssertEqual(settings()?.saved, "*")
        XCTAssertNil(CircleBackground.Settings(defaults, demo: true))
        defaults.set(true, forKey: CollectorSwitch.stoppedKey)
        XCTAssertNil(settings())
        defaults.set(false, forKey: CollectorSwitch.stoppedKey)
        defaults.set(false, forKey: PrivacyNetworkMode.leagueFeatureKey)
        XCTAssertNil(settings())
        defaults.set(true, forKey: PrivacyNetworkMode.leagueFeatureKey)
        defaults.set("", forKey: "league.selectedSources")
        XCTAssertNil(settings())
        defaults.set("codex", forKey: "league.selectedSources")
        let active = try XCTUnwrap(settings())
        defaults.set("kimi", forKey: "league.addedSources")
        XCTAssertNotEqual(settings(), active)
        for mode in [PrivacyNetworkMode.localOnly, .localAndFeeds] {
            defaults.set(mode.rawValue, forKey: PrivacyNetworkMode.storageKey)
            XCTAssertNil(settings())
        }
    }

    @MainActor
    func testOnlyTheFixedTopLevelPageCanLoad() {
        let url = CircleBackground.home
        var request = URLRequest(url: url)
        XCTAssertTrue(CircleBackground.allows(request, mainFrame: true))
        XCTAssertFalse(CircleBackground.allows(request, mainFrame: false))
        request.httpMethod = "POST"
        XCTAssertFalse(CircleBackground.allows(request, mainFrame: true))
        for path in [url.absoluteString + "#redirect", url.absoluteString + "?theme=dark",
                     "http://127.0.0.1:4317/league/atlas/index.html",
                     "http://other.invalid/league/atlas/circle-background.html"] {
            XCTAssertFalse(CircleBackground.allows(URLRequest(url: URL(string: path)!), mainFrame: true))
        }
    }

    @MainActor
    func testUTCTotalsOnlyComeFromFreshCompleteLocalReads() throws {
        let now = try XCTUnwrap(ISO8601DateFormatter().date(from: "2027-01-02T00:00:02Z"))
        let sources: Set<String> = ["codex", "kimi"]
        var report = LeagueReport()
        func row(_ date: String, _ value: Int, _ source: String = "codex", _ device: String? = nil) -> LeagueRow {
            LeagueRow(date: date, source: source, model: "other", total: value, cache: nil, device: device)
        }
        func totals() -> CircleBackground.Totals? { .init(report, selected: sources, now: now) }
        report.lastScan = now
        report.rows = [row("2026-12-31", 9000), row("2027-01-01", 2300),
                       row("2027-01-02", 4500), row("2027-01-02", 650, "kimi", "local")]
        XCTAssertNil(totals())
        report.completeRead = .init(sources: sources, retain: false, all: false)
        let good = try XCTUnwrap(totals())
        XCTAssertEqual(good.day, "2027-01-02")
        XCTAssertEqual(good.today, 5150)
        XCTAssertEqual(good.month, 7450)
        XCTAssertNil(CircleBackground.Totals(report, selected: ["codex"], now: now))
        report.lastScan = now.addingTimeInterval(-5)
        XCTAssertNil(totals())
        report.lastScan = now
        report.partial = true
        XCTAssertNil(totals())
        report.partial = false
        report.imports = 1
        XCTAssertNil(totals())
        report.imports = 0
        for invalid in [row("2027-01-02", 42, "codex", "Import 1"), row("2027-01-02", 42, "other"),
                        row("2027-01-03", 42), row("2027-01-01", -1), row("2027-01-02", Int.max)] {
            report.rows.append(invalid)
            XCTAssertNil(totals())
            report.rows.removeLast()
        }
        report.rows = []
        XCTAssertNil(totals())
    }
}
