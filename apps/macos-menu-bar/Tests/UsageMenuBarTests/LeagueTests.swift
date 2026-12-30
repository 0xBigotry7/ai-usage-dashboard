import SwiftUI
import XCTest
@testable import UsageMenuBar

final class LeagueTests: XCTestCase {
    @MainActor
    func testLogPreferencesAndAutomaticRead() {
        XCTAssertTrue(LeaguePage.decodeSources("*").isSuperset(of: ["codex", "claude"]))
        XCTAssertTrue(LeaguePage.decodeSources("").isEmpty)
        XCTAssertTrue(LeaguePage.decodeSources("unknown").isEmpty)
        XCTAssertEqual(LeaguePage.decodeSources("codex,unknown"), ["codex"])
        var report = LeagueReport()
        let now = Date()
        XCTAssertTrue(report.needsLocalRead(now: now))
        report.lastScan = now
        XCTAssertFalse(report.needsLocalRead(now: now.addingTimeInterval(10)))
        XCTAssertTrue(report.needsLocalRead(now: now.addingTimeInterval(61)))
        report.imports = 1
        XCTAssertFalse(report.needsLocalRead(now: now.addingTimeInterval(120)))
    }

    func testLogDiscoveryRequestOnlyTargetsTheLocalCollector() {
        let request = LeagueReader.discoveryRequest
        XCTAssertEqual(request.url?.absoluteString, "http://127.0.0.1:4317/league/discover")
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertNil(request.httpBody)
        XCTAssertEqual(request.value(forHTTPHeaderField: "Origin"), "http://127.0.0.1:4317")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-League-Local"), "scan")
        XCTAssertNil(request.value(forHTTPHeaderField: "X-League-Retain"))
        XCTAssertNil(request.value(forHTTPHeaderField: "X-League-Sources"))
    }

    func testCircleReadsRequireSelectedLogsAndThrottleEvenFailedAttempts() {
        let now = Date()
        var report = LeagueReport()
        func allowed(_ seconds: TimeInterval, _ sources: Set<String> = ["codex"]) -> Bool {
            report.canRefreshCircle(sources: sources, lastAttempt: now, now: now.addingTimeInterval(seconds))
        }
        XCTAssertFalse(allowed(65, []))
        XCTAssertFalse(allowed(59))
        XCTAssertTrue(allowed(60))
        report.lastScan = now.addingTimeInterval(10)
        XCTAssertFalse(allowed(65))
        XCTAssertTrue(allowed(70))
        report.imports = 1
        XCTAssertFalse(allowed(600))
    }

    func testCircleScanCanSkipDisabledToolsButNeverFailedReads() {
        let selection = LeagueReport.Selection(sources: ["codex", "kimi", "grok"], retain: false, all: false)
        func complete(_ succeeded: Int, _ disabled: Int, eligible: Bool = true) -> LeagueReport.Selection? {
            LeagueReader.completeSelection(selection, succeeded: succeeded, disabled: disabled, eligible: eligible)
        }
        XCTAssertEqual(complete(3, 0), selection)
        XCTAssertEqual(complete(2, 1), selection)
        XCTAssertNil(complete(0, 3))
        XCTAssertNil(complete(1, 1))
        XCTAssertNil(complete(2, 1, eligible: false))
    }

    func testCirclePartsExcludeMirrorsAndImportsEvenWhenMarkedComplete() throws {
        let data = Data(#"{"version":1,"partial":false,"rows":[],"lastScan":1,"completeRead":{"sources":["kimi"],"retain":true,"all":false}}"#.utf8)
        var part = try JSONDecoder().decode(LeagueReport.self, from: data)
        XCTAssertNil(part.completeRead)
        XCTAssertNil(part.lastScan)
        XCTAssertTrue(LeagueReader.eligibleCirclePart(part, source: "kimi"))
        part.rows = [LeagueRow(date: "2026-11-01", source: "kimi", model: "other", total: 12, cache: nil)]
        XCTAssertTrue(LeagueReader.eligibleCirclePart(part, source: "kimi"))
        XCTAssertFalse(LeagueReader.eligibleCirclePart(part, source: "codex"))
        part.rows[0].device = "mirror"
        XCTAssertFalse(LeagueReader.eligibleCirclePart(part, source: "kimi"))
        part.rows[0].device = "local"
        part.imports = 1
        XCTAssertFalse(LeagueReader.eligibleCirclePart(part, source: "kimi"))
        part.imports = nil
        part.partial = true
        XCTAssertFalse(LeagueReader.eligibleCirclePart(part, source: "kimi"))
        part.partial = false
        part.retainedDates = ["2026-11-01"]
        XCTAssertFalse(LeagueReader.eligibleCirclePart(part, source: "kimi"))
    }

    func testLiveCirclesFlagRequiresCloudButCanAlwaysBeCleared() throws {
        let name = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let key = LeagueReader.liveCirclesKey
        for mode in [PrivacyNetworkMode.localOnly, .localAndFeeds] {
            defaults.set(mode.rawValue, forKey: PrivacyNetworkMode.storageKey)
            LeagueReader.setLiveCircles(true, in: defaults)
            XCTAssertNil(defaults.object(forKey: key))
        }
        defaults.set(PrivacyNetworkMode.cloudSync.rawValue, forKey: PrivacyNetworkMode.storageKey)
        LeagueReader.setLiveCircles(true, in: defaults)
        XCTAssertTrue(defaults.bool(forKey: key))
        defaults.set(PrivacyNetworkMode.localOnly.rawValue, forKey: PrivacyNetworkMode.storageKey)
        LeagueReader.setLiveCircles(false, in: defaults)
        XCTAssertFalse(defaults.bool(forKey: key))
    }

    @MainActor
    func testCircleEligibilityIsStricterThanScannedAndExpiresInWebKit() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        var report = LeagueReport()
        report.lastScan = now
        report.completeRead = .init(sources: ["codex"], retain: true, all: false)
        func status(_ phase: LeagueReadStatus.Phase = .idle, sources: Set<String> = ["codex"],
                    retain: Bool = true, all: Bool = false, card: String? = nil, cloud: Bool = true) -> LeagueReadStatus {
            LeagueReadStatus(phase: phase, report: report, sources: sources, retain: retain, all: all,
                             card: card, cloud: cloud, now: now)
        }
        // A just-finished read with zero counters is still complete.
        let page = LeagueExplorer(report: report, language: "en", revision: UUID(), status: status(), previewRows: [])
        let bridge = page.makeCoordinator()
        let input = bridge.reportInput(now: now)
        XCTAssertEqual(input["circleReady"] as? Bool, true)
        XCTAssertEqual(input["circleScannedAt"] as? Double, 1_800_000_000_000)
        let stale = bridge.reportInput(now: now.addingTimeInterval(60))
        XCTAssertEqual(stale["scanned"] as? Bool, true)
        XCTAssertEqual(stale["circleReady"] as? Bool, false)
        XCTAssertNil(stale["circleScannedAt"])
        XCTAssertFalse(status(.opening).circleReady)
        XCTAssertFalse(status(.manual).circleReady)
        XCTAssertFalse(status(.automatic).circleReady)
        XCTAssertTrue(status(.circle).loading)
        XCTAssertFalse(status(.circle).allowsFirstRows)
        XCTAssertFalse(status(.circle).circleReady)
        XCTAssertFalse(status(card: "month").circleReady)
        XCTAssertFalse(status(cloud: false).circleReady)
        XCTAssertFalse(status(sources: []).circleReady)
        XCTAssertFalse(status(sources: ["kimi"]).circleReady)
        XCTAssertFalse(status(retain: false).circleReady)
        XCTAssertFalse(status(all: true).circleReady)
        report.imports = 1
        XCTAssertFalse(status().circleReady)
        report.imports = nil
        report.partial = true
        XCTAssertFalse(status().circleReady)
        report.partial = false
        report.completeRead = nil // A failed reread keeps the old report on screen.
        XCTAssertTrue(status().scanned)
        XCTAssertFalse(status().circleReady)
    }

    func testGrokAndMiniMaxRowsHaveTheirListPrice() throws {
        func cost(_ model: String, write: Int = 0) throws -> Double {
            let row = LeagueRow(date: "2026-11-18", source: "grok", model: model, total: 1_100_000,
                                cache: 800_000, output: 100_000, write: write)
            return try XCTUnwrap(LeaguePricing.price(row), model).costUsd
        }
        XCTAssertEqual(try cost("grok-4.7-build"), 1.4, accuracy: 1e-9)
        XCTAssertEqual(try cost("grok-4.7-build", write: 200_000), 1.4, accuracy: 1e-9)
        XCTAssertEqual(try cost("minimax-m3"), 0.228, accuracy: 1e-9)
        for model in ["grok-4.3", "grok-4.5", "grok-4.6", "minimax-m2.7", "minimax-m2.7-highspeed",
                      "minimax-m3.1-flash", "minimax-m4", "minimax-m4-highspeed"] {
            XCTAssertGreaterThan(try cost(model, write: 10), 0, model)
        }
    }

    @MainActor
    func testSourcePickerOnlyShowsEvidenceAndManualAdditions() {
        let found: Set<String> = ["codex", "antigravity", "zcode"]
        let catalog = Set(LeagueReader.labels.keys)
        let oldAll = catalog.subtracting(["zcode", "grok", "mcode"]).sorted().joined(separator: ",")
        for saved in ["*", oldAll] {
            let choices = LeaguePage.LogChoices(saved: saved, added: nil, discovered: found.union(["unknown"]))
            XCTAssertEqual(choices.visible, found)
            XCTAssertEqual(choices.selected, found)
            XCTAssertEqual(choices.other, catalog.subtracting(found))
        }
        let only = LeaguePage.LogChoices(saved: "*", added: nil, discovered: ["codex"])
        XCTAssertTrue(only.removing("codex").isEmpty)
        let oldSubset = LeaguePage.LogChoices(saved: "codex,qwen-code,command-code,opencode,gemini-cli", added: nil,
                                              discovered: found)
        XCTAssertEqual(oldSubset.visible, found)
        XCTAssertEqual(oldSubset.selected, ["codex"])
        let added = LeaguePage.LogChoices(saved: "codex,opencode", added: "opencode", discovered: found)
        XCTAssertEqual(added.visible, found.union(["opencode"]))
        XCTAssertEqual(added.selected, ["codex", "opencode"])
        XCTAssertFalse(added.other.contains("opencode"))
        let off = LeaguePage.LogChoices(saved: oldAll, added: "", discovered: found)
        XCTAssertFalse(off.selected.contains("zcode"))
        let cleared = LeaguePage.LogChoices(saved: "", added: "", discovered: found)
        XCTAssertTrue(cleared.selected.isEmpty)
        XCTAssertEqual(cleared.visible, found)
        XCTAssertTrue(LeaguePage.LogChoices(saved: "*", added: nil, discovered: []).selected.isEmpty)
    }

    @MainActor
    func testSourceSettingsRequireEvidenceAndRespectExplicitOff() {
        let source = SourceSetup(id: "opencode-local", name: "OpenCode", method: "", help: "",
                                 fields: [SourceField(key: "XDG_DATA_HOME", label: "", kind: "directory")])
        let status = SourceStatus(id: source.id, mode: "auto",
                                  fields: [.init(key: "XDG_DATA_HOME", set: true, from: "env", value: "/tmp")],
                                  version: nil)
        func visible(_ choice: ConnectionChoice? = nil, logs: Set<String> = [], reading: Bool = false) -> Bool {
            SourcesPage.isInUse(source, choice: choice, status: status, logs: logs, hasReading: reading)
        }
        XCTAssertFalse(visible())
        XCTAssertTrue(visible(logs: ["opencode"]))
        XCTAssertTrue(visible(reading: true))
        var manual = ConnectionChoice()
        manual.mode = "on"
        XCTAssertTrue(visible(manual))
        manual.mode = "off"
        XCTAssertFalse(visible(manual, logs: ["opencode"], reading: true))
    }

    func testPendingDiscoveryCannotPreviewTheWholeCatalog() {
        let pending = LeagueReadStatus(phase: .opening, report: LeagueReport(), sources: [], retain: true, all: true,
                                       card: nil, discovering: true)
        XCTAssertTrue(pending.loading)
        XCTAssertFalse(pending.allowsFirstRows)
        XCTAssertTrue(pending.previewSources.isEmpty)
    }

    func testRetainedScanUsesOneBatchForAllSelectedTools() throws {
        let sources: Set<String> = ["kimi", "unknown", "codex", "antigravity"]
        let scans = LeagueReader.requests(sources, history: true, retain: true)
        XCTAssertEqual(scans.map { $0.id }, ["antigravity", "codex", "kimi"])
        let batch = try XCTUnwrap(scans.first?.request.value(forHTTPHeaderField: "X-League-Batch"))
        XCTAssertNotNil(UUID(uuidString: batch))
        for (id, request) in scans {
            XCTAssertEqual(request.url?.absoluteString, "http://127.0.0.1:4317/league/scan/" + id)
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertNil(request.httpBody)
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-League-Local"), "scan")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-League-Retain"), "local")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-League-History"), "all")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-League-Batch"), batch)
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-League-Sources"), "antigravity,codex,kimi")
        }
        let next = LeagueReader.requests(sources, history: true, retain: true)
        XCTAssertNotEqual(next.first?.request.value(forHTTPHeaderField: "X-League-Batch"), batch)
        XCTAssertTrue(LeagueReader.requests([], history: true, retain: true).isEmpty)
    }

    func testTransientReadAndEraseNeverPublishABatch() throws {
        for erase in [false, true] {
            let scans = LeagueReader.requests(["codex"], history: false, retain: erase, erase: erase)
            let request = try XCTUnwrap(scans.first?.request)
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-League-Retain"), erase ? "erase" : nil)
            XCTAssertNil(request.value(forHTTPHeaderField: "X-League-Batch"))
            XCTAssertNil(request.value(forHTTPHeaderField: "X-League-Sources"))
            XCTAssertNil(request.value(forHTTPHeaderField: "X-League-History"))
        }
    }

    func testOpeningUsesTheAutomaticReadDecisionBeforeWebKitIsReady() {
        var report = LeagueReport()
        func status(_ phase: LeagueReadStatus.Phase, sources: Set<String> = ["codex", "claude"],
                    retain: Bool = true, all: Bool = true, card: String? = nil) -> LeagueReadStatus {
            LeagueReadStatus(phase: phase, report: report, sources: sources, retain: retain, all: all, card: card)
        }
        let opening = status(.opening)
        XCTAssertEqual(opening, status(.automatic))
        XCTAssertTrue(opening.loading)
        XCTAssertFalse(opening.scanned)
        XCTAssertTrue(opening.allowsFirstRows)
        XCTAssertEqual(opening.previewSources, ["claude", "codex"])
        XCTAssertTrue(opening.previewAll)
        XCTAssertFalse(status(.opening, all: false).previewAll)
        XCTAssertTrue(status(.automatic, retain: false).previewSources.isEmpty)
        XCTAssertTrue(status(.automatic, retain: false).allowsFirstRows)
        XCTAssertFalse(status(.automatic, card: "month").allowsFirstRows)
        XCTAssertFalse(status(.opening, sources: []).loading)
        XCTAssertTrue(status(.opening, sources: []).previewSources.isEmpty)
        XCTAssertTrue(status(.manual).loading)
        XCTAssertFalse(status(.manual).allowsFirstRows)
        XCTAssertTrue(status(.manual).previewSources.isEmpty)
        // Failed first scan or a clear. The page stays idle until the next read.
        XCTAssertFalse(status(.idle).loading)
        XCTAssertFalse(status(.idle).scanned)
        XCTAssertTrue(status(.idle).previewSources.isEmpty)

        report.lastScan = Date()
        XCTAssertTrue(status(.opening).scanned)
        XCTAssertFalse(status(.opening).loading)
        report.lastScan = .distantPast
        report.rows = [LeagueRow(date: "2026-01-01", source: "codex", model: "other", total: 5, cache: nil)]
        XCTAssertTrue(status(.opening).loading)
        XCTAssertTrue(status(.opening).scanned)
        XCTAssertFalse(status(.opening).allowsFirstRows)
        XCTAssertTrue(status(.opening).previewSources.isEmpty)
        report.imports = 1
        XCTAssertFalse(status(.opening).loading)
        XCTAssertTrue(status(.opening).previewSources.isEmpty)
    }

    @MainActor
    func testWebKitKeepsPreviewSeparateFromFinishedRows() throws {
        let row = LeagueRow(date: "2026-01-01", source: "codex", model: "other", total: 7, cache: nil, key: "local-only")
        var report = LeagueReport()
        func input(_ phase: LeagueReadStatus.Phase) -> [String: Any] {
            let status = LeagueReadStatus(phase: phase, report: report, sources: ["codex", "kimi"],
                                          retain: true, all: false, card: nil)
            let page = LeagueExplorer(report: report, language: "en", revision: UUID(),
                                      status: status, previewRows: [row])
            return page.makeCoordinator().reportInput()
        }
        let preview = input(.automatic)
        XCTAssertTrue(JSONSerialization.isValidJSONObject(preview))
        XCTAssertEqual(preview["previewSources"] as? [String], ["codex", "kimi"])
        XCTAssertEqual(preview["previewAll"] as? Bool, false)
        XCTAssertEqual(preview["loading"] as? Bool, true)
        XCTAssertEqual(preview["scanned"] as? Bool, false)
        XCTAssertEqual(preview["partial"] as? Bool, true)
        XCTAssertEqual((preview["rows"] as? [[String: Any]])?.count, 0)
        let rows = try XCTUnwrap(preview["previewRows"] as? [[String: Any]])
        XCTAssertEqual(rows.first?["total"] as? Int, 7)
        XCTAssertNil(rows.first?["key"])
        XCTAssertNil(report.lastScan)
        XCTAssertTrue(report.rows.isEmpty)
        XCTAssertEqual((input(.idle)["previewRows"] as? [[String: Any]])?.count, 0)

        report.rows = [row]
        report.lastScan = Date()
        let finished = input(.idle)
        XCTAssertEqual(finished["loading"] as? Bool, false)
        XCTAssertEqual(finished["scanned"] as? Bool, true)
        XCTAssertEqual(finished["partial"] as? Bool, false)
        XCTAssertEqual(finished["previewSources"] as? [String], [])
        XCTAssertEqual((finished["previewRows"] as? [[String: Any]])?.count, 0)
        XCTAssertEqual((finished["rows"] as? [[String: Any]])?.first?["total"] as? Int, 7)
    }

    @MainActor
    func testChallengeSeasonTiesAndHistory() throws {
        let name = UUID().uuidString
        let store = try XCTUnwrap(UserDefaults(suiteName:name))
        defer { store.removePersistentDomain(forName:name) }
        let month = "2026-04"
        let first = try XCTUnwrap(LeagueSeason(period:month,rank:1,size:100,tied:1,local:true))
        XCTAssertEqual(first.medal,1)
        XCTAssertNil(first.record(in:store)[month]?.previous)
        let next = try XCTUnwrap(LeagueSeason(period:month,rank:5,size:100,tied:2,local:true))
        XCTAssertEqual(next.medal,10)
        XCTAssertEqual(next.record(in:store)[month]?.earned,1)
        XCTAssertEqual(next.record(in:store)[month]?.previous,1)
        XCTAssertNil(LeagueSeason(period:month,rank:1,size:19,tied:1,local:false))
        let official = try XCTUnwrap(LeagueSeason(period:month,rank:2,size:100,tied:1,local:false))
        XCTAssertEqual(official.record(in:store)[month]?.best,2)
        XCTAssertNotEqual(official.key,first.key)
        let renderer = ImageRenderer(content:LeagueChallengeCard(season:official))
        renderer.scale = 2.5
        let image = try XCTUnwrap(renderer.cgImage)
        XCTAssertEqual(image.width,1200)
        XCTAssertEqual(image.height,1500)
    }

    func testTokscaleLocalInsertion() {
        let board = TokscaleBoard(period:"2026-01", fetched:0, names:["alpha","beta","gamma"], scores:[900,700,700])
        XCTAssertNil(board.position(0))
        XCTAssertEqual(board.position(10), 4)
        XCTAssertEqual(board.rows(700).map { $0.rank }, [1,2,2,2])
        XCTAssertEqual(board.rows(800).map { $0.rank }, [1,2,3,3])
        XCTAssertEqual(board.rows(950).first?.local, true)
        XCTAssertEqual(board.rows(0).count, 3)
    }

    func testReadOnlyComparisonUsesHalfOpenBuckets() {
        let result = LeagueDistribution(limited: false, size: 20, cuts: [
            .init(lessThan: 10, below: 5), .init(lessThan: 20, below: 15)
        ], personal: nil)
        XCTAssertEqual(result.interval(for: 9_999), 0...25)
        XCTAssertEqual(result.interval(for: 10_000), 25...75)
        XCTAssertEqual(result.interval(for: 20_000), 75...100)
        XCTAssertNil(result.interval(for: 0))
        XCTAssertNil(LeagueDistribution(limited: true, size: nil, cuts: nil, personal: nil).interval(for: 2000))
    }

    func testLevelsAndConsecutiveDays() {
        func row(_ total: Int, _ day: Int = 1) -> LeagueRow {
            LeagueRow(date: String(format: "2026-01-%02d", day), source: "codex", model: "other", total: total, cache: 0)
        }
        XCTAssertEqual(LeagueAwards(rows: []).level, 0)
        XCTAssertEqual(LeagueAwards(rows: [row(99_999_999)]).level, 1)
        XCTAssertEqual(LeagueAwards(rows: [row(100_000_000)]).level, 2)
        XCTAssertEqual(LeagueAwards(rows: [row(1_000_000_000)]).level, 3)
        XCTAssertEqual(LeagueAwards(rows: [row(9_999_999_999)]).remaining, 1)
        XCTAssertEqual(LeagueAwards(rows: [row(10_000_000_000)]).level, 4)
        XCTAssertEqual(LeagueAwards(rows: [row(10_000_000_000)]).remaining, 40_000_000_000)
        XCTAssertEqual(LeagueAwards(rows: [row(50_000_000_000)]).level, 5)
        XCTAssertEqual(LeagueAwards(rows: [row(100_000_000_000)]).level, 6)
        XCTAssertEqual(LeagueAwards(rows: [row(500_000_000_000)]).level, 7)
        XCTAssertEqual(LeagueAwards(rows: [row(1_000_000_000_000)]).level, 8)
        XCTAssertEqual(LeagueAwards(rows: [row(1_000_000_000_000)]).remaining, 0)
        XCTAssertEqual(LeagueAwards(rows: (1...7).map { row(1,$0) }).count, 1)
        XCTAssertEqual(LeagueAwards(rows: (1...8).filter { $0 != 4 }.map { row(1,$0) }).count, 0)

        // Threshold streaks: 5 consecutive days of >=1B earns both 1B x 3d and 1B x 5d
        let fiveBillionStreak = LeagueAwards(rows: (1...5).map { row(1_000_000_000, $0) })
        let earnedIds = Set(fiveBillionStreak.badges.filter(\.earned).map(\.id))
        XCTAssertTrue(earnedIds.contains("streak_1b_3d"))
        XCTAssertTrue(earnedIds.contains("streak_1b_5d"))
        XCTAssertFalse(earnedIds.contains("streak_10b_3d"))
    }

    func testDecodesMixedReportWithMissingSplit() throws {
        let data = Data("""
        {"partial":true,"rows":[
          {"source":"kimi","date":"2026-01-01","model":"other","total":100,"cache":null},
          {"source":"antigravity","date":"2026-01-01","model":"gemini-3.5-flash","total":200,"cache":180}
        ]}
        """.utf8)
        let report = try JSONDecoder().decode(LeagueReport.self, from: data)
        XCTAssertTrue(report.partial)
        XCTAssertEqual(report.rows.map(\.total), [100,200])
        XCTAssertNil(report.rows[0].cache)
    }

    // The share card draws a title only from days that were read in full.
    func testAReportKnowsHowFarBackEachSourceWasRead() throws {
        let data = Data(#"{"partial":false,"rows":[],"completeSince":"2026-11-26"}"#.utf8)
        XCTAssertEqual(try JSONDecoder().decode(LeagueReport.self, from: data).completeSince, "2026-11-26")
        let row = { (source: String, date: String) in LeagueRow(date: date, source: source, model: "other", total: 1, cache: nil) }
        var report = LeagueReport()
        report.reach = ["claude": "2026-12-10", "codex": ""]
        var file = LeagueReport()
        file.rows = [row("claude", "2026-12-01"), row("codex", "2026-11-09"), row("codex", "2026-11-03"), row("kimi", "2026-12-05")]
        report.shortenReach(to: file)
        XCTAssertEqual(report.reach, ["claude": "2026-12-10", "codex": "2026-11-03", "kimi": "2026-12-05"])
        // The other device met unreadable files: none of its days is sure to be whole.
        file.partial = true
        file.rows = [row("kimi", "2026-12-05")]
        report.shortenReach(to: file)
        XCTAssertEqual(report.reach["kimi"], "9999-01-01")
    }

    // The published median is a week's; a month is compared as its weekly average.
    func testAMonthIsAveragedOverItsDaysSoFarOrOverAllOfThem() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        // 23:30 UTC on 10 December 2026, already the 11th east of Greenwich.
        let now = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 12, day: 10, hour: 23, minute: 30)))
        let running = try XCTUnwrap(leagueWeeklyAverage(tokens: 100_000_000, period: "2026-12", now: now))
        XCTAssertTrue(running.running)
        XCTAssertEqual(running.tokens, 70_000_000, accuracy: 1)
        let last = try XCTUnwrap(leagueWeeklyAverage(tokens: 300_000_000, period: "2026-11", now: now))
        XCTAssertFalse(last.running)
        XCTAssertEqual(last.tokens, 70_000_000, accuracy: 1)
        XCTAssertEqual(try XCTUnwrap(leagueWeeklyAverage(tokens: 29, period: "2024-02", now: now)).tokens, 7, accuracy: 0.001)
        XCTAssertEqual(leagueWeeklyMedian, 61_000_000)
        // A day, a week or all time has no such average.
        XCTAssertNil(leagueWeeklyAverage(tokens: 1, period: "2026-12-10", now: now))
        XCTAssertNil(leagueWeeklyAverage(tokens: 1, period: "2026-W50", now: now))
        XCTAssertNil(leagueWeeklyAverage(tokens: 1, period: "all", now: now))
    }

    func testSeasonPeriodValidationAndEmptyNamesBoard() {
        for badPeriod in ["", "2026", "bad", "2026-04-01-01", "2026-04..2026-05"] {
            XCTAssertNil(LeagueSeason(period: badPeriod, rank: 1, size: 50, tied: 1, local: true), badPeriod)
        }
        XCTAssertNotNil(LeagueSeason(period: "2026-04-15", rank: 1, size: 50, tied: 1, local: true))
        let emptyNames = TokscaleBoard(period: "2026-01", fetched: 0, names: [], scores: [900, 700])
        XCTAssertNil(emptyNames.position(500))
        XCTAssertTrue(emptyNames.rows(500).isEmpty)
    }
}
