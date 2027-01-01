import Foundation
import XCTest
@testable import UsageMenuBar

@MainActor
final class CostAndExportTests: XCTestCase {
    private func speaking<Result>(_ language: String, _ body: () throws -> Result) rethrows -> Result {
        let defaults = UserDefaults.standard
        let before = defaults.string(forKey: AppLanguage.preferenceKey)
        defer { defaults.set(before, forKey: AppLanguage.preferenceKey) }
        defaults.set(language, forKey: AppLanguage.preferenceKey)
        return try body()
    }

    func testCurrencyPriorityOrderMatchesLaunchSpec() {
        XCTAssertEqual(CostFormatting.primaryCurrencies, ["USD", "CNY", "JPY", "SGD"])
        XCTAssertEqual(
            CostFormatting.allCurrencies,
            ["USD", "CNY", "JPY", "SGD", "HKD", "EUR", "GBP", "AUD", "BRL", "CAD", "CHF", "INR", "KRW", "TRY", "TWD"]
        )
        XCTAssertEqual(CostFormatting.supportedCurrencies, CostFormatting.allCurrencies)
    }

    func testDecodesAutoDetectedInferredEntriesAndPreservesBackwardCompatibility() throws {
        let costJSON = """
        {
          "generatedAt": "2026-12-27T19:00:00.000Z",
          "currency": "USD",
          "currencySymbol": "$",
          "rate": 1,
          "ratesSource": "floor",
          "supportedCurrencies": ["USD","CNY","JPY","SGD","HKD"],
          "today": {
            "apiEquivalentUsd": 18.4,
            "apiEquivalentDisplay": "$18.40",
            "grossCacheSavingsUsd": 11.2,
            "netCacheSavingsUsd": 9.6,
            "netCacheSavingsDisplay": "$9.60",
            "cacheHitRate": 0.79,
            "totalTokens": 13200000
          },
          "weekly": {
            "apiEquivalentUsd": 92.0,
            "apiEquivalentDisplay": "$92.00",
            "grossCacheSavingsUsd": 56.1,
            "netCacheSavingsUsd": 48.4,
            "netCacheSavingsDisplay": "$48.40",
            "cacheHitRate": 0.81,
            "totalTokens": 98760000
          },
          "providers": [],
          "payback": {
            "monthlyPaidUsd": 120.0,
            "monthlyUsageUsd": 552.0,
            "valueMultiple": 4.6,
            "positiveRoi": true,
            "autoDetectedCount": 2,
            "inferredEntries": [
              {
                "id": "auto-codex",
                "provider": "codex",
                "label": "Plus",
                "kind": "subscription",
                "currency": "USD",
                "amountMinor": 2000,
                "interval": "month",
                "intervalCount": 1,
                "startDate": "2026-01-01",
                "active": true,
                "source": "auto"
              },
              {
                "id": "auto-claude",
                "provider": "claude",
                "label": "Max",
                "kind": "subscription",
                "currency": "USD",
                "amountMinor": 10000,
                "interval": "month",
                "intervalCount": 1,
                "startDate": "2026-01-01",
                "active": true,
                "source": "auto"
              }
            ],
            "byProvider": []
          },
          "burnRate": {
            "tokensPerMinute": 38200,
            "outputTokensPerSecond": 64.2,
            "idle": false,
            "basis": "timed"
          }
        }
        """
        let snapshot = try JSONDecoder().decode(CostSummarySnapshot.self, from: Data(costJSON.utf8))
        XCTAssertEqual(snapshot.payback.autoDetectedCount, 2)
        XCTAssertEqual(snapshot.payback.inferredEntries?.count, 2)
        XCTAssertEqual(snapshot.payback.inferredEntries?.first?.source, "auto")
        XCTAssertEqual(snapshot.payback.inferredEntries?.first?.isAutoDetected, true)

        let ledgerJSON = """
        {
          "version": 1,
          "entries": [
            {
              "id": "sub-manual",
              "provider": "codex",
              "label": "ChatGPT Pro",
              "kind": "subscription",
              "currency": "USD",
              "amountMinor": 20000,
              "interval": "month",
              "intervalCount": 1,
              "startDate": "2026-01-01",
              "active": true,
              "source": "manual"
            }
          ],
          "inferredEntries": [
            {
              "id": "auto-claude",
              "provider": "claude",
              "label": "Max",
              "kind": "subscription",
              "currency": "USD",
              "amountMinor": 10000,
              "interval": "month",
              "intervalCount": 1,
              "startDate": "2026-01-01",
              "active": true,
              "source": "auto"
            }
          ]
        }
        """
        let ledger = try JSONDecoder().decode(SubscriptionLedger.self, from: Data(ledgerJSON.utf8))
        XCTAssertEqual(ledger.entries.count, 1)
        XCTAssertEqual(ledger.entries.first?.source, "manual")
        XCTAssertEqual(ledger.entries.first?.isAutoDetected, false)
        XCTAssertEqual(ledger.inferredEntries?.count, 1)
        XCTAssertEqual(ledger.inferredEntries?.first?.provider, "claude")
        XCTAssertEqual(ledger.inferredEntries?.first?.source, "auto")
    }

    func testDecodesCostSummaryContract() throws {
        let json = """
        {
          "generatedAt": "2026-12-27T19:00:00.000Z",
          "currency": "USD",
          "currencySymbol": "$",
          "rate": 1,
          "ratesSource": "floor",
          "supportedCurrencies": ["USD","CNY","JPY","HKD","EUR","GBP","AUD","BRL","CAD","CHF","INR","KRW","SGD","TRY","TWD"],
          "today": {
            "apiEquivalentUsd": 14.28,
            "apiEquivalentDisplay": "$14.28",
            "grossCacheSavingsUsd": 9.12,
            "netCacheSavingsUsd": 7.84,
            "netCacheSavingsDisplay": "$7.84",
            "cacheHitRate": 0.78,
            "totalTokens": 12345678
          },
          "weekly": {
            "apiEquivalentUsd": 86.40,
            "apiEquivalentDisplay": "$86.40",
            "grossCacheSavingsUsd": 52.10,
            "netCacheSavingsUsd": 44.30,
            "netCacheSavingsDisplay": "$44.30",
            "cacheHitRate": 0.81,
            "totalTokens": 98765432
          },
          "providers": [
            { "id": "codex", "todayUsd": 12.10, "weeklyUsd": 72.40, "todayCacheSavingsUsd": 6.40, "weeklyCacheSavingsUsd": 38.20, "cacheHitRate": 0.82 }
          ],
          "payback": {
            "monthlyPaidUsd": 20.0,
            "monthlyUsageUsd": 92.0,
            "valueMultiple": 4.6,
            "positiveRoi": true,
            "byProvider": [
              { "provider": "codex", "monthlyPaidUsd": 20.0, "usageCostUsd": 92.0, "valueMultiple": 4.6, "positiveRoi": true }
            ]
          },
          "burnRate": {
            "tokensPerMinute": 42500,
            "outputTokensPerSecond": 68.4,
            "idle": false,
            "basis": "timed"
          }
        }
        """

        let snapshot = try JSONDecoder().decode(CostSummarySnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(snapshot.currency, "USD")
        XCTAssertEqual(snapshot.currencySymbol, "$")
        XCTAssertEqual(snapshot.supportedCurrencies.count, 15)
        XCTAssertEqual(snapshot.today.apiEquivalentUsd, 14.28, accuracy: 0.001)
        XCTAssertEqual(snapshot.today.apiEquivalentDisplay, "$14.28")
        XCTAssertEqual(snapshot.today.netCacheSavingsDisplay, "$7.84")
        XCTAssertEqual(snapshot.today.cacheHitRate ?? 0, 0.78, accuracy: 0.001)
        XCTAssertEqual(snapshot.weekly.apiEquivalentUsd, 86.40, accuracy: 0.001)
        XCTAssertEqual(snapshot.providers.first?.id, "codex")
        XCTAssertEqual(snapshot.payback.valueMultiple ?? 0, 4.6, accuracy: 0.001)
        XCTAssertTrue(snapshot.payback.positiveRoi)
        XCTAssertEqual(snapshot.payback.byProvider.first?.provider, "codex")
        XCTAssertFalse(snapshot.burnRate.idle)
        XCTAssertEqual(snapshot.burnRate.tokensPerMinute, 42_500, accuracy: 0.1)
        XCTAssertEqual(snapshot.burnRate.outputTokensPerSecond, 68.4, accuracy: 0.1)
    }

    func testTotalOfAllDevicesIsOptionalAndNeverOverstated() throws {
        let standard = UserDefaults.standard
        let before = standard.string(forKey: AppLanguage.preferenceKey)
        defer { standard.set(before, forKey: AppLanguage.preferenceKey) }
        standard.set("en", forKey: AppLanguage.preferenceKey)

        func usage(_ extra: String) throws -> AllDevicesUsage {
            try JSONDecoder().decode(AllDevicesUsage.self, from: Data("""
            {"utcDate":"2027-01-01",
             "today":{"totalTokens":2100000,"apiEquivalentUsd":5.25,"apiEquivalentDisplay":"$5.25","unpriced":false},
             "month":{"totalTokens":2100000,"apiEquivalentUsd":0,"apiEquivalentDisplay":"$0.00","unpriced":true},
             \(extra)}
            """.utf8))
        }
        let whole = try usage(#""partial":false,"paused":false,"lastSyncAt":"2027-01-01T01:00:00.000Z""#)
        XCTAssertEqual(whole.today.tokensText(partial: whole.partial), "2.1M tokens")
        XCTAssertEqual(whole.today.valueText(partial: whole.partial), "≈ $5.25")
        // Nothing with a price is no value, not "$0.00".
        XCTAssertNil(whole.month.valueText(partial: whole.partial))
        XCTAssertTrue(whole.explanation.contains("UTC"))
        XCTAssertTrue(whole.explanation.contains("\n"))
        XCTAssertFalse(whole.explanation.contains("Not included"))
        let without = try usage(#""partial":false,"paused":false,"lastSyncAt":null,"notSynced":["Grok Build","ZCode"]"#)
        XCTAssertTrue(without.explanation.hasSuffix("\nNot included from the other devices: Grok Build and ZCode."))
        let part = try usage(#""partial":true,"paused":true,"lastSyncAt":null"#)
        XCTAssertTrue(part.paused)
        XCTAssertEqual(part.today.tokensText(partial: part.partial), "≥ 2.1M tokens")
        XCTAssertEqual(part.today.valueText(partial: part.partial), "≥ $5.25")
        XCTAssertFalse(part.explanation.contains("\n"))
        XCTAssertEqual(AllDevicesUsage.Period(totalTokens: 1, apiEquivalentUsd: 1, apiEquivalentDisplay: "$1.00", unpriced: true)
            .valueText(partial: false), "≥ $1.00")

        // In Bangkok the new year is seven hours old before the synced month
        // is; in Los Angeles the synced one is ahead.
        let newYear = try XCTUnwrap(UsageTimestamp.parse("2027-01-01T00:00:00Z"))
        let bangkok = try XCTUnwrap(TimeZone(identifier: "Asia/Bangkok"))
        XCTAssertEqual(whole.monthName(now: newYear, timeZone: bangkok), "This month")
        XCTAssertEqual(whole.monthName(now: newYear, timeZone: try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))), "Jan")
        let old = AllDevicesUsage(utcDate: "2026-12-31", today: whole.today, month: whole.month, partial: false, paused: false, lastSyncAt: nil)
        XCTAssertEqual(old.monthName(now: newYear.addingTimeInterval(-3 * 3600), timeZone: bangkok), "Dec")
        XCTAssertEqual(old.monthName(now: newYear.addingTimeInterval(-8 * 3600), timeZone: bangkok), "This month")
        standard.set("zh-Hans", forKey: AppLanguage.preferenceKey)
        XCTAssertEqual(old.monthName(now: newYear.addingTimeInterval(-3 * 3600), timeZone: bangkok), "12月")
        standard.set("en", forKey: AppLanguage.preferenceKey)

        // Collectors without other devices, or older ones, leave it out.
        let model = CostFormatting.demoCostSnapshot(currency: "USD", subscriptions: [])
        XCTAssertNil(model.allDevices)
        var json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(model)) as? [String: Any])
        json["allDevices"] = NSNull()
        XCTAssertNil(try JSONDecoder().decode(CostSummarySnapshot.self, from: JSONSerialization.data(withJSONObject: json)).allDevices)
        json["allDevices"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(whole))
        XCTAssertEqual(try JSONDecoder().decode(CostSummarySnapshot.self, from: JSONSerialization.data(withJSONObject: json)).allDevices, whole)
    }

    func testDecodesFlatAndPeriodSubscriptionLedgersAndRoundTrips() throws {
        let flatJSON = """
        {
          "version": 1,
          "entries": [
            {
              "id": "sub-1",
              "provider": "codex",
              "label": "ChatGPT Plus",
              "kind": "subscription",
              "currency": "USD",
              "amountMinor": 2000,
              "interval": "month",
              "intervalCount": 1,
              "startDate": "2026-01-01",
              "active": true
            }
          ]
        }
        """
        let flatLedger = try JSONDecoder().decode(SubscriptionLedger.self, from: Data(flatJSON.utf8))
        XCTAssertEqual(flatLedger.version, 1)
        XCTAssertEqual(flatLedger.entries.count, 1)
        XCTAssertEqual(flatLedger.entries[0].amountMinor, 2000)
        XCTAssertEqual(flatLedger.entries[0].interval, "month")
        XCTAssertTrue(flatLedger.entries[0].active)

        // Nested periods format used on disk by collector/subscriptions.mjs.
        let periodsJSON = """
        {
          "version": 1,
          "entries": [
            {
              "id": "sub-2",
              "provider": "claude",
              "label": "Claude Max",
              "kind": "subscription",
              "currency": "USD",
              "periods": [
                {
                  "startDate": "2026-02-01",
                  "endDate": null,
                  "amountMinor": 10000,
                  "currency": "USD",
                  "interval": "month",
                  "intervalCount": 1
                }
              ]
            }
          ]
        }
        """
        let periodLedger = try JSONDecoder().decode(SubscriptionLedger.self, from: Data(periodsJSON.utf8))
        XCTAssertEqual(periodLedger.entries.count, 1)
        XCTAssertEqual(periodLedger.entries[0].amountMinor, 10_000)
        XCTAssertEqual(periodLedger.entries[0].startDate, "2026-02-01")
        XCTAssertTrue(periodLedger.entries[0].active)

        // Encoding emits both flat contract fields and periods array for full compatibility.
        let encoded = try JSONEncoder().encode(flatLedger)
        let raw = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        let entries = try XCTUnwrap(raw["entries"] as? [[String: Any]])
        XCTAssertEqual(entries[0]["amountMinor"] as? Int, 2000)
        let encodedPeriods = try XCTUnwrap(entries[0]["periods"] as? [[String: Any]])
        XCTAssertEqual(encodedPeriods.first?["amountMinor"] as? Int, 2000)
        XCTAssertEqual(encodedPeriods.first?["interval"] as? String, "month")

        let roundTripped = try JSONDecoder().decode(SubscriptionLedger.self, from: encoded)
        XCTAssertEqual(roundTripped, flatLedger)
    }

    func testDecodesFleetSummaryContract() throws {
        let json = """
        {
          "generatedAt": "2026-12-27T19:00:00.000Z",
          "devices": [
            { "deviceId": "dev-1", "hostname": "MacBook Pro", "platform": "darwin", "stale": false, "ageMs": 12000, "todayTokens": 1200000, "todayCostUsd": 3.5 },
            { "deviceId": "dev-2", "hostname": "Mac mini", "platform": "darwin", "stale": true, "ageMs": 420000, "todayTokens": 450000, "todayCostUsd": 1.2 }
          ],
          "fleet": {
            "todayTokens": 1650000,
            "monthTokens": 5000000,
            "allTimeTokens": 12000000,
            "deviceCount": 2,
            "activeDeviceCount": 1
          }
        }
        """
        let summary = try JSONDecoder().decode(FleetSummarySnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(summary.devices.count, 2)
        XCTAssertEqual(summary.devices[0].hostname, "MacBook Pro")
        XCTAssertFalse(summary.devices[0].stale)
        XCTAssertTrue(summary.devices[1].stale)
        XCTAssertEqual(summary.fleet.deviceCount, 2)
        XCTAssertEqual(summary.fleet.activeDeviceCount, 1)
    }

    func testFormattingPaybackCurrencyAndBurnRate() {
        speaking("en") {
            XCTAssertEqual(CostFormatting.formatPaybackMultiple(4.6), "4.6×")
            XCTAssertEqual(CostFormatting.formatPaybackMultiple(12.34), "12.3×")
            XCTAssertEqual(CostFormatting.formatPaybackMultiple(125.4), "125×")
            XCTAssertNil(CostFormatting.formatPaybackMultiple(nil))
            XCTAssertNil(CostFormatting.formatPaybackMultiple(0))
            XCTAssertNil(CostFormatting.formatPaybackMultiple(-1))

            XCTAssertEqual(CostFormatting.formatCurrency(18.4, currency: "USD"), "$18.40")
            XCTAssertEqual(CostFormatting.formatCurrency(125.12, currency: "CNY"), "¥125.12")
            XCTAssertEqual(CostFormatting.formatCurrency(2907.4, currency: "JPY"), "JP¥2,907")
            XCTAssertEqual(CostFormatting.formatMinorAmount(2000, currency: "USD"), "$20.00")

            let active = BurnRateSnapshot(tokensPerMinute: 38_200, outputTokensPerSecond: 64.2, idle: false, basis: "timed")
            let activeText = CostFormatting.formatBurnRate(active)
            XCTAssertEqual(activeText.headline, "38.2K tok/min")
            XCTAssertEqual(activeText.detail, "64.2 tok/s output")

            let idle = BurnRateSnapshot(tokensPerMinute: 0, outputTokensPerSecond: 0, idle: true, basis: "idle")
            let idleText = CostFormatting.formatBurnRate(idle)
            XCTAssertEqual(idleText.headline, "Idle")
            XCTAssertNil(idleText.detail)
        }
    }

    func testCurrencyPersistenceAndNetworkFetchFlow() async throws {
        let suite = "CostAndExportTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        actor RequestLog {
            var paths: [String] = []
            func record(_ path: String) { paths.append(path) }
        }
        let log = RequestLog()

        let stubFetch: CostAndExportModel.Fetch = { request in
            let url = try XCTUnwrap(request.url)
            let pathWithQuery = url.path + (url.query.map { "?\($0)" } ?? "")
            await log.record("\(request.httpMethod ?? "GET") \(pathWithQuery)")
            let ok = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!

            if url.path == "/api/cost" {
                let currency = URLComponents(url: url, resolvingAgainstBaseURL: false)?
                    .queryItems?.first(where: { $0.name == "currency" })?.value ?? "USD"
                let snapshot = CostFormatting.demoCostSnapshot(currency: currency, subscriptions: CostFormatting.demoSubscriptions().entries)
                return (try JSONEncoder().encode(snapshot), ok)
            }
            if url.path == "/api/subscriptions" {
                if request.httpMethod == "POST", let body = request.httpBody {
                    XCTAssertTrue(request.isSigned)
                    return (body, ok)
                }
                return (try JSONEncoder().encode(CostFormatting.demoSubscriptions()), ok)
            }
            if url.path == "/api/fleet/summary" {
                return (try JSONEncoder().encode(CostFormatting.demoFleetSummary(multiMachine: true)), ok)
            }
            let notFound = HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil)!
            return (Data(), notFound)
        }

        let model = CostAndExportModel(
            baseURL: URL(string: "http://127.0.0.1:4317")!,
            defaults: defaults,
            isDemo: false,
            fetch: stubFetch
        )
        XCTAssertEqual(model.currency, "USD")

        await model.refreshAll()
        XCTAssertTrue(model.serviceAvailable)
        XCTAssertEqual(model.cost?.currency, "USD")
        XCTAssertEqual(model.fleet?.devices.count, 2)
        XCTAssertEqual(model.subscriptions.entries.count, 0)
        XCTAssertEqual(model.inferredSubscriptions.count, 2)

        // Switching currency persists preference and re-fetches with ?currency=CNY.
        model.setCurrency("CNY")
        XCTAssertEqual(defaults.string(forKey: CostAndExportModel.currencyPreferenceKey), "CNY")
        await model.refreshCost()
        XCTAssertEqual(model.cost?.currency, "CNY")
        XCTAssertEqual(model.cost?.currencySymbol, "¥")

        // A new model reads the persisted currency back from UserDefaults.
        let restored = CostAndExportModel(
            baseURL: URL(string: "http://127.0.0.1:4317")!,
            defaults: defaults,
            isDemo: false,
            fetch: stubFetch
        )
        XCTAssertEqual(restored.currency, "CNY")

        // Saving subscriptions filters out auto-detected entries and only POSTs manual ones.
        let saved = await model.saveSubscriptions([
            SubscriptionEntry(provider: "claude", label: "Claude Pro", currency: "USD", amountMinor: 2000, source: "manual"),
            SubscriptionEntry(provider: "codex", label: "Plus", currency: "USD", amountMinor: 2000, source: "auto"),
        ])
        XCTAssertTrue(saved)
        XCTAssertEqual(model.subscriptions.entries.count, 1)
        XCTAssertEqual(model.subscriptions.entries.first?.provider, "claude")

        let recorded = await log.paths
        XCTAssertTrue(recorded.contains("GET /api/cost?currency=CNY"))
        XCTAssertTrue(recorded.contains("POST /api/subscriptions"))
    }

    func testRefusedPlanCostsSayWhyInTheLanguageOfTheApp() async throws {
        let suite = "CostAndExportTests.refused.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        let language = UserDefaults.standard.string(forKey: AppLanguage.preferenceKey)
        defer {
            defaults.removePersistentDomain(forName: suite)
            UserDefaults.standard.set(language, forKey: AppLanguage.preferenceKey)
        }
        UserDefaults.standard.set("fr", forKey: AppLanguage.preferenceKey)
        let words = "The local collector belongs to another user of this Mac or to another home folder. Nothing was changed. Quit BurnRings there, then try again."
        let model = CostAndExportModel(
            baseURL: URL(string: "http://127.0.0.1:4317")!,
            defaults: defaults,
            isDemo: false,
            fetch: { request in
                let response = HTTPURLResponse(url: request.url!, statusCode: 403, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"error":"\#(words)","message":"\#(words)"}"#.utf8), response)
            }
        )
        let saved = await model.saveSubscriptions([])
        XCTAssertFalse(saved)
        XCTAssertEqual(model.subscriptionError, try XCTUnwrap(frenchWords[words]))
    }

    func testGracefulFallbackWhenCollectorReturns404() async {
        let suite = "CostAndExportTests.404.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let model = CostAndExportModel(
            baseURL: URL(string: "http://127.0.0.1:4317")!,
            defaults: defaults,
            isDemo: false,
            fetch: { request in
                let response = HTTPURLResponse(url: request.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!
                return (Data(), response)
            }
        )
        await model.refreshAll()
        XCTAssertFalse(model.serviceAvailable)
        XCTAssertNil(model.cost)
        XCTAssertNil(model.fleet)
    }

    func testDemoModelProvidesRichValueAndLivePaybackUpdates() async throws {
        let suite = "CostAndExportTests.Demo.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let standard = UserDefaults.standard
        let beforeLanguage = standard.string(forKey: AppLanguage.preferenceKey)
        defer { standard.set(beforeLanguage, forKey: AppLanguage.preferenceKey) }
        standard.set("en", forKey: AppLanguage.preferenceKey)

        let model = CostAndExportModel(defaults: defaults, isDemo: true, demoMultiMachine: true)
        XCTAssertEqual(model.cost?.today.apiEquivalentDisplay, "$18.40")
        XCTAssertEqual(model.cost?.today.netCacheSavingsDisplay, "$9.60")
        XCTAssertEqual(CostFormatting.formatPaybackMultiple(model.cost?.payback.valueMultiple), "4.6×")
        XCTAssertEqual(model.cost?.payback.autoDetectedCount, 2)
        XCTAssertEqual(model.inferredSubscriptions.count, 2)
        XCTAssertEqual(model.fleet?.devices.count, 2)

        model.setCurrency("CNY")
        XCTAssertEqual(model.cost?.today.apiEquivalentDisplay, "¥125.12")

        // Demo CSV export contains UTF-8 BOM and expected columns.
        let csvData = try await model.fetchExportData(format: .snapshotCSV)
        let csvText = String(decoding: csvData, as: UTF8.self)
        XCTAssertTrue(csvText.hasPrefix("\u{FEFF}"))
        XCTAssertTrue(csvText.contains("provider,today_usd"))

        // Overriding Codex manually in demo mode keeps Claude auto-detected and recalculates payback live ($552 / ($40 + $100) = 3.9×).
        let ok = await model.saveSubscriptions([
            SubscriptionEntry(provider: "codex", label: "ChatGPT Pro", currency: "USD", amountMinor: 4000, source: "manual"),
        ])
        XCTAssertTrue(ok)
        XCTAssertEqual(model.cost?.payback.autoDetectedCount, 1)
        XCTAssertEqual(model.inferredSubscriptions.map(\.provider), ["claude"])
        XCTAssertEqual(CostFormatting.formatPaybackMultiple(model.cost?.payback.valueMultiple), "3.9×")
    }

    func testNewLocalCLISourcesCountTokensFromLocalLogsAndMapBrandAssets() throws {
        for id in ["opencode-local", "gemini-cli", "qwen-code", "command-code"] {
            let json = ##"{"id": "\##(id)", "name": "\##(id)", "shortName": "X", "accent": "#fff", "state": "ready", "sourceKind": "cli", "windows": []}"##
            let provider = try JSONDecoder().decode(UsageProvider.self, from: Data(json.utf8))
            XCTAssertTrue(countsTokensFromLocalLogs(provider), id)
        }

        let expectedBrands: [String: String] = [
            "zai": "zai",
            "minimax": "minimax",
            "volcengine": "volcengine",
            "alibaba": "alibaba",
            "relay": "relay",
            "opencode-local": "opencode",
            "gemini-cli": "gemini",
            "qwen-code": "qwen",
            "command-code": "commandcode",
            "zai--work": "zai",
        ]
        for (providerID, asset) in expectedBrands {
            XCTAssertEqual(BrandAssets.assetName(for: providerID), asset, providerID)
        }
    }

    func testDecodesCatalogPresetsAndFallsBackToOfficialVendorCatalog() async throws {
        let payloadJSON = """
        {
          "version": 1,
          "entries": [],
          "catalogPresets": {
            "codex": [
              { "id": "codex-pro-lite", "label": "Pro Lite", "currency": "USD", "amountMinor": 10000, "interval": "month" },
              { "id": "broken-preset" }
            ],
            "kimi": [
              { "id": "kimi-max", "label": "Kimi Max", "currency": "CNY", "amountMinor": 69900, "interval": "month" }
            ]
          }
        }
        """
        let decoded = try JSONDecoder().decode(SubscriptionsPayload.self, from: Data(payloadJSON.utf8))
        XCTAssertEqual(decoded.catalogPresets?["codex"]?.count, 1)
        XCTAssertEqual(decoded.catalogPresets?["codex"]?.first?.label, "Pro Lite")
        XCTAssertEqual(decoded.catalogPresets?["codex"]?.first?.amountMinor, 10000)
        XCTAssertEqual(decoded.catalogPresets?["kimi"]?.first?.amountInputText, "699")
        speaking("en") {
            XCTAssertEqual(decoded.catalogPresets?["codex"]?.first?.compactPriceDisplay, "$100/mo")
            XCTAssertEqual(decoded.catalogPresets?["kimi"]?.first?.compactPriceDisplay, "¥699/mo")
        }

        // Built-in fallback catalog covers all 11 official vendors.
        for vendor in ["codex", "claude", "antigravity", "kimi", "github-copilot", "grok", "zai", "minimax", "opencode-go", "volcengine", "alibaba"] {
            XCTAssertFalse(CostFormatting.officialPlanPresets[vendor, default: []].isEmpty, vendor)
        }
        XCTAssertEqual(CostFormatting.officialPlanPresets["codex"]?.map(\.amountMinor), [800, 2000, 3000, 10000, 20000])
        XCTAssertEqual(CostFormatting.officialPlanPresets["claude"]?.map(\.amountMinor), [2000, 3000, 10000, 20000])
        XCTAssertEqual(CostFormatting.officialPlanPresets["antigravity"]?.map(\.amountMinor), [2000, 10000, 25000])
        XCTAssertEqual(CostFormatting.officialPlanPresets["kimi"]?.map(\.amountMinor), [4900, 9900, 19900, 39900, 69900])

        // Model prefers remote catalogPresets and preserves them across POST saves, falling back for unmentioned vendors.
        let suite = "CostAndExportTests.Presets.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let model = CostAndExportModel(
            baseURL: URL(string: "http://127.0.0.1:4317")!,
            defaults: defaults,
            isDemo: false,
            fetch: { request in
                let ok = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
                if request.url?.path == "/api/subscriptions" {
                    if request.httpMethod == "POST", let body = request.httpBody {
                        return (body, ok)
                    }
                    return (Data(payloadJSON.utf8), ok)
                }
                if request.url?.path == "/api/cost" {
                    let snapshot = CostFormatting.demoCostSnapshot(currency: "USD", subscriptions: [])
                    return (try JSONEncoder().encode(snapshot), ok)
                }
                return (Data(), HTTPURLResponse(url: request.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!)
            }
        )
        await model.refreshSubscriptions()
        XCTAssertEqual(model.presets(for: "codex").map(\.id), ["codex-pro-lite"])
        XCTAssertEqual(model.presets(for: "claude").map(\.amountMinor), [2000, 3000, 10000, 20000])

        let saved = await model.saveSubscriptions([
            SubscriptionEntry(provider: "codex", label: "Pro Lite", currency: "USD", amountMinor: 10000, source: "manual"),
        ])
        XCTAssertTrue(saved)
        // Remote catalogPresets remain available even when POST /api/subscriptions echoes only entries.
        XCTAssertEqual(model.presets(for: "codex").map(\.id), ["codex-pro-lite"])

        // Preset matching highlights exact match and clears on manual discount tweaks.
        let proLite = try XCTUnwrap(CostFormatting.officialPlanPresets["codex"]?.first { $0.id == "codex-pro-lite" })
        XCTAssertTrue(PlanCostsSheet.matchesPreset(proLite, label: "Pro Lite", amountText: "100", currency: "USD", interval: "month"))
        XCTAssertFalse(PlanCostsSheet.matchesPreset(proLite, label: "Pro Lite", amountText: "80", currency: "USD", interval: "month"))
        XCTAssertFalse(PlanCostsSheet.matchesPreset(proLite, label: "Pro Lite", amountText: "100", currency: "CNY", interval: "month"))
    }

    func testProviderCostLookupAndQuotaOnlyExclusion() throws {
        XCTAssertEqual(normalizeLimitProvider("codex--remote"), "codex")
        XCTAssertEqual(normalizeLimitProvider("claude-code"), "claude")
        XCTAssertEqual(normalizeLimitProvider("kimi-code--work"), "kimi")

        let snapshot = CostFormatting.demoCostSnapshot(currency: "USD", subscriptions: [])
        XCTAssertEqual(snapshot.providerCost(for: "claude")?.todayUsd ?? 0, 9.80, accuracy: 0.001)
        XCTAssertEqual(snapshot.providerCost(for: "claude--demo")?.todayUsd ?? 0, 9.80, accuracy: 0.001)
        // When normalized fallback is disabled (e.g. a remote snapshot with no local logs), do not attribute local spend.
        XCTAssertNil(snapshot.providerCost(for: "claude--remote", allowNormalizedFallback: false))

        let loggedJSON = """
        {"id": "claude", "name": "Claude Code", "shortName": "CL", "accent": "#d97757", "state": "ready", "sourceKind": "cli", "windows": [],
         "tokenUsage": {"basis": "session_logs", "periodId": "today", "totalTokens": 500000}}
        """
        let remoteJSON = """
        {"id": "codex--remote", "name": "Codex · Remote", "shortName": "CX", "accent": "#7095FE", "state": "ready", "sourceKind": "remote_snapshot", "windows": []}
        """
        let quotaOnlyJSON = """
        {"id": "grok", "name": "Grok", "shortName": "GK", "accent": "#8E8E93", "state": "ready", "sourceKind": "local_cache", "windows": []}
        """
        let authErrorJSON = """
        {"id": "kimi", "name": "Kimi Code", "shortName": "KM", "accent": "#1783FF", "state": "auth_error", "sourceKind": "cli", "windows": []}
        """
        let plans = try [loggedJSON, remoteJSON, quotaOnlyJSON, authErrorJSON].map {
            try JSONDecoder().decode(UsageProvider.self, from: Data($0.utf8))
        }
        let excluded = quotaOnlyExcludedFromTokenSpend(plans: plans)
        XCTAssertEqual(excluded.map(\.id), ["codex--remote", "grok"])

        // When viewing all linked devices, synced remote cards backed by active synced sources are included.
        let excludedAllDevices = quotaOnlyExcludedFromTokenSpend(
            plans: plans,
            includeSyncedLogs: true,
            activeSyncedSources: ["codex"]
        )
        XCTAssertEqual(excludedAllDevices.map(\.id), ["grok"])
    }

    func testPaybackSummaryDecodesRolling30dAndSwitchesBetweenAllDevicesAndLocal() throws {
        let json = """
        {
          "scope": "all_devices_rolling_30d",
          "windowDays": 30,
          "windowFrom": "2026-12-03",
          "windowTo": "2027-01-01",
          "includesCloudDevices": true,
          "deviceCount": 2,
          "monthlyPaidUsd": 100.0,
          "monthlyUsageUsd": 640.0,
          "valueMultiple": 6.4,
          "positiveRoi": true,
          "byProvider": [
            {"provider": "codex", "monthlyPaidUsd": 100.0, "usageCostUsd": 640.0, "valueMultiple": 6.4, "positiveRoi": true}
          ],
          "local": {
            "scope": "local_rolling_30d",
            "windowDays": 30,
            "windowFrom": "2026-12-03",
            "windowTo": "2027-01-01",
            "monthlyPaidUsd": 100.0,
            "monthlyUsageUsd": 180.0,
            "valueMultiple": 1.8,
            "positiveRoi": true,
            "byProvider": [
              {"provider": "codex", "monthlyPaidUsd": 100.0, "usageCostUsd": 180.0, "valueMultiple": 1.8, "positiveRoi": true}
            ]
          }
        }
        """
        let payback = try JSONDecoder().decode(PaybackSummary.self, from: Data(json.utf8))
        XCTAssertTrue(payback.isRolling30d)
        XCTAssertEqual(payback.includesCloudDevices, true)
        XCTAssertEqual(payback.deviceCount, 2)
        XCTAssertEqual(payback.resolved(allDevices: true).valueMultiple ?? 0, 6.4, accuracy: 0.001)
        let localOnly = payback.resolved(allDevices: false)
        XCTAssertEqual(localOnly.scope, "local_rolling_30d")
        XCTAssertEqual(localOnly.includesCloudDevices, false)
        XCTAssertEqual(localOnly.valueMultiple ?? 0, 1.8, accuracy: 0.001)
        XCTAssertEqual(localOnly.monthlyUsageUsd, 180.0, accuracy: 0.001)
    }
}
