import AppKit
import Foundation
import SwiftUI
import UniformTypeIdentifiers

// Mirrors collector/subscriptions.mjs `normalizeLimitProvider` so client/tool
// aliases and multi-account suffixes roll up cleanly to their billing provider.
func normalizeLimitProvider(_ clientId: String) -> String {
    let trimmed = clientId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !trimmed.isEmpty else { return "" }
    let base = accountBaseID(trimmed).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !base.isEmpty else { return "" }
    let aliases: [String: String] = [
        "droid": "factory",
        "zcode": "zai",
        "qodercn": "qoder",
        "dsh": "deepseek",
        "mcode": "minimax",
        "claude-code": "claude",
        "claude-fable": "claude",
        "kimi-code": "kimi",
        "openai-codex": "codex",
        "opencode-local": "opencode",
    ]
    return aliases[base] ?? base
}

// MARK: - Backend Contract Models

struct CostPeriodMetrics: Codable, Equatable, Sendable {
    let apiEquivalentUsd: Double
    let apiEquivalentDisplay: String
    let grossCacheSavingsUsd: Double
    let netCacheSavingsUsd: Double
    let netCacheSavingsDisplay: String
    let cacheHitRate: Double?
    let totalTokens: Double

    init(
        apiEquivalentUsd: Double,
        apiEquivalentDisplay: String,
        grossCacheSavingsUsd: Double,
        netCacheSavingsUsd: Double,
        netCacheSavingsDisplay: String,
        cacheHitRate: Double?,
        totalTokens: Double
    ) {
        self.apiEquivalentUsd = apiEquivalentUsd
        self.apiEquivalentDisplay = apiEquivalentDisplay
        self.grossCacheSavingsUsd = grossCacheSavingsUsd
        self.netCacheSavingsUsd = netCacheSavingsUsd
        self.netCacheSavingsDisplay = netCacheSavingsDisplay
        self.cacheHitRate = cacheHitRate
        self.totalTokens = totalTokens
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        apiEquivalentUsd = (try? container.decodeIfPresent(Double.self, forKey: .apiEquivalentUsd)) ?? 0
        apiEquivalentDisplay = (try? container.decodeIfPresent(String.self, forKey: .apiEquivalentDisplay)) ?? "—"
        grossCacheSavingsUsd = (try? container.decodeIfPresent(Double.self, forKey: .grossCacheSavingsUsd)) ?? 0
        netCacheSavingsUsd = (try? container.decodeIfPresent(Double.self, forKey: .netCacheSavingsUsd)) ?? 0
        netCacheSavingsDisplay = (try? container.decodeIfPresent(String.self, forKey: .netCacheSavingsDisplay)) ?? "—"
        cacheHitRate = try? container.decodeIfPresent(Double.self, forKey: .cacheHitRate)
        totalTokens = (try? container.decodeIfPresent(Double.self, forKey: .totalTokens)) ?? 0
    }
}

struct ProviderCostEntry: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let todayUsd: Double
    let weeklyUsd: Double
    let todayCacheSavingsUsd: Double
    let weeklyCacheSavingsUsd: Double
    let cacheHitRate: Double?

    init(
        id: String,
        todayUsd: Double,
        weeklyUsd: Double,
        todayCacheSavingsUsd: Double,
        weeklyCacheSavingsUsd: Double,
        cacheHitRate: Double?
    ) {
        self.id = id
        self.todayUsd = todayUsd
        self.weeklyUsd = weeklyUsd
        self.todayCacheSavingsUsd = todayCacheSavingsUsd
        self.weeklyCacheSavingsUsd = weeklyCacheSavingsUsd
        self.cacheHitRate = cacheHitRate
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        todayUsd = (try? container.decodeIfPresent(Double.self, forKey: .todayUsd)) ?? 0
        weeklyUsd = (try? container.decodeIfPresent(Double.self, forKey: .weeklyUsd)) ?? 0
        todayCacheSavingsUsd = (try? container.decodeIfPresent(Double.self, forKey: .todayCacheSavingsUsd)) ?? 0
        weeklyCacheSavingsUsd = (try? container.decodeIfPresent(Double.self, forKey: .weeklyCacheSavingsUsd)) ?? 0
        cacheHitRate = try? container.decodeIfPresent(Double.self, forKey: .cacheHitRate)
    }
}

struct ProviderPaybackEntry: Codable, Equatable, Identifiable, Sendable {
    var id: String { provider }
    let provider: String
    let monthlyPaidUsd: Double
    let usageCostUsd: Double
    let valueMultiple: Double?
    let positiveRoi: Bool

    init(
        provider: String,
        monthlyPaidUsd: Double,
        usageCostUsd: Double,
        valueMultiple: Double?,
        positiveRoi: Bool
    ) {
        self.provider = provider
        self.monthlyPaidUsd = monthlyPaidUsd
        self.usageCostUsd = usageCostUsd
        self.valueMultiple = valueMultiple
        self.positiveRoi = positiveRoi
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        provider = try container.decode(String.self, forKey: .provider)
        monthlyPaidUsd = (try? container.decodeIfPresent(Double.self, forKey: .monthlyPaidUsd)) ?? 0
        usageCostUsd = (try? container.decodeIfPresent(Double.self, forKey: .usageCostUsd)) ?? 0
        valueMultiple = try? container.decodeIfPresent(Double.self, forKey: .valueMultiple)
        positiveRoi = (try? container.decodeIfPresent(Bool.self, forKey: .positiveRoi)) ?? false
    }
}

struct LocalPaybackSnapshot: Codable, Equatable, Sendable {
    let scope: String?
    let windowDays: Int?
    let windowFrom: String?
    let windowTo: String?
    let monthlyPaidUsd: Double
    let monthlyUsageUsd: Double
    let valueMultiple: Double?
    let positiveRoi: Bool
    let byProvider: [ProviderPaybackEntry]
    let autoDetectedCount: Int?
    let inferredEntries: [SubscriptionEntry]?

    init(
        scope: String? = nil,
        windowDays: Int? = nil,
        windowFrom: String? = nil,
        windowTo: String? = nil,
        monthlyPaidUsd: Double,
        monthlyUsageUsd: Double,
        valueMultiple: Double?,
        positiveRoi: Bool,
        byProvider: [ProviderPaybackEntry],
        autoDetectedCount: Int? = nil,
        inferredEntries: [SubscriptionEntry]? = nil
    ) {
        self.scope = scope
        self.windowDays = windowDays
        self.windowFrom = windowFrom
        self.windowTo = windowTo
        self.monthlyPaidUsd = monthlyPaidUsd
        self.monthlyUsageUsd = monthlyUsageUsd
        self.valueMultiple = valueMultiple
        self.positiveRoi = positiveRoi
        self.byProvider = byProvider
        self.autoDetectedCount = autoDetectedCount
        self.inferredEntries = inferredEntries
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        scope = try? container.decodeIfPresent(String.self, forKey: .scope)
        windowDays = try? container.decodeIfPresent(Int.self, forKey: .windowDays)
        windowFrom = try? container.decodeIfPresent(String.self, forKey: .windowFrom)
        windowTo = try? container.decodeIfPresent(String.self, forKey: .windowTo)
        monthlyPaidUsd = (try? container.decodeIfPresent(Double.self, forKey: .monthlyPaidUsd)) ?? 0
        monthlyUsageUsd = (try? container.decodeIfPresent(Double.self, forKey: .monthlyUsageUsd)) ?? 0
        valueMultiple = try? container.decodeIfPresent(Double.self, forKey: .valueMultiple)
        positiveRoi = (try? container.decodeIfPresent(Bool.self, forKey: .positiveRoi)) ?? false
        byProvider = (try? container.decodeIfPresent([ProviderPaybackEntry].self, forKey: .byProvider)) ?? []
        autoDetectedCount = try? container.decodeIfPresent(Int.self, forKey: .autoDetectedCount)
        if let decodedInferred = try? container.decodeIfPresent([LossyDecodable<SubscriptionEntry>].self, forKey: .inferredEntries) {
            inferredEntries = decodedInferred.compactMap(\.value)
        } else {
            inferredEntries = nil
        }
    }
}

struct PaybackSummary: Codable, Equatable, Sendable {
    let scope: String?
    let windowDays: Int?
    let windowFrom: String?
    let windowTo: String?
    let includesCloudDevices: Bool?
    let deviceCount: Int?
    let monthlyPaidUsd: Double
    let monthlyUsageUsd: Double
    let valueMultiple: Double?
    let positiveRoi: Bool
    let byProvider: [ProviderPaybackEntry]
    let autoDetectedCount: Int?
    let inferredEntries: [SubscriptionEntry]?
    let local: LocalPaybackSnapshot?

    init(
        scope: String? = nil,
        windowDays: Int? = nil,
        windowFrom: String? = nil,
        windowTo: String? = nil,
        includesCloudDevices: Bool? = nil,
        deviceCount: Int? = nil,
        monthlyPaidUsd: Double,
        monthlyUsageUsd: Double,
        valueMultiple: Double?,
        positiveRoi: Bool,
        byProvider: [ProviderPaybackEntry],
        autoDetectedCount: Int? = nil,
        inferredEntries: [SubscriptionEntry]? = nil,
        local: LocalPaybackSnapshot? = nil
    ) {
        self.scope = scope
        self.windowDays = windowDays
        self.windowFrom = windowFrom
        self.windowTo = windowTo
        self.includesCloudDevices = includesCloudDevices
        self.deviceCount = deviceCount
        self.monthlyPaidUsd = monthlyPaidUsd
        self.monthlyUsageUsd = monthlyUsageUsd
        self.valueMultiple = valueMultiple
        self.positiveRoi = positiveRoi
        self.byProvider = byProvider
        self.autoDetectedCount = autoDetectedCount
        self.inferredEntries = inferredEntries
        self.local = local
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        scope = try? container.decodeIfPresent(String.self, forKey: .scope)
        windowDays = try? container.decodeIfPresent(Int.self, forKey: .windowDays)
        windowFrom = try? container.decodeIfPresent(String.self, forKey: .windowFrom)
        windowTo = try? container.decodeIfPresent(String.self, forKey: .windowTo)
        includesCloudDevices = try? container.decodeIfPresent(Bool.self, forKey: .includesCloudDevices)
        deviceCount = try? container.decodeIfPresent(Int.self, forKey: .deviceCount)
        monthlyPaidUsd = (try? container.decodeIfPresent(Double.self, forKey: .monthlyPaidUsd)) ?? 0
        monthlyUsageUsd = (try? container.decodeIfPresent(Double.self, forKey: .monthlyUsageUsd)) ?? 0
        valueMultiple = try? container.decodeIfPresent(Double.self, forKey: .valueMultiple)
        positiveRoi = (try? container.decodeIfPresent(Bool.self, forKey: .positiveRoi)) ?? false
        byProvider = (try? container.decodeIfPresent([ProviderPaybackEntry].self, forKey: .byProvider)) ?? []
        autoDetectedCount = try? container.decodeIfPresent(Int.self, forKey: .autoDetectedCount)
        if let decodedInferred = try? container.decodeIfPresent([LossyDecodable<SubscriptionEntry>].self, forKey: .inferredEntries) {
            inferredEntries = decodedInferred.compactMap(\.value)
        } else {
            inferredEntries = nil
        }
        local = try? container.decodeIfPresent(LocalPaybackSnapshot.self, forKey: .local)
    }

    var isRolling30d: Bool {
        if let windowDays { return windowDays == 30 }
        if let scope { return scope.contains("rolling_30d") }
        return true
    }

    func resolved(allDevices: Bool) -> PaybackSummary {
        guard !allDevices, let local else { return self }
        return PaybackSummary(
            scope: local.scope,
            windowDays: local.windowDays,
            windowFrom: local.windowFrom,
            windowTo: local.windowTo,
            includesCloudDevices: false,
            deviceCount: 1,
            monthlyPaidUsd: local.monthlyPaidUsd,
            monthlyUsageUsd: local.monthlyUsageUsd,
            valueMultiple: local.valueMultiple,
            positiveRoi: local.positiveRoi,
            byProvider: local.byProvider,
            autoDetectedCount: local.autoDetectedCount,
            inferredEntries: local.inferredEntries,
            local: nil
        )
    }
}

struct BurnRateSnapshot: Codable, Equatable, Sendable {
    let tokensPerMinute: Double
    let outputTokensPerSecond: Double
    let idle: Bool
    let basis: String

    init(tokensPerMinute: Double, outputTokensPerSecond: Double, idle: Bool, basis: String) {
        self.tokensPerMinute = tokensPerMinute
        self.outputTokensPerSecond = outputTokensPerSecond
        self.idle = idle
        self.basis = basis
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        tokensPerMinute = (try? container.decodeIfPresent(Double.self, forKey: .tokensPerMinute)) ?? 0
        outputTokensPerSecond = (try? container.decodeIfPresent(Double.self, forKey: .outputTokensPerSecond)) ?? 0
        idle = (try? container.decodeIfPresent(Bool.self, forKey: .idle)) ?? true
        basis = (try? container.decodeIfPresent(String.self, forKey: .basis)) ?? "idle"
    }
}

struct CostSummarySnapshot: Codable, Equatable, Sendable {
    let generatedAt: String
    let currency: String
    let currencySymbol: String
    let rate: Double
    let ratesSource: String
    let supportedCurrencies: [String]
    let today: CostPeriodMetrics
    let weekly: CostPeriodMetrics
    let providers: [ProviderCostEntry]
    let payback: PaybackSummary
    let burnRate: BurnRateSnapshot
    let allDevices: AllDevicesUsage?

    init(
        generatedAt: String,
        currency: String,
        currencySymbol: String,
        rate: Double,
        ratesSource: String,
        supportedCurrencies: [String],
        today: CostPeriodMetrics,
        weekly: CostPeriodMetrics,
        providers: [ProviderCostEntry],
        payback: PaybackSummary,
        burnRate: BurnRateSnapshot,
        allDevices: AllDevicesUsage? = nil
    ) {
        self.generatedAt = generatedAt
        self.currency = currency
        self.currencySymbol = currencySymbol
        self.rate = rate
        self.ratesSource = ratesSource
        self.supportedCurrencies = supportedCurrencies
        self.today = today
        self.weekly = weekly
        self.providers = providers
        self.payback = payback
        self.burnRate = burnRate
        self.allDevices = allDevices
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        generatedAt = (try? container.decodeIfPresent(String.self, forKey: .generatedAt)) ?? ""
        let rawCurrency = (try? container.decodeIfPresent(String.self, forKey: .currency)) ?? "USD"
        currency = CostFormatting.normalizeCurrency(rawCurrency)
        currencySymbol = (try? container.decodeIfPresent(String.self, forKey: .currencySymbol))
            ?? CostFormatting.currencySymbol(for: currency)
        rate = (try? container.decodeIfPresent(Double.self, forKey: .rate)) ?? 1
        ratesSource = (try? container.decodeIfPresent(String.self, forKey: .ratesSource)) ?? "floor"
        let decodedCurrencies = (try? container.decodeIfPresent([String].self, forKey: .supportedCurrencies)) ?? []
        supportedCurrencies = decodedCurrencies.isEmpty ? CostFormatting.supportedCurrencies : decodedCurrencies
        today = try container.decode(CostPeriodMetrics.self, forKey: .today)
        weekly = try container.decode(CostPeriodMetrics.self, forKey: .weekly)
        providers = (try? container.decodeIfPresent([ProviderCostEntry].self, forKey: .providers)) ?? []
        payback = (try? container.decodeIfPresent(PaybackSummary.self, forKey: .payback))
            ?? PaybackSummary(monthlyPaidUsd: 0, monthlyUsageUsd: 0, valueMultiple: nil, positiveRoi: false, byProvider: [])
        burnRate = (try? container.decodeIfPresent(BurnRateSnapshot.self, forKey: .burnRate))
            ?? BurnRateSnapshot(tokensPerMinute: 0, outputTokensPerSecond: 0, idle: true, basis: "idle")
        allDevices = try? container.decodeIfPresent(AllDevicesUsage.self, forKey: .allDevices)
    }

    // Finds the matching cost entry for a plan card: prefers an exact provider ID
    // match, and optionally falls back to the normalized billing provider ID.
    func providerCost(for providerID: String, allowNormalizedFallback: Bool = true) -> ProviderCostEntry? {
        let trimmed = providerID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let exact = providers.first(where: { $0.id == trimmed || $0.id.caseInsensitiveCompare(trimmed) == .orderedSame }) {
            return exact
        }
        guard allowNormalizedFallback else { return nil }
        let normalized = normalizeLimitProvider(trimmed)
        guard !normalized.isEmpty else { return nil }
        return providers.first(where: { normalizeLimitProvider($0.id) == normalized })
    }
}

struct SubscriptionPeriod: Codable, Equatable, Sendable {
    let startDate: String
    let endDate: String?
    let amountMinor: Int
    let currency: String
    let interval: String
    let intervalCount: Int
}

struct SubscriptionTopUp: Codable, Equatable, Sendable {
    let date: String
    let amountMinor: Int
    let currency: String
    let creditAmountMinor: Int?
    let creditCurrency: String?
}

// Dual-compatible subscription entry: decodes both the flat API contract shape
// (`amountMinor`, `interval`, `startDate`, `active`) and the collector's
// `periods` ledger shape, and encodes both so either route validates cleanly.
struct SubscriptionEntry: Codable, Equatable, Identifiable, Sendable {
    var id: String
    var provider: String
    var label: String
    var kind: String
    var currency: String
    var amountMinor: Int
    var interval: String
    var intervalCount: Int
    var startDate: String
    var active: Bool
    var topUps: [SubscriptionTopUp]?
    var source: String?

    var isAutoDetected: Bool { source == "auto" }

    init(
        id: String = "sub-\(UUID().uuidString.prefix(8).lowercased())",
        provider: String,
        label: String,
        kind: String = "subscription",
        currency: String = "USD",
        amountMinor: Int,
        interval: String = "month",
        intervalCount: Int = 1,
        startDate: String = CostFormatting.todayISODate(),
        active: Bool = true,
        topUps: [SubscriptionTopUp]? = nil,
        source: String? = nil
    ) {
        self.id = id
        self.provider = provider
        self.label = label
        self.kind = kind
        self.currency = CostFormatting.normalizeCurrency(currency)
        self.amountMinor = max(0, amountMinor)
        self.interval = interval == "year" ? "year" : "month"
        self.intervalCount = max(1, intervalCount)
        self.startDate = startDate
        self.active = active
        self.topUps = topUps
        self.source = source
    }

    private enum CodingKeys: String, CodingKey {
        case id, provider, label, kind, currency, amountMinor, interval, intervalCount, startDate, active, periods, topUps, source
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        provider = try container.decode(String.self, forKey: .provider)
        label = (try? container.decodeIfPresent(String.self, forKey: .label)) ?? ""
        kind = (try? container.decodeIfPresent(String.self, forKey: .kind)) ?? "subscription"
        let rawCurrency = (try? container.decodeIfPresent(String.self, forKey: .currency)) ?? "USD"
        let periods = (try? container.decodeIfPresent([SubscriptionPeriod].self, forKey: .periods)) ?? []
        topUps = try? container.decodeIfPresent([SubscriptionTopUp].self, forKey: .topUps)
        source = try? container.decodeIfPresent(String.self, forKey: .source)
        let latestPeriod = periods.last

        if let flatAmount = try? container.decodeIfPresent(Int.self, forKey: .amountMinor) {
            amountMinor = max(0, flatAmount)
            currency = CostFormatting.normalizeCurrency(rawCurrency)
            let rawInterval = (try? container.decodeIfPresent(String.self, forKey: .interval)) ?? latestPeriod?.interval ?? "month"
            interval = rawInterval == "year" ? "year" : "month"
            intervalCount = max(1, (try? container.decodeIfPresent(Int.self, forKey: .intervalCount)) ?? latestPeriod?.intervalCount ?? 1)
            startDate = (try? container.decodeIfPresent(String.self, forKey: .startDate)) ?? latestPeriod?.startDate ?? CostFormatting.todayISODate()
            active = (try? container.decodeIfPresent(Bool.self, forKey: .active)) ?? (latestPeriod?.endDate == nil)
        } else if let period = latestPeriod {
            amountMinor = max(0, period.amountMinor)
            currency = CostFormatting.normalizeCurrency(period.currency)
            interval = period.interval == "year" ? "year" : "month"
            intervalCount = max(1, period.intervalCount)
            startDate = period.startDate
            active = (try? container.decodeIfPresent(Bool.self, forKey: .active)) ?? (period.endDate == nil)
        } else {
            amountMinor = 0
            currency = CostFormatting.normalizeCurrency(rawCurrency)
            interval = "month"
            intervalCount = 1
            startDate = CostFormatting.todayISODate()
            active = (try? container.decodeIfPresent(Bool.self, forKey: .active)) ?? true
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(provider, forKey: .provider)
        if !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            try container.encode(label, forKey: .label)
        }
        try container.encode(kind, forKey: .kind)
        try container.encode(currency, forKey: .currency)
        try container.encode(amountMinor, forKey: .amountMinor)
        try container.encode(interval, forKey: .interval)
        try container.encode(intervalCount, forKey: .intervalCount)
        try container.encode(startDate, forKey: .startDate)
        try container.encode(active, forKey: .active)
        try container.encodeIfPresent(source, forKey: .source)

        if kind == "subscription" {
            let today = CostFormatting.todayISODate()
            let endDate: String? = active ? nil : max(startDate, today)
            let period = SubscriptionPeriod(
                startDate: startDate,
                endDate: endDate,
                amountMinor: amountMinor,
                currency: currency,
                interval: interval,
                intervalCount: intervalCount
            )
            try container.encode([period], forKey: .periods)
        } else if kind == "topup" {
            try container.encode(topUps ?? [], forKey: .topUps)
        }
    }
}

struct OfficialPlanPreset: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let label: String
    let currency: String
    let amountMinor: Int
    let interval: String

    init(
        id: String,
        label: String,
        currency: String,
        amountMinor: Int,
        interval: String = "month"
    ) {
        self.id = id
        self.label = label
        self.currency = CostFormatting.normalizeCurrency(currency)
        self.amountMinor = max(0, amountMinor)
        self.interval = interval == "year" ? "year" : "month"
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        label = try container.decode(String.self, forKey: .label)
        let rawCurrency = (try? container.decodeIfPresent(String.self, forKey: .currency)) ?? "USD"
        currency = CostFormatting.normalizeCurrency(rawCurrency)
        amountMinor = max(0, try container.decode(Int.self, forKey: .amountMinor))
        let rawInterval = (try? container.decodeIfPresent(String.self, forKey: .interval)) ?? "month"
        interval = rawInterval == "year" ? "year" : "month"
    }

    var amountInputText: String {
        let major = Double(amountMinor) / 100.0
        if major.truncatingRemainder(dividingBy: 1) == 0 {
            return String(Int(major))
        }
        return String(format: "%.2f", major)
    }

    var compactPriceDisplay: String {
        let major = Double(amountMinor) / 100.0
        let symbol = CostFormatting.currencySymbol(for: currency)
        let number: String
        if major.truncatingRemainder(dividingBy: 1) == 0 {
            number = formatCompactNumber(major, minimumFractionDigits: 0, maximumFractionDigits: 0)
        } else {
            let decimals = CostFormatting.currencyDecimals(for: currency)
            number = formatCompactNumber(major, minimumFractionDigits: decimals, maximumFractionDigits: decimals)
        }
        let price = "\(symbol)\(number)"
        return interval == "year" ? tr("%@/yr", price) : tr("%@/mo", price)
    }
}

typealias SubscriptionsPayload = SubscriptionLedger

struct SubscriptionLedger: Codable, Equatable, Sendable {
    var version: Int
    var entries: [SubscriptionEntry]
    var inferredEntries: [SubscriptionEntry]?
    var catalogPresets: [String: [OfficialPlanPreset]]?

    init(
        version: Int = 1,
        entries: [SubscriptionEntry] = [],
        inferredEntries: [SubscriptionEntry]? = nil,
        catalogPresets: [String: [OfficialPlanPreset]]? = nil
    ) {
        self.version = version
        self.entries = entries
        self.inferredEntries = inferredEntries
        self.catalogPresets = catalogPresets
    }

    private enum CodingKeys: String, CodingKey {
        case version, entries, inferredEntries, catalogPresets
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        version = (try? container.decodeIfPresent(Int.self, forKey: .version)) ?? 1
        let decoded = (try? container.decodeIfPresent([LossyDecodable<SubscriptionEntry>].self, forKey: .entries)) ?? []
        entries = decoded.compactMap(\.value)
        if let decodedInferred = try? container.decodeIfPresent([LossyDecodable<SubscriptionEntry>].self, forKey: .inferredEntries) {
            inferredEntries = decodedInferred.compactMap(\.value)
        } else {
            inferredEntries = nil
        }
        if let decodedCatalog = try? container.decodeIfPresent([String: [LossyDecodable<OfficialPlanPreset>]].self, forKey: .catalogPresets) {
            let mapped = decodedCatalog.mapValues { $0.compactMap(\.value) }.filter { !$0.value.isEmpty }
            catalogPresets = mapped.isEmpty ? nil : mapped
        } else {
            catalogPresets = nil
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(version, forKey: .version)
        try container.encode(entries, forKey: .entries)
        try container.encodeIfPresent(inferredEntries, forKey: .inferredEntries)
        try container.encodeIfPresent(catalogPresets, forKey: .catalogPresets)
    }
}

struct FleetDeviceEntry: Codable, Equatable, Identifiable, Sendable {
    var id: String { deviceId }
    let deviceId: String
    let hostname: String
    let platform: String
    let stale: Bool
    let ageMs: Double
    let todayTokens: Double
    let todayCostUsd: Double

    init(
        deviceId: String,
        hostname: String,
        platform: String,
        stale: Bool,
        ageMs: Double,
        todayTokens: Double,
        todayCostUsd: Double
    ) {
        self.deviceId = deviceId
        self.hostname = hostname
        self.platform = platform
        self.stale = stale
        self.ageMs = ageMs
        self.todayTokens = todayTokens
        self.todayCostUsd = todayCostUsd
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        deviceId = try container.decode(String.self, forKey: .deviceId)
        hostname = (try? container.decodeIfPresent(String.self, forKey: .hostname)) ?? deviceId
        platform = (try? container.decodeIfPresent(String.self, forKey: .platform)) ?? "darwin"
        stale = (try? container.decodeIfPresent(Bool.self, forKey: .stale)) ?? false
        ageMs = (try? container.decodeIfPresent(Double.self, forKey: .ageMs)) ?? 0
        todayTokens = (try? container.decodeIfPresent(Double.self, forKey: .todayTokens)) ?? 0
        todayCostUsd = (try? container.decodeIfPresent(Double.self, forKey: .todayCostUsd)) ?? 0
    }
}

struct FleetTotals: Codable, Equatable, Sendable {
    let todayTokens: Double
    let monthTokens: Double
    let allTimeTokens: Double
    let deviceCount: Int
    let activeDeviceCount: Int

    init(todayTokens: Double, monthTokens: Double, allTimeTokens: Double, deviceCount: Int, activeDeviceCount: Int) {
        self.todayTokens = todayTokens
        self.monthTokens = monthTokens
        self.allTimeTokens = allTimeTokens
        self.deviceCount = deviceCount
        self.activeDeviceCount = activeDeviceCount
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        todayTokens = (try? container.decodeIfPresent(Double.self, forKey: .todayTokens)) ?? 0
        monthTokens = (try? container.decodeIfPresent(Double.self, forKey: .monthTokens)) ?? 0
        allTimeTokens = (try? container.decodeIfPresent(Double.self, forKey: .allTimeTokens)) ?? 0
        deviceCount = (try? container.decodeIfPresent(Int.self, forKey: .deviceCount)) ?? 0
        activeDeviceCount = (try? container.decodeIfPresent(Int.self, forKey: .activeDeviceCount)) ?? 0
    }
}

struct FleetSummarySnapshot: Codable, Equatable, Sendable {
    let generatedAt: String
    let devices: [FleetDeviceEntry]
    let fleet: FleetTotals
}

// MARK: - Export Formats

enum UsageExportFormat: String, CaseIterable, Identifiable, Sendable {
    case json = "json"
    case snapshotCSV = "snapshot-csv"
    case dailyCSV = "daily-csv"
    case dailyModelsCSV = "daily-models-csv"

    var id: String { rawValue }

    var defaultFileName: String {
        switch self {
        case .json: return "burnrings-export.json"
        case .snapshotCSV: return "burnrings-snapshot.csv"
        case .dailyCSV: return "burnrings-daily.csv"
        case .dailyModelsCSV: return "burnrings-daily-models.csv"
        }
    }

    var contentType: UTType {
        switch self {
        case .json: return .json
        case .snapshotCSV, .dailyCSV, .dailyModelsCSV: return .commaSeparatedText
        }
    }

    var menuTitle: String {
        switch self {
        case .json: return tr("Export JSON")
        case .snapshotCSV: return tr("Export Snapshot CSV")
        case .dailyCSV: return tr("Export Daily CSV")
        case .dailyModelsCSV: return tr("Export Daily Models CSV")
        }
    }
}

// MARK: - Provider Choices & Currency Formatting

struct PlanProviderOption: Identifiable, Hashable, Sendable {
    let id: String
    let title: String
    let defaultPlanLabel: String
    let accent: String
}

enum CostFormatting {
    static let primaryCurrencies: [String] = ["USD", "CNY", "JPY", "SGD"]

    static let allCurrencies: [String] = [
        "USD", "CNY", "JPY", "SGD",
        "HKD", "EUR", "GBP", "AUD", "BRL", "CAD", "CHF", "INR", "KRW", "TRY", "TWD",
    ]

    static var supportedCurrencies: [String] { allCurrencies }

    static let floorRates: [String: Double] = [
        "USD": 1.0,
        "CNY": 6.8,
        "JPY": 158.0,
        "HKD": 7.8,
        "EUR": 0.89,
        "GBP": 0.74,
        "AUD": 1.44,
        "BRL": 5.51,
        "CAD": 1.41,
        "CHF": 0.82,
        "INR": 93.62,
        "KRW": 1380.0,
        "SGD": 1.28,
        "TRY": 51.03,
        "TWD": 31.5,
    ]

    static let planProviderOptions: [PlanProviderOption] = [
        .init(id: "codex", title: "OpenAI Codex", defaultPlanLabel: "ChatGPT Plus", accent: "#7095FE"),
        .init(id: "claude", title: "Claude Code", defaultPlanLabel: "Claude Pro", accent: "#D97757"),
        .init(id: "kimi", title: "Kimi Code", defaultPlanLabel: "Kimi Membership", accent: "#1783FF"),
        .init(id: "antigravity", title: "Antigravity", defaultPlanLabel: "Google AI Pro", accent: "#3186FF"),
        .init(id: "grok", title: "Grok Build", defaultPlanLabel: "Grok Pro", accent: "#8E8E93"),
        .init(id: "opencode-go", title: "OpenCode Go", defaultPlanLabel: "OpenCode Go", accent: "#8E8E93"),
        .init(id: "github-copilot", title: "GitHub Copilot", defaultPlanLabel: "Copilot Pro", accent: "#6E7681"),
        .init(id: "zai", title: "Z.AI / GLM", defaultPlanLabel: "GLM Coding Plan", accent: "#3B82F6"),
        .init(id: "minimax", title: "MiniMax", defaultPlanLabel: "MiniMax Coding", accent: "#F97316"),
        .init(id: "volcengine", title: "Volcengine Ark", defaultPlanLabel: "Ark Coding Plan", accent: "#3370FF"),
        .init(id: "alibaba", title: "Alibaba Bailian", defaultPlanLabel: "Bailian Coding", accent: "#FF6A00"),
        .init(id: "relay", title: "API Relay", defaultPlanLabel: "API Relay Plan", accent: "#10B981"),
        .init(id: "openai-api", title: "OpenAI API", defaultPlanLabel: "OpenAI API", accent: "#10A37F"),
        .init(id: "deepseek", title: "DeepSeek", defaultPlanLabel: "DeepSeek API", accent: "#4D6BFE"),
        .init(id: "openrouter", title: "OpenRouter", defaultPlanLabel: "OpenRouter", accent: "#6467F2"),
        .init(id: "gemini-cli", title: "Gemini CLI", defaultPlanLabel: "Gemini CLI", accent: "#3186FF"),
        .init(id: "qwen-code", title: "Qwen Code", defaultPlanLabel: "Qwen Code", accent: "#615CED"),
        .init(id: "opencode-local", title: "OpenCode", defaultPlanLabel: "OpenCode", accent: "#8E8E93"),
        .init(id: "command-code", title: "Command Code", defaultPlanLabel: "Command Code", accent: "#14B8A6"),
    ]

    // Built-in official vendor subscription presets used as a fallback in demo,
    // offline, or older-collector environments when GET /api/subscriptions does
    // not provide `catalogPresets`.
    static let officialPlanPresets: [String: [OfficialPlanPreset]] = [
        "codex": [
            .init(id: "codex-go", label: "Go", currency: "USD", amountMinor: 800, interval: "month"),
            .init(id: "codex-plus", label: "Plus", currency: "USD", amountMinor: 2000, interval: "month"),
            .init(id: "codex-team", label: "Team", currency: "USD", amountMinor: 3000, interval: "month"),
            .init(id: "codex-pro-lite", label: "Pro Lite", currency: "USD", amountMinor: 10000, interval: "month"),
            .init(id: "codex-pro", label: "Pro", currency: "USD", amountMinor: 20000, interval: "month"),
        ],
        "claude": [
            .init(id: "claude-pro", label: "Pro", currency: "USD", amountMinor: 2000, interval: "month"),
            .init(id: "claude-team", label: "Team", currency: "USD", amountMinor: 3000, interval: "month"),
            .init(id: "claude-max-5x", label: "Max 5x", currency: "USD", amountMinor: 10000, interval: "month"),
            .init(id: "claude-max-20x", label: "Max 20x", currency: "USD", amountMinor: 20000, interval: "month"),
        ],
        "antigravity": [
            .init(id: "antigravity-ai-pro", label: "AI Pro", currency: "USD", amountMinor: 2000, interval: "month"),
            .init(id: "antigravity-ai-ultra", label: "AI Ultra", currency: "USD", amountMinor: 10000, interval: "month"),
            .init(id: "antigravity-ai-ultra-full", label: "AI Ultra Full", currency: "USD", amountMinor: 25000, interval: "month"),
        ],
        "kimi": [
            .init(id: "kimi-andante", label: "Andante", currency: "CNY", amountMinor: 4900, interval: "month"),
            .init(id: "kimi-moderato", label: "Moderato", currency: "CNY", amountMinor: 9900, interval: "month"),
            .init(id: "kimi-allegretto", label: "Allegretto", currency: "CNY", amountMinor: 19900, interval: "month"),
            .init(id: "kimi-adagio", label: "Adagio", currency: "CNY", amountMinor: 39900, interval: "month"),
            .init(id: "kimi-max", label: "Max", currency: "CNY", amountMinor: 69900, interval: "month"),
        ],
        "github-copilot": [
            .init(id: "github-copilot-pro", label: "Pro", currency: "USD", amountMinor: 1000, interval: "month"),
            .init(id: "github-copilot-business", label: "Business", currency: "USD", amountMinor: 1900, interval: "month"),
            .init(id: "github-copilot-pro-plus", label: "Pro+", currency: "USD", amountMinor: 3900, interval: "month"),
            .init(id: "github-copilot-enterprise", label: "Enterprise", currency: "USD", amountMinor: 3900, interval: "month"),
        ],
        "grok": [
            .init(id: "grok-supergrok", label: "SuperGrok", currency: "USD", amountMinor: 3000, interval: "month"),
            .init(id: "grok-supergrok-heavy", label: "SuperGrok Heavy", currency: "USD", amountMinor: 30000, interval: "month"),
        ],
        "zai": [
            .init(id: "zai-lite-cn", label: "Lite CN", currency: "CNY", amountMinor: 2000, interval: "month"),
            .init(id: "zai-pro-cn", label: "Pro CN", currency: "CNY", amountMinor: 10000, interval: "month"),
            .init(id: "zai-max-cn", label: "Max CN", currency: "CNY", amountMinor: 20000, interval: "month"),
            .init(id: "zai-lite-global", label: "Lite Global", currency: "USD", amountMinor: 300, interval: "month"),
            .init(id: "zai-pro-global", label: "Pro Global", currency: "USD", amountMinor: 1500, interval: "month"),
            .init(id: "zai-max-global", label: "Max Global", currency: "USD", amountMinor: 3000, interval: "month"),
        ],
        "minimax": [
            .init(id: "minimax-starter", label: "Starter", currency: "CNY", amountMinor: 2900, interval: "month"),
            .init(id: "minimax-plus", label: "Plus", currency: "CNY", amountMinor: 6900, interval: "month"),
            .init(id: "minimax-max", label: "Max", currency: "CNY", amountMinor: 16900, interval: "month"),
        ],
        "opencode-go": [
            .init(id: "opencode-go-go", label: "Go", currency: "USD", amountMinor: 1000, interval: "month"),
        ],
        "volcengine": [
            .init(id: "volcengine-ark-coding-lite", label: "Ark Coding Lite", currency: "CNY", amountMinor: 4000, interval: "month"),
            .init(id: "volcengine-ark-coding-pro", label: "Ark Coding Pro", currency: "CNY", amountMinor: 20000, interval: "month"),
        ],
        "alibaba": [
            .init(id: "alibaba-bailian-coding-lite", label: "Bailian Coding Lite", currency: "CNY", amountMinor: 4000, interval: "month"),
            .init(id: "alibaba-bailian-coding-pro", label: "Bailian Coding Pro", currency: "CNY", amountMinor: 20000, interval: "month"),
        ],
    ]

    static func providerDisplayName(_ providerID: String) -> String {
        let base = accountBaseID(providerID)
        return planProviderOptions.first { $0.id == base }?.title ?? providerID
    }

    static func providerAccent(_ providerID: String) -> String {
        let base = accountBaseID(providerID)
        return planProviderOptions.first { $0.id == base }?.accent ?? "#8E8E93"
    }

    static func normalizeCurrency(_ raw: String?) -> String {
        guard let raw else { return "USD" }
        let code = raw.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        return supportedCurrencies.contains(code) ? code : "USD"
    }

    static func currencySymbol(for code: String) -> String {
        switch normalizeCurrency(code) {
        case "USD": return "$"
        case "CNY": return "¥"
        case "JPY": return "JP¥"
        case "HKD": return "HK$"
        case "EUR": return "€"
        case "GBP": return "£"
        case "AUD": return "A$"
        case "BRL": return "R$"
        case "CAD": return "CA$"
        case "CHF": return "CHF "
        case "INR": return "₹"
        case "KRW": return "₩"
        case "SGD": return "S$"
        case "TRY": return "₺"
        case "TWD": return "NT$"
        default: return "$"
        }
    }

    static func currencyDecimals(for code: String) -> Int {
        switch normalizeCurrency(code) {
        case "JPY", "KRW": return 0
        default: return 2
        }
    }

    static func formatCurrency(_ amount: Double, currency: String, symbol: String? = nil) -> String {
        guard amount.isFinite else { return "—" }
        let normalized = normalizeCurrency(currency)
        let prefix = symbol ?? currencySymbol(for: normalized)
        let decimals = currencyDecimals(for: normalized)
        let clamped = max(0, amount)
        let formatted = formatCompactNumber(clamped, minimumFractionDigits: decimals, maximumFractionDigits: decimals)
        return "\(prefix)\(formatted)"
    }

    static func formatMinorAmount(_ amountMinor: Int, currency: String) -> String {
        formatCurrency(Double(max(0, amountMinor)) / 100.0, currency: currency)
    }

    static func formatPaybackMultiple(_ value: Double?) -> String? {
        guard let value, value.isFinite, value > 0 else { return nil }
        if value >= 100 {
            return formatCompactNumber(value.rounded(), maximumFractionDigits: 0) + "×"
        }
        return formatCompactNumber(value, minimumFractionDigits: 1, maximumFractionDigits: 1) + "×"
    }

    static func formatBurnRate(_ burnRate: BurnRateSnapshot) -> (headline: String, detail: String?) {
        guard !burnRate.idle, burnRate.tokensPerMinute.isFinite, burnRate.tokensPerMinute > 0 else {
            return (tr("Idle"), nil)
        }
        let headline = "\(formatTokens(burnRate.tokensPerMinute)) \(tr("tok/min"))"
        let detail: String? = burnRate.outputTokensPerSecond.isFinite && burnRate.outputTokensPerSecond >= 0.1
            ? tr("%@ output", "\(formatCompactNumber(burnRate.outputTokensPerSecond, maximumFractionDigits: 1)) \(tr("tok/s"))")
            : nil
        return (headline, detail)
    }

    static func todayISODate(_ now: Date = Date()) -> String {
        let calendar = Calendar(identifier: .gregorian)
        let parts = calendar.dateComponents([.year, .month, .day], from: now)
        return String(format: "%04d-%02d-%02d", parts.year ?? 2026, parts.month ?? 1, parts.day ?? 1)
    }

    static func monthlyEquivalentUsd(for entries: [SubscriptionEntry]) -> Double {
        entries.reduce(0.0) { sum, entry in
            guard entry.active, entry.kind == "subscription", entry.amountMinor > 0 else { return sum }
            let major = Double(entry.amountMinor) / 100.0
            let rate = floorRates[normalizeCurrency(entry.currency)] ?? 1.0
            let usd = major / max(rate, 0.0001)
            let months = Double(max(1, entry.intervalCount)) * (entry.interval == "year" ? 12.0 : 1.0)
            return sum + (usd / months)
        }
    }

    static func demoInferredSubscriptions() -> [SubscriptionEntry] {
        [
            SubscriptionEntry(
                id: "auto-codex",
                provider: "codex",
                label: "Plus",
                kind: "subscription",
                currency: "USD",
                amountMinor: 2000,
                interval: "month",
                intervalCount: 1,
                startDate: "2026-01-01",
                active: true,
                source: "auto"
            ),
            SubscriptionEntry(
                id: "auto-claude",
                provider: "claude",
                label: "Max",
                kind: "subscription",
                currency: "USD",
                amountMinor: 10000,
                interval: "month",
                intervalCount: 1,
                startDate: "2026-01-01",
                active: true,
                source: "auto"
            ),
        ]
    }

    static func demoSubscriptions() -> SubscriptionLedger {
        SubscriptionLedger(
            version: 1,
            entries: [],
            inferredEntries: demoInferredSubscriptions()
        )
    }

    static func demoCostSnapshot(
        currency: String,
        subscriptions: [SubscriptionEntry],
        inferred: [SubscriptionEntry] = []
    ) -> CostSummarySnapshot {
        let code = normalizeCurrency(currency)
        let rate = floorRates[code] ?? 1.0
        let symbol = currencySymbol(for: code)

        let todayUsd = 18.40
        let todayNetCacheUsd = 9.60
        let todayGrossCacheUsd = 11.20
        let weeklyUsd = 92.00
        let weeklyNetCacheUsd = 48.40
        let weeklyGrossCacheUsd = 56.10

        let manualProviders = Set(subscriptions.filter { $0.kind == "subscription" }.map { accountBaseID($0.provider) })
        let activeInferred = inferred.filter { $0.active && $0.kind == "subscription" && !manualProviders.contains(accountBaseID($0.provider)) }
        let effectiveSubscriptions = subscriptions + activeInferred

        let paidUsd = monthlyEquivalentUsd(for: effectiveSubscriptions)
        // 30-day extrapolated API-equivalent value (~$18.40/day * 30 = $552.00 -> 4.6× on $120/mo auto-detected plans).
        let monthlyUsageUsd = effectiveSubscriptions.count >= 2 ? 552.0 : weeklyUsd
        let multiple: Double? = paidUsd > 0 ? monthlyUsageUsd / paidUsd : nil

        let byProvider: [ProviderPaybackEntry] = effectiveSubscriptions
            .filter { $0.active && $0.kind == "subscription" && $0.amountMinor > 0 }
            .map { entry in
                let pPaid = monthlyEquivalentUsd(for: [entry])
                let pUsage: Double
                switch accountBaseID(entry.provider) {
                case "claude": pUsage = 368.0
                case "codex": pUsage = effectiveSubscriptions.count >= 2 ? 184.0 : 92.0
                default: pUsage = 34.0
                }
                let mult = pPaid > 0 ? pUsage / pPaid : nil
                return ProviderPaybackEntry(
                    provider: entry.provider,
                    monthlyPaidUsd: pPaid,
                    usageCostUsd: pUsage,
                    valueMultiple: mult,
                    positiveRoi: (mult ?? 0) >= 1.0
                )
            }

        return CostSummarySnapshot(
            generatedAt: ISO8601DateFormatter().string(from: Date()),
            currency: code,
            currencySymbol: symbol,
            rate: rate,
            ratesSource: "floor",
            supportedCurrencies: allCurrencies,
            today: CostPeriodMetrics(
                apiEquivalentUsd: todayUsd,
                apiEquivalentDisplay: formatCurrency(todayUsd * rate, currency: code, symbol: symbol),
                grossCacheSavingsUsd: todayGrossCacheUsd,
                netCacheSavingsUsd: todayNetCacheUsd,
                netCacheSavingsDisplay: formatCurrency(todayNetCacheUsd * rate, currency: code, symbol: symbol),
                cacheHitRate: 0.79,
                totalTokens: 13_200_000
            ),
            weekly: CostPeriodMetrics(
                apiEquivalentUsd: weeklyUsd,
                apiEquivalentDisplay: formatCurrency(weeklyUsd * rate, currency: code, symbol: symbol),
                grossCacheSavingsUsd: weeklyGrossCacheUsd,
                netCacheSavingsUsd: weeklyNetCacheUsd,
                netCacheSavingsDisplay: formatCurrency(weeklyNetCacheUsd * rate, currency: code, symbol: symbol),
                cacheHitRate: 0.81,
                totalTokens: 98_760_000
            ),
            providers: [
                ProviderCostEntry(id: "claude", todayUsd: 9.80, weeklyUsd: 48.20, todayCacheSavingsUsd: 5.40, weeklyCacheSavingsUsd: 26.80, cacheHitRate: 0.84),
                ProviderCostEntry(id: "codex", todayUsd: 6.10, weeklyUsd: 31.40, todayCacheSavingsUsd: 3.10, weeklyCacheSavingsUsd: 16.20, cacheHitRate: 0.76),
                ProviderCostEntry(id: "openai-api", todayUsd: 2.50, weeklyUsd: 12.40, todayCacheSavingsUsd: 1.10, weeklyCacheSavingsUsd: 5.40, cacheHitRate: 0.68),
            ],
            payback: PaybackSummary(
                monthlyPaidUsd: paidUsd,
                monthlyUsageUsd: monthlyUsageUsd,
                valueMultiple: multiple,
                positiveRoi: (multiple ?? 0) >= 1.0,
                byProvider: byProvider,
                autoDetectedCount: activeInferred.count,
                inferredEntries: activeInferred.isEmpty ? nil : activeInferred
            ),
            burnRate: BurnRateSnapshot(
                tokensPerMinute: 38_200,
                outputTokensPerSecond: 64.2,
                idle: false,
                basis: "timed"
            ),
            allDevices: demoAllDevices(currency: code, symbol: symbol, rate: rate)
        )
    }

    // With `--demo-sync`, where another Mac is linked.
    private static func demoAllDevices(currency: String, symbol: String, rate: Double) -> AllDevicesUsage? {
        guard CloudSyncClient.demoIsLinked else { return nil }
        func period(_ tokens: Double, _ usd: Double, cacheUsd: Double? = nil, hitRate: Double? = nil) -> AllDevicesUsage.Period {
            .init(
                totalTokens: tokens,
                apiEquivalentUsd: usd,
                apiEquivalentDisplay: formatCurrency(usd * rate, currency: currency, symbol: symbol),
                unpriced: false,
                grossCacheSavingsUsd: cacheUsd,
                netCacheSavingsUsd: cacheUsd,
                netCacheSavingsDisplay: cacheUsd.map { formatCurrency($0 * rate, currency: currency, symbol: symbol) },
                cacheHitRate: hitRate
            )
        }
        let now = ISO8601DateFormatter().string(from: Date())
        return AllDevicesUsage(
            utcDate: String(now.prefix(10)),
            today: period(21_600_000, 29.85, cacheUsd: 62.4, hitRate: 0.76),
            month: period(486_000_000, 648.2),
            partial: false,
            paused: CloudSyncClient.demoSync == "paused",
            lastSyncAt: now,
            deviceCount: 2,
            weekly: period(138_400_000, 192.6, cacheUsd: 398.5, hitRate: 0.74),
            rolling30d: period(542_000_000, 742.8),
            activeSources: ["codex", "claude"]
        )
    }

    static func demoFleetSummary(multiMachine: Bool) -> FleetSummarySnapshot {
        let now = ISO8601DateFormatter().string(from: Date())
        let primary = FleetDeviceEntry(
            deviceId: "demo-macbook-pro",
            hostname: "MacBook Pro",
            platform: "darwin",
            stale: false,
            ageMs: 8_000,
            todayTokens: 9_400_000,
            todayCostUsd: 12.60
        )
        if !multiMachine {
            return FleetSummarySnapshot(
                generatedAt: now,
                devices: [primary],
                fleet: FleetTotals(todayTokens: 9_400_000, monthTokens: 142_000_000, allTimeTokens: 480_000_000, deviceCount: 1, activeDeviceCount: 1)
            )
        }
        let secondary = FleetDeviceEntry(
            deviceId: "demo-mac-mini",
            hostname: "Mac mini",
            platform: "darwin",
            stale: false,
            ageMs: 24_000,
            todayTokens: 3_800_000,
            todayCostUsd: 5.80
        )
        return FleetSummarySnapshot(
            generatedAt: now,
            devices: [primary, secondary],
            fleet: FleetTotals(todayTokens: 13_200_000, monthTokens: 198_000_000, allTimeTokens: 610_000_000, deviceCount: 2, activeDeviceCount: 2)
        )
    }

    static func demoExportPayload(format: UsageExportFormat, cost: CostSummarySnapshot) -> Data {
        switch format {
        case .json:
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            return (try? encoder.encode(cost)) ?? Data("{}".utf8)
        case .snapshotCSV:
            let csv = "\u{FEFF}provider,today_usd,weekly_usd,today_cache_savings_usd,cache_hit_rate\r\n"
                + cost.providers.map { "\($0.id),\($0.todayUsd),\($0.weeklyUsd),\($0.todayCacheSavingsUsd),\($0.cacheHitRate ?? 0)" }.joined(separator: "\r\n")
                + "\r\n"
            return Data(csv.utf8)
        case .dailyCSV:
            let today = todayISODate()
            let csv = "\u{FEFF}date,total_tokens,api_equivalent_usd,net_cache_savings_usd\r\n\(today),\(Int(cost.today.totalTokens)),\(cost.today.apiEquivalentUsd),\(cost.today.netCacheSavingsUsd)\r\n"
            return Data(csv.utf8)
        case .dailyModelsCSV:
            let today = todayISODate()
            let csv = "\u{FEFF}date,provider,model,tokens,cost_usd\r\n\(today),claude,demo-coding-model,8200000,9.8\r\n\(today),codex,demo-coding-model,3100000,6.1\r\n"
            return Data(csv.utf8)
        }
    }
}

// MARK: - Observable Client Model

@MainActor
final class CostAndExportModel: ObservableObject {
    typealias Fetch = @Sendable (URLRequest) async throws -> (Data, URLResponse)

    static let currencyPreferenceKey = "costDisplayCurrency"
    static let shared = CostAndExportModel()

    private let baseURL: URL
    private let defaults: UserDefaults
    private let isDemo: Bool
    private let demoMultiMachine: Bool
    private let fetch: Fetch
    private var clearStatusTask: Task<Void, Never>?

    @Published var currency: String
    @Published private(set) var cost: CostSummarySnapshot?
    @Published private(set) var subscriptions: SubscriptionLedger = SubscriptionLedger()
    @Published private(set) var fleet: FleetSummarySnapshot?
    @Published private(set) var isLoading = false
    @Published private(set) var isSavingSubscriptions = false
    @Published private(set) var isExporting = false
    @Published private(set) var serviceAvailable = true
    @Published var exportStatusMessage: String?
    @Published var exportStatusIsError = false
    @Published var subscriptionError: String?

    static func defaultCollectorBaseURL() -> URL {
        if let raw = ProcessInfo.processInfo.environment["USAGE_HUB_PORT"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           let port = Int(raw), (1...65535).contains(port),
           let url = URL(string: "http://127.0.0.1:\(port)") {
            return url
        }
        return URL(string: "http://127.0.0.1:4317")!
    }

    var inferredSubscriptions: [SubscriptionEntry] {
        if let ledgerInferred = subscriptions.inferredEntries, !ledgerInferred.isEmpty {
            return ledgerInferred
        }
        let inlineAuto = subscriptions.entries.filter { $0.source == "auto" }
        if !inlineAuto.isEmpty {
            return inlineAuto
        }
        return cost?.payback.inferredEntries ?? []
    }

    var manualSubscriptions: [SubscriptionEntry] {
        subscriptions.entries.filter { $0.kind == "subscription" && $0.source != "auto" }
    }

    // Official vendor presets for the selected provider: prefers server-provided
    // `catalogPresets` from GET /api/subscriptions and falls back cleanly to the
    // built-in catalog for demo/offline/older-collector sessions.
    func presets(for providerID: String) -> [OfficialPlanPreset] {
        let rawBase = accountBaseID(providerID).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let normalized = normalizeLimitProvider(providerID)
        if let remote = subscriptions.catalogPresets {
            for key in [providerID, rawBase, normalized] where !key.isEmpty {
                if let list = remote[key], !list.isEmpty { return list }
            }
        }
        for key in [providerID, rawBase, normalized] where !key.isEmpty {
            if let list = CostFormatting.officialPlanPresets[key], !list.isEmpty { return list }
        }
        return []
    }

    init(
        baseURL: URL = CostAndExportModel.defaultCollectorBaseURL(),
        defaults: UserDefaults = .standard,
        isDemo: Bool = ProcessInfo.processInfo.arguments.contains("--demo"),
        demoMultiMachine: Bool? = nil,
        fetch: @escaping Fetch = { try await URLSession.shared.data(for: $0) }
    ) {
        self.baseURL = baseURL
        self.defaults = defaults
        self.isDemo = isDemo
        if let demoMultiMachine {
            self.demoMultiMachine = demoMultiMachine
        } else {
            let args = ProcessInfo.processInfo.arguments
            let demoState = args.firstIndex(of: "--demo-state").flatMap { args.indices.contains($0 + 1) ? args[$0 + 1] : nil }
            self.demoMultiMachine = demoState == "full"
        }
        self.fetch = fetch
        self.currency = CostFormatting.normalizeCurrency(defaults.string(forKey: Self.currencyPreferenceKey))

        if isDemo {
            let demoLedger = CostFormatting.demoSubscriptions()
            self.subscriptions = demoLedger
            self.cost = CostFormatting.demoCostSnapshot(
                currency: self.currency,
                subscriptions: demoLedger.entries,
                inferred: demoLedger.inferredEntries ?? []
            )
            self.fleet = CostFormatting.demoFleetSummary(multiMachine: self.demoMultiMachine)
            self.serviceAvailable = true
        }
    }

    func setCurrency(_ code: String) {
        let normalized = CostFormatting.normalizeCurrency(code)
        guard normalized != currency else { return }
        currency = normalized
        defaults.set(normalized, forKey: Self.currencyPreferenceKey)
        if isDemo {
            cost = CostFormatting.demoCostSnapshot(
                currency: normalized,
                subscriptions: subscriptions.entries,
                inferred: subscriptions.inferredEntries ?? []
            )
            return
        }
        Task { await refreshCost() }
    }

    func refreshAll() async {
        if isDemo {
            if subscriptions.entries.isEmpty && (subscriptions.inferredEntries ?? []).isEmpty && cost == nil {
                subscriptions = CostFormatting.demoSubscriptions()
            }
            cost = CostFormatting.demoCostSnapshot(
                currency: currency,
                subscriptions: subscriptions.entries,
                inferred: subscriptions.inferredEntries ?? []
            )
            fleet = CostFormatting.demoFleetSummary(multiMachine: demoMultiMachine)
            serviceAvailable = true
            return
        }
        isLoading = true
        defer { isLoading = false }
        async let costTask: Void = refreshCost()
        async let subsTask: Void = refreshSubscriptions()
        async let fleetTask: Void = refreshFleet()
        _ = await (costTask, subsTask, fleetTask)
    }

    func refreshCost() async {
        if isDemo {
            cost = CostFormatting.demoCostSnapshot(
                currency: currency,
                subscriptions: subscriptions.entries,
                inferred: subscriptions.inferredEntries ?? []
            )
            serviceAvailable = true
            return
        }
        let requestedCurrency = currency
        var components = URLComponents(url: baseURL.appendingPathComponent("api/cost"), resolvingAgainstBaseURL: false)
        components?.queryItems = [URLQueryItem(name: "currency", value: requestedCurrency)]
        guard let url = components?.url else { return }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 8
        do {
            let (data, response) = try await fetch(request)
            guard let http = response as? HTTPURLResponse else {
                serviceAvailable = false
                return
            }
            if http.statusCode == 404 || http.statusCode == 501 {
                serviceAvailable = false
                return
            }
            guard (200..<300).contains(http.statusCode) else { return }
            let decoded = try JSONDecoder().decode(CostSummarySnapshot.self, from: data)
            // Ignore superseded currency responses.
            guard requestedCurrency == currency else { return }
            cost = decoded
            serviceAvailable = true
        } catch {
            // Collector offline or older version: stay quiet and keep last data if any.
            if cost == nil { serviceAvailable = false }
        }
    }

    func refreshSubscriptions() async {
        if isDemo { return }
        var request = URLRequest(url: baseURL.appendingPathComponent("api/subscriptions"))
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 8
        do {
            let (data, response) = try await fetch(request)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { return }
            subscriptions = try JSONDecoder().decode(SubscriptionLedger.self, from: data)
            subscriptionError = nil
        } catch {
            // Silently ignore when endpoint is unavailable.
        }
    }

    func refreshFleet() async {
        if isDemo {
            fleet = CostFormatting.demoFleetSummary(multiMachine: demoMultiMachine)
            return
        }
        var request = URLRequest(url: baseURL.appendingPathComponent("api/fleet/summary"))
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 8
        do {
            let (data, response) = try await fetch(request)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { return }
            fleet = try JSONDecoder().decode(FleetSummarySnapshot.self, from: data)
        } catch {
            // Silently ignore when fleet summary is unavailable.
        }
    }

    @discardableResult
    func saveSubscriptions(_ entries: [SubscriptionEntry]) async -> Bool {
        // Never send auto-detected entries back as manual overrides unless explicitly customized.
        let manualEntries = entries.filter { $0.source != "auto" }
        let ledger = SubscriptionLedger(version: 1, entries: manualEntries)
        subscriptionError = nil
        if isDemo {
            let manualProviders = Set(manualEntries.filter { $0.kind == "subscription" }.map { accountBaseID($0.provider) })
            let remainingInferred = CostFormatting.demoInferredSubscriptions().filter {
                !manualProviders.contains(accountBaseID($0.provider))
            }
            subscriptions = SubscriptionLedger(
                version: 1,
                entries: manualEntries,
                inferredEntries: remainingInferred.isEmpty ? nil : remainingInferred
            )
            cost = CostFormatting.demoCostSnapshot(
                currency: currency,
                subscriptions: manualEntries,
                inferred: remainingInferred
            )
            return true
        }
        isSavingSubscriptions = true
        defer { isSavingSubscriptions = false }
        do {
            var request = URLRequest(url: baseURL.appendingPathComponent("api/subscriptions"))
            request.httpMethod = "POST"
            request.cachePolicy = .reloadIgnoringLocalCacheData
            request.timeoutInterval = 12
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(ledger)
            request.sign()
            let (data, response) = try await fetch(request)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                subscriptionError = tr(Self.decodeErrorMessage(from: data) ?? "Could not save plan costs.")
                return false
            }
            let existingPresets = subscriptions.catalogPresets
            if var returned = try? JSONDecoder().decode(SubscriptionLedger.self, from: data) {
                if returned.catalogPresets == nil {
                    returned.catalogPresets = existingPresets
                }
                subscriptions = returned
            } else {
                var fallback = ledger
                fallback.catalogPresets = existingPresets
                subscriptions = fallback
            }
            await refreshCost()
            return true
        } catch {
            subscriptionError = tr("Could not save plan costs.")
            return false
        }
    }

    func fetchExportData(format: UsageExportFormat) async throws -> Data {
        if isDemo {
            let snapshot = cost ?? CostFormatting.demoCostSnapshot(
                currency: currency,
                subscriptions: subscriptions.entries,
                inferred: subscriptions.inferredEntries ?? []
            )
            return CostFormatting.demoExportPayload(format: format, cost: snapshot)
        }
        var components = URLComponents(url: baseURL.appendingPathComponent("api/export"), resolvingAgainstBaseURL: false)
        components?.queryItems = [URLQueryItem(name: "format", value: format.rawValue)]
        guard let url = components?.url else { throw URLError(.badURL) }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 20
        let (data, response) = try await fetch(request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw URLError(.badServerResponse)
        }
        return data
    }

    func exportUsage(format: UsageExportFormat) async {
        guard !isExporting else { return }
        isExporting = true
        defer { isExporting = false }
        do {
            let payload = try await fetchExportData(format: format)
            let panel = NSSavePanel()
            panel.nameFieldStringValue = format.defaultFileName
            panel.allowedContentTypes = [format.contentType]
            panel.canCreateDirectories = true
            panel.isExtensionHidden = false
            let result = panel.runModal()
            guard result == .OK, let destination = panel.url else { return }
            try payload.write(to: destination, options: .atomic)
            showTransientStatus(tr("Saved %@", destination.lastPathComponent), isError: false)
        } catch {
            NSLog("Usage export failed (%@): %@", format.rawValue, String(describing: error))
            showTransientStatus(tr("Export failed"), isError: true)
        }
    }

    private func showTransientStatus(_ message: String, isError: Bool) {
        clearStatusTask?.cancel()
        exportStatusMessage = message
        exportStatusIsError = isError
        clearStatusTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(3.5))
            guard !Task.isCancelled else { return }
            self?.exportStatusMessage = nil
        }
    }

    private static func decodeErrorMessage(from data: Data) -> String? {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        if let msg = obj["error"] as? String, !msg.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return msg
        }
        if let msg = obj["message"] as? String, !msg.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return msg
        }
        return nil
    }
}
