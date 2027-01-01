import SwiftUI

// Tokens in three layers, as the web dashboard has them: what this Mac's
// logs recorded, what a provider's API recorded, and what a limit's
// percentage works out to. The layers are never added together.

// The layers a source reports, each once: today, then the cycle, then the
// last seven days, then anything else.
func tokenLayers(_ provider: UsageProvider) -> [TokenEstimate] {
    let order = ["today", "weekly_cycle", "rolling_7d"]
    var seen = Set<String>()
    let unique = ((provider.tokenUsage.map { [$0] } ?? []) + (provider.tokenEstimates ?? [])).filter {
        seen.insert("\($0.basis)|\($0.periodId ?? "")|\($0.totalTokens ?? -1)").inserted
    }
    func rank(_ layer: TokenEstimate) -> Int { order.firstIndex(of: layer.periodId ?? "") ?? order.count }
    return unique.enumerated()
        .sorted { rank($0.element) != rank($1.element) ? rank($0.element) < rank($1.element) : $0.offset < $1.offset }
        .map(\.element)
}

// Claude Code, Codex, Kimi Code, Antigravity, Grok Build, OpenCode, Gemini CLI,
// Qwen Code, Command Code and MiniMax Code are the sources whose tokens come from this Mac's local logs.
// An account signed in here only to read its limits has no logs here, so its
// missing tokens say nothing about what the account can report. The logs are
// read beside every kind of reading; only a remote snapshot's are elsewhere, on
// the other machine.
private let localLogTokenSources: Set<String> = [
    "claude",
    "codex",
    "kimi",
    "antigravity",
    "grok",
    "opencode-local",
    "gemini-cli",
    "qwen-code",
    "command-code",
    "mcode",
]

func countsTokensFromLocalLogs(_ provider: UsageProvider) -> Bool {
    localLogTokenSources.contains(accountBaseID(provider.id)) && provider.sourceKind != "remote_snapshot"
}

// Why a source shows no tokens.
func noTokensText(_ provider: UsageProvider) -> String {
    if provider.isFirstReading { return tr("Taking the first reading…") }
    if provider.isCloudCard { return tr("Quota synced. No recent token records from this device yet.") }
    return countsTokensFromLocalLogs(provider)
        ? tr("No recent tokens for %@ in this Mac's logs. Limits cover the whole account, wherever it is used; tokens are counted only from logs on this Mac.", provider.cardTitle)
        : tr("%@ reports only how much of each limit is used, not tokens.", provider.cardTitle)
}

// Active overview plans that have no recorded local token logs or official API
// token records (e.g. remote quota snapshots, cache-only sources, or quota-only
// providers) and are therefore excluded from the API-equivalent dollar total.
func quotaOnlyExcludedFromTokenSpend(
    plans: [UsageProvider],
    mergedFor: (String) -> [UsageProvider] = { _ in [] },
    includeSyncedLogs: Bool = false,
    activeSyncedSources: Set<String> = []
) -> [UsageProvider] {
    plans.filter { provider in
        guard provider.state == "ready" else { return false }
        let sources = [provider] + mergedFor(provider.id)
        let hasRecordedTokens = sources.contains { source in
            if includeSyncedLogs {
                let normalized = normalizeLimitProvider(source.id)
                let rawBase = accountBaseID(source.id)
                if activeSyncedSources.contains(normalized) || activeSyncedSources.contains(rawBase) {
                    return true
                }
            }
            return tokenLayers(source).contains { layer in
                (layer.basis == "session_logs" || layer.basis == "api_usage" || (includeSyncedLogs && layer.basis == "synced_logs"))
                    && (layer.totalTokens ?? 0) > 0
            }
        }
        return !hasRecordedTokens
    }
}

// The note under the token breakdown: which sources have no entry in it, and why.
func tokenTableNote(plans: [UsageProvider], prepaid: [UsageProvider]) -> String? {
    let silent = plans.filter { !$0.isFirstReading && tokenLayers($0).isEmpty }
    let unlogged = silent.filter(countsTokensFromLocalLogs)
    let percentOnly = silent.filter { !countsTokensFromLocalLogs($0) }
    func names(_ plans: [UsageProvider]) -> String {
        plans.map(\.cardTitle).formatted(.list(type: .and).locale(AppLanguage.current.locale))
    }
    var parts: [String] = []
    if !unlogged.isEmpty { parts.append(tr("No recent tokens in this Mac's logs: %@.", names(unlogged))) }
    if !percentOnly.isEmpty { parts.append(tr("Only limit percentages, no tokens: %@.", names(percentOnly))) }
    if !prepaid.isEmpty { parts.append(tr("Pay-as-you-go sources report only a balance.")) }
    return parts.isEmpty ? nil : parts.joined(separator: " ")
}

// The span a layer covers, in the reader's words.
func tokenPeriodLabel(_ layer: TokenEstimate) -> String {
    switch layer.periodId {
    case "today":
        return tr("Today")
    case "weekly_cycle":
        guard let start = parseISO8601(layer.periodStartAt) else { return tr("Cycle") }
        return tr("This cycle, since %@", start.formatted(.dateTime.month(.abbreviated).day().locale(AppLanguage.current.locale)))
    case "rolling_7d":
        return tr("Last 7 days")
    default:
        return layer.basis == "quota_percentage" ? tr("This limit") : tr("Other")
    }
}

// Where a layer's number comes from. It always stands beside the number: a
// count from logs and a share of a limit are not the same kind of figure.
func tokenBasisLabel(_ basis: String) -> String {
    switch basis {
    case "session_logs": return tr("Local logs")
    case "synced_logs": return tr("Cloud Sync") + " · UTC"
    case "api_usage": return tr("Official API records")
    case "quota_percentage": return tr("Worked out from the limit")
    default: return tr("Other")
    }
}

// Cached and new input are two strengths of one blue, because both are input.
let cachedInputColor = Color(red: 0.42, green: 0.61, blue: 1.0)
private let freshInputColor = Color(red: 0.42, green: 0.61, blue: 1.0).opacity(0.42)
private let outputColor = Color(red: 0.90, green: 0.63, blue: 0.22)

// Period filter for the token usage breakdown cards.
enum TokenPeriodFilter: String, CaseIterable, Identifiable {
    case today, week, all

    var id: String { rawValue }

    var title: String {
        switch self {
        case .today: return tr("Today")
        case .week: return tr("This week")
        case .all: return tr("All layers")
        }
    }
}

struct TokenEntry: Identifiable {
    let id: String
    let provider: UsageProvider
    let layer: TokenEstimate

    init(provider: UsageProvider, layer: TokenEstimate, index: Int = 0) {
        self.id = "\(provider.id)|\(layer.basis)|\(layer.periodId ?? "")|\(index)"
        self.provider = provider
        self.layer = layer
    }
}

struct TokenComposition: Equatable {
    let total: Double
    let input: Double
    let cached: Double?
    let fresh: Double
    let output: Double
    let reasoning: Double
    let cacheShare: Double?

    var segmentTotal: Double { max(0, cached ?? 0) + max(0, fresh) + max(0, output) }
    var hasBreakdown: Bool { segmentTotal > 0 }
}

struct ProviderTokenShare: Identifiable {
    let id: String
    let provider: UsageProvider
    let tokens: Double
    let fraction: Double
}

// An API record beats this Mac's logs for the same period, as on the web.
func tokenRecordedEntries(plans: [UsageProvider], period: String) -> [TokenEntry] {
    plans.compactMap { provider in
        let matches = tokenLayers(provider).filter {
            $0.periodId == period && ($0.basis == "api_usage" || $0.basis == "session_logs")
        }
        return (matches.first { $0.basis == "api_usage" } ?? matches.first).map { TokenEntry(provider: provider, layer: $0) }
    }
}

// A week of records: the subscription cycle where a source's logs know when
// it began, otherwise the last seven days.
func tokenWeekEntries(plans: [UsageProvider]) -> [TokenEntry] {
    let cycle = tokenRecordedEntries(plans: plans, period: "weekly_cycle")
    let rolling = tokenRecordedEntries(plans: plans, period: "rolling_7d")
    return plans.compactMap { plan in
        cycle.first { $0.provider.id == plan.id } ?? rolling.first { $0.provider.id == plan.id }
    }
}

// Calibrated quota conversions (only present when a user calibrated a capacity).
func tokenConvertedEntries(plans: [UsageProvider]) -> [TokenEntry] {
    plans.compactMap { provider in
        tokenLayers(provider).first { $0.basis == "quota_percentage" && ($0.capacityTokens ?? 0) > 0 }
            .map { TokenEntry(provider: provider, layer: $0) }
    }
}

func tokenComposition(for layers: [TokenEstimate]) -> TokenComposition {
    var total = 0.0
    var input = 0.0
    var cachedSum = 0.0
    var anyCached = false
    var fresh = 0.0
    var output = 0.0
    var reasoning = 0.0
    for layer in layers {
        total += max(0, layer.totalTokens ?? 0)
        let layerInput = max(0, layer.inputTokens ?? 0)
        input += layerInput
        if let cached = layer.cachedInputTokens {
            let clamped = max(0, cached)
            anyCached = true
            cachedSum += clamped
            fresh += max(0, layerInput - clamped)
        } else {
            fresh += layerInput
        }
        output += max(0, layer.outputTokens ?? 0)
        reasoning += max(0, layer.reasoningOutputTokens ?? 0)
    }
    // Keep the cached percentage pill mathematically consistent with the drawn bar.
    let cacheShare: Double? = anyCached && input > 0
        ? min(1, max(0, cachedSum / input))
        : nil
    return TokenComposition(
        total: total,
        input: input,
        cached: anyCached ? cachedSum : nil,
        fresh: fresh,
        output: output,
        reasoning: reasoning,
        cacheShare: cacheShare
    )
}

func providerTokenShares(entries: [TokenEntry]) -> [ProviderTokenShare] {
    var totals: [String: (provider: UsageProvider, tokens: Double)] = [:]
    for entry in entries {
        let tokens = max(0, entry.layer.totalTokens ?? 0)
        guard tokens > 0 else { continue }
        if let existing = totals[entry.provider.id] {
            totals[entry.provider.id] = (existing.provider, existing.tokens + tokens)
        } else {
            totals[entry.provider.id] = (entry.provider, tokens)
        }
    }
    let grand = totals.values.reduce(0) { $0 + $1.tokens }
    guard grand > 0 else { return [] }
    return totals.values
        .sorted { $0.tokens != $1.tokens ? $0.tokens > $1.tokens : $0.provider.name < $1.provider.name }
        .map { ProviderTokenShare(id: $0.provider.id, provider: $0.provider, tokens: $0.tokens, fraction: $0.tokens / grand) }
}

func defaultTokenPeriodFilter(plans: [UsageProvider]) -> TokenPeriodFilter {
    if !tokenRecordedEntries(plans: plans, period: "today").isEmpty { return .today }
    if !tokenWeekEntries(plans: plans).isEmpty { return .week }
    return .all
}

func filteredTokenRows(plans: [UsageProvider], filter: TokenPeriodFilter) -> [TokenEntry] {
    switch filter {
    case .today:
        return tokenRecordedEntries(plans: plans, period: "today")
            .sorted { ($0.layer.totalTokens ?? 0) > ($1.layer.totalTokens ?? 0) }
    case .week:
        return tokenWeekEntries(plans: plans)
            .sorted { ($0.layer.totalTokens ?? 0) > ($1.layer.totalTokens ?? 0) }
    case .all:
        return plans.flatMap { provider in
            tokenLayers(provider).enumerated().map { TokenEntry(provider: provider, layer: $0.element, index: $0.offset) }
        }
    }
}

// Stacked capsule showing cached input / new input / output proportions.
private struct TokenCompositionBar: View {
    let composition: TokenComposition
    var height: CGFloat = 7

    var body: some View {
        let cachedPart = max(0, composition.cached ?? 0)
        let freshPart = max(0, composition.fresh)
        let outputPart = max(0, composition.output)
        let total = cachedPart + freshPart + outputPart
        GeometryReader { geometry in
            let segments: [(Double, Color)] = [
                (composition.cached != nil ? cachedPart : 0, cachedInputColor.opacity(0.88)),
                (freshPart, freshInputColor),
                (outputPart, outputColor),
            ].filter { $0.0 > 0 }
            let gap: CGFloat = 1.5
            let room = max(0, geometry.size.width - CGFloat(max(0, segments.count - 1)) * gap)
            ZStack(alignment: .leading) {
                Capsule().fill(Color.primary.opacity(0.07))
                if total > 0 {
                    HStack(spacing: gap) {
                        ForEach(Array(segments.enumerated()), id: \.offset) { _, seg in
                            Rectangle()
                                .fill(seg.1)
                                .frame(width: max(2, room * CGFloat(seg.0 / total)))
                        }
                    }
                    .clipShape(Capsule())
                }
            }
        }
        .frame(height: height)
        .accessibilityHidden(true)
    }
}

// One layer: its period and basis, the total, what it is made of, and the
// models that used it. Used on a plan's detail page via TokenLayersList.
struct TokenLayerView: View {
    let layer: TokenEstimate
    let accent: Color

    var body: some View {
        let composition = tokenComposition(for: [layer])
        let models = (layer.models ?? []).compactMap { model in model.estimatedTokens.map { (model, $0) } }
            .sorted { $0.1 > $1.1 }.prefix(6)
        let largest = models.first?.1 ?? 1
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(([tokenPeriodLabel(layer), tokenBasisLabel(layer.basis)]
                      + (layer.sessionCount.map { [$0 == 1 ? tr("1 session") : tr("%d sessions", Int($0))] } ?? [])).joined(separator: " · "))
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                Spacer(minLength: 8)
                Text((layer.estimated == true ? "≈" : "") + formatTokens(layer.totalTokens ?? 0))
                    .font(.system(size: 15, weight: .semibold)).monospacedDigit()
            }
            if let note = layer.coverageNote {
                Text(trCollectorMessage(note))
                    .font(.system(size: 10)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if composition.hasBreakdown {
                TokenCompositionBar(composition: composition, height: 7)
                FlowLayout(spacing: 12, lineSpacing: 3) {
                    if let cached = composition.cached {
                        swatch(cachedInputColor.opacity(0.88), tr("Cached input %@", formatTokens(cached)))
                        swatch(freshInputColor, tr("New input %@", formatTokens(composition.fresh)))
                    } else {
                        swatch(freshInputColor, tr("Input %@", formatTokens(composition.input)))
                    }
                    swatch(outputColor, tr("Output %@", formatTokens(composition.output)))
                    if composition.reasoning > 0 {
                        Text(tr("(reasoning %@, counted in output)", formatTokens(composition.reasoning)))
                    }
                }
                .font(.system(size: 10)).monospacedDigit().foregroundStyle(.secondary)
            }
            ForEach(Array(models), id: \.0.id) { model, tokens in
                HStack(spacing: 8) {
                    Text(model.label)
                        .font(.system(size: 11))
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .frame(width: 130, alignment: .leading)
                        .help(model.label)
                    GeometryReader { geometry in
                        ZStack(alignment: .leading) {
                            Capsule().fill(Color.primary.opacity(0.08))
                            Capsule().fill(accent).frame(width: geometry.size.width * min(1, max(0, tokens / max(largest, 1))))
                        }
                    }
                    .frame(height: 5)
                    .accessibilityHidden(true)
                    Text(formatTokens(tokens)).font(.system(size: 11, weight: .medium)).monospacedDigit()
                        .frame(minWidth: 44, alignment: .trailing)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    private func swatch(_ color: Color, _ text: String) -> some View {
        HStack(spacing: 4) {
            RoundedRectangle(cornerRadius: 2).fill(color).frame(width: 8, height: 8)
            Text(text)
        }
    }
}

// Every layer of a plan (and of the sources merged into its card), or why
// there are none.
struct TokenLayersList: View {
    let providers: [UsageProvider]
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let layers = providers.flatMap { provider in tokenLayers(provider).map { (provider, $0) } }
        VStack(alignment: .leading, spacing: 14) {
            if layers.isEmpty, let provider = providers.first {
                Text(noTokensText(provider))
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            ForEach(Array(layers.enumerated()), id: \.offset) { offset, entry in
                if offset > 0 { Divider().opacity(0.5) }
                TokenLayerView(layer: entry.1, accent: providerQuotaTint(entry.0, dark: colorScheme == .dark))
            }
        }
    }
}

// The window's Token Usage dashboard: adaptive hero KPIs (hiding the 3rd
// tile when nothing is calibrated), provider share bar, period filter, and
// per-provider Liquid Glass breakdown cards.
struct TokenUsagePage: View {
    let plans: [UsageProvider]
    let prepaid: [UsageProvider]
    var openLeague: (() -> Void)? = nil
    @ObservedObject var costModel: CostAndExportModel = .shared

    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage("cost.scope") private var costScopeRaw = "all"
    @State private var width: CGFloat = 0
    @State private var chosenFilter: TokenPeriodFilter?
    @State private var hoveredShareId: String?
    @State private var showMethodology = false
    @State private var showPlanCosts = false
    @State private var burnPulse = false

    private var todayEntries: [TokenEntry] { tokenRecordedEntries(plans: plans, period: "today") }
    private var weekEntries: [TokenEntry] { tokenWeekEntries(plans: plans) }
    private var convertedEntries: [TokenEntry] { tokenConvertedEntries(plans: plans) }
    private var activeFilter: TokenPeriodFilter { chosenFilter ?? defaultTokenPeriodFilter(plans: plans) }

    // Entries used for the Provider Share strip: follows the active period
    // (or falls back to the richer of today/week when viewing "All layers").
    private var shareEntries: [TokenEntry] {
        switch activeFilter {
        case .today: return todayEntries
        case .week: return weekEntries
        case .all: return !weekEntries.isEmpty ? weekEntries : todayEntries
        }
    }

    var body: some View {
        let today = todayEntries
        let week = weekEntries
        let converted = convertedEntries
        let rows = filteredTokenRows(plans: plans, filter: activeFilter)
        let shares = providerTokenShares(entries: shareEntries)

        VStack(alignment: .leading, spacing: 16) {
            heroRow(today: today, week: week, converted: converted)

            if let snapshot = costModel.cost {
                valueTelemetryStrip(snapshot)
            }

            if let fleet = costModel.fleet, fleet.devices.count > 1 {
                connectedMachinesStrip(fleet)
            }

            if shares.count >= 2 {
                providerShareStrip(shares)
            }

            breakdownHeader

            if let status = costModel.exportStatusMessage {
                HStack(spacing: 6) {
                    Image(systemName: costModel.exportStatusIsError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(costModel.exportStatusIsError ? warningText : PageTint.payAsYouGo)
                    Text(status)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Capsule().fill(Color.primary.opacity(colorScheme == .dark ? 0.08 : 0.055)))
                .transition(.opacity)
            }

            if rows.isEmpty {
                emptyBreakdownCard(hasAnyLayers: !plans.flatMap(tokenLayers).isEmpty)
            } else {
                breakdownGrid(rows)
            }

            if let note = tokenTableNote(plans: plans, prepaid: prepaid) {
                HStack(alignment: .top, spacing: 7) {
                    Image(systemName: "info.circle")
                        .font(.system(size: 11))
                        .foregroundStyle(.tertiary)
                        .padding(.top, 1)
                    Text(note)
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, 4)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
        .task { await costModel.refreshAll() }
        .sheet(isPresented: $showPlanCosts) {
            PlanCostsSheet(costModel: costModel)
                .environment(\.locale, AppLanguage.current.locale)
                .environment(\.layoutDirection, AppLanguage.current.layoutDirection)
        }
    }

    // MARK: - Hero KPI Row

    private func heroRow(today: [TokenEntry], week: [TokenEntry], converted: [TokenEntry]) -> some View {
        // Only show quota-based estimates in the hero row for providers that lack
        // real observed logs for the week, preventing contradictory numbers next to real totals.
        let weekLoggedIds = Set(week.map(\.provider.id))
        let unloggedConverted = converted.filter { !weekLoggedIds.contains($0.provider.id) }
        let sideBySide = width == 0 || width >= (unloggedConverted.isEmpty ? 540 : 760)
        let layout = sideBySide
            ? AnyLayout(HStackLayout(alignment: .top, spacing: 12))
            : AnyLayout(VStackLayout(spacing: 10))
        return layout {
            heroCard(
                title: tr("Observed today"),
                symbol: "bolt.fill",
                symbolTint: PageTint.tokens,
                entries: today,
                empty: tr("No token records for today yet"),
                showsPeriodNames: false,
                selectsFilter: .today
            )
            heroCard(
                title: tr("This week"),
                symbol: "calendar",
                symbolTint: PageTint.history,
                entries: week,
                empty: tr("No token records for this week yet"),
                showsPeriodNames: true,
                selectsFilter: .week
            )
            if !unloggedConverted.isEmpty {
                heroCard(
                    title: tr("Worked out from limits"),
                    symbol: "gauge.with.dots.needle.bottom.50percent",
                    symbolTint: PageTint.sources,
                    entries: unloggedConverted,
                    empty: "",
                    showsPeriodNames: false,
                    selectsFilter: .all
                )
            }
        }
        .fixedSize(horizontal: false, vertical: sideBySide)
        .frame(maxWidth: .infinity)
    }

    private func heroCard(
        title: String,
        symbol: String,
        symbolTint: Color,
        entries: [TokenEntry],
        empty: String,
        showsPeriodNames: Bool,
        selectsFilter: TokenPeriodFilter
    ) -> some View {
        let dark = colorScheme == .dark
        let composition = tokenComposition(for: entries.map(\.layer))
        let estimated = entries.contains { $0.layer.estimated == true }
        let sourceCountText = entries.count == 1 ? tr("1 source") : tr("%d sources", entries.count)
        let namesLine = entries.map(\.provider.cardTitle).formatted(.list(type: .and).locale(AppLanguage.current.locale))
        let isSelected = activeFilter == selectsFilter && !entries.isEmpty
        // Avoid repeating the full composition bar when this exact single source is
        // already expanded directly below in the breakdown section.
        let showBar = composition.hasBreakdown && !(isSelected && entries.count == 1)

        return Button {
            guard !entries.isEmpty else { return }
            chosenFilter = selectsFilter
        } label: {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: symbol)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(symbolTint)
                Text(title)
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(.secondary)
                Spacer(minLength: 6)
                if let share = composition.cacheShare, share >= 0.01 {
                    Text(tr("%@ cached", formatPercent(share * 100)))
                        .font(.system(size: 10, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(dark ? Color(red: 0.62, green: 0.78, blue: 1.0) : Color(red: 0.16, green: 0.42, blue: 0.86))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(Capsule().fill(cachedInputColor.opacity(dark ? 0.18 : 0.13)))
                } else if !entries.isEmpty {
                    Text(sourceCountText)
                        .font(.system(size: 10, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(Capsule().fill(Color.primary.opacity(dark ? 0.08 : 0.06)))
                }
            }

            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(entries.isEmpty ? "—" : (estimated ? "≈" : "") + formatTokens(composition.total))
                    .font(.system(size: 29, weight: .semibold, design: .rounded))
                    .monospacedDigit()
                    .tracking(-0.5)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                if !entries.isEmpty, composition.cacheShare != nil {
                    Text(sourceCountText)
                        .font(.system(size: 11))
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                }
            }

            if entries.isEmpty {
                Text(empty)
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                if showBar {
                    VStack(alignment: .leading, spacing: 6) {
                        TokenCompositionBar(composition: composition, height: 6.5)
                        FlowLayout(spacing: 10, lineSpacing: 2) {
                            if let cached = composition.cached {
                                miniSwatch(cachedInputColor.opacity(0.88), tr("Cached"), formatTokens(cached))
                                miniSwatch(freshInputColor, tr("New input"), formatTokens(composition.fresh))
                            } else {
                                miniSwatch(freshInputColor, tr("Input"), formatTokens(composition.input))
                            }
                            miniSwatch(outputColor, tr("Output"), formatTokens(composition.output))
                        }
                    }
                } else if !composition.hasBreakdown {
                    let capacity = entries.reduce(0.0) { $0 + max(0, $1.layer.capacityTokens ?? 0) }
                    if capacity > 0 {
                        let ratio = min(1, max(0, composition.total / capacity))
                        VStack(alignment: .leading, spacing: 6) {
                            GeometryReader { geometry in
                                ZStack(alignment: .leading) {
                                    Capsule().fill(Color.primary.opacity(0.08))
                                    Capsule()
                                        .fill(symbolTint.opacity(0.85))
                                        .frame(width: max(3, geometry.size.width * CGFloat(ratio)))
                                }
                            }
                            .frame(height: 6.5)
                            Text("\(formatPercent(ratio * 100)) · \(formatTokens(composition.total)) / \(formatTokens(capacity))")
                                .font(.system(size: 10.5))
                                .monospacedDigit()
                                .foregroundStyle(.secondary)
                        }
                    }
                }

                Spacer(minLength: 0)

                VStack(alignment: .leading, spacing: 2) {
                    if showsPeriodNames {
                        let summary = entries.map { entry in
                            "\(entry.provider.nameBesideMark) · \(tokenPeriodLabel(entry.layer))"
                        }.joined(separator: "  ·  ")
                        Text(summary)
                            .font(.system(size: 10.5))
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        Text(namesLine)
                            .font(.system(size: 10.5))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, minHeight: 104, maxHeight: .infinity, alignment: .topLeading)
        .background(GlassCardBackground(cornerRadius: 14, tint: glassTint))
        .overlay(GlassSheen(cornerRadius: 14))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(isSelected ? symbolTint.opacity(dark ? 0.55 : 0.45) : Color.clear, lineWidth: 1.25)
        )
        }
        .buttonStyle(.plain)
    }

    private func miniSwatch(_ color: Color, _ label: String, _ value: String) -> some View {
        HStack(spacing: 4) {
            Circle().fill(color).frame(width: 6, height: 6)
            Text(label).foregroundStyle(.secondary)
            Text(value).fontWeight(.medium).foregroundStyle(.primary.opacity(0.85))
        }
        .font(.system(size: 10.5))
        .monospacedDigit()
    }

    // MARK: - Value, Cache, Payback & Burn Rate Strip

    private func valueTelemetryStrip(_ snapshot: CostSummarySnapshot) -> some View {
        let showingAllDevices = snapshot.allDevices != nil && costScopeRaw != "local"
        let useToday = activeFilter == .today
        let effectiveToday: CostPeriodMetrics = {
            if showingAllDevices, let devices = snapshot.allDevices {
                return devices.today.asCostPeriodMetrics(currency: snapshot.currency, symbol: snapshot.currencySymbol, rate: snapshot.rate)
            }
            return snapshot.today
        }()
        let effectiveWeekly: CostPeriodMetrics = {
            if showingAllDevices, let weekly = snapshot.allDevices?.weekly {
                return weekly.asCostPeriodMetrics(currency: snapshot.currency, symbol: snapshot.currencySymbol, rate: snapshot.rate)
            }
            return snapshot.weekly
        }()
        let period = useToday ? effectiveToday : effectiveWeekly
        let secondaryPeriod = useToday ? effectiveWeekly : effectiveToday
        let columns: [GridItem] = {
            if width == 0 || width >= 680 {
                return Array(repeating: GridItem(.flexible(), spacing: 10, alignment: .top), count: 4)
            }
            if width >= 360 {
                return Array(repeating: GridItem(.flexible(), spacing: 10, alignment: .top), count: 2)
            }
            return [GridItem(.flexible(), alignment: .top)]
        }()

        return LazyVGrid(columns: columns, alignment: .leading, spacing: 10) {
            apiEquivalentTile(snapshot: snapshot, period: period, secondaryPeriod: secondaryPeriod, isToday: useToday)
            cacheSavedTile(period: period)
            planPaybackTile(snapshot: snapshot, showingAllDevices: showingAllDevices)
            burnRateTile(burnRate: snapshot.burnRate)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func apiEquivalentTile(
        snapshot: CostSummarySnapshot,
        period: CostPeriodMetrics,
        secondaryPeriod: CostPeriodMetrics,
        isToday: Bool
    ) -> some View {
        let dark = colorScheme == .dark
        let available = snapshot.supportedCurrencies.isEmpty ? CostFormatting.allCurrencies : snapshot.supportedCurrencies
        let primaryList = CostFormatting.primaryCurrencies.filter { available.contains($0) }
        let extraList = CostFormatting.allCurrencies.filter { available.contains($0) && !primaryList.contains($0) }
            + available.filter { !CostFormatting.allCurrencies.contains($0) && !primaryList.contains($0) }
        let periodCaption = isToday ? tr("Today") : tr("Last 7 days")
        let secondaryText = isToday
            ? tr("7d %@", secondaryPeriod.apiEquivalentDisplay)
            : tr("Today %@", secondaryPeriod.apiEquivalentDisplay)

        return VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 5) {
                Image(systemName: "dollarsign.circle.fill")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(PageTint.tokens)
                Text(tr("API equivalent"))
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Menu {
                    ForEach(primaryList, id: \.self) { code in
                        Button {
                            costModel.setCurrency(code)
                        } label: {
                            HStack {
                                Text("\(code) · \(CostFormatting.currencySymbol(for: code).trimmingCharacters(in: .whitespaces))")
                                if code == costModel.currency {
                                    Image(systemName: "checkmark")
                                }
                            }
                        }
                    }
                    if !extraList.isEmpty {
                        Divider()
                        Menu(tr("More currencies")) {
                            ForEach(extraList, id: \.self) { code in
                                Button {
                                    costModel.setCurrency(code)
                                } label: {
                                    HStack {
                                        Text("\(code) · \(CostFormatting.currencySymbol(for: code).trimmingCharacters(in: .whitespaces))")
                                        if code == costModel.currency {
                                            Image(systemName: "checkmark")
                                        }
                                    }
                                }
                            }
                        }
                    }
                } label: {
                    Text("\(costModel.currency) ▾")
                        .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(Capsule().fill(Color.primary.opacity(dark ? 0.1 : 0.065)))
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
                .help(tr("Display currency"))
                .accessibilityLabel(tr("Display currency"))
            }

            Text(period.apiEquivalentDisplay)
                .font(.system(size: 22, weight: .semibold, design: .rounded))
                .monospacedDigit()
                .tracking(-0.4)
                .lineLimit(1)
                .minimumScaleFactor(0.75)

            Text("\(periodCaption) · \(secondaryText)")
                .font(.system(size: 10.5))
                .monospacedDigit()
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .truncationMode(.tail)
        }
        .padding(13)
        .frame(maxWidth: .infinity, minHeight: 88, alignment: .topLeading)
        .background(GlassCardBackground(cornerRadius: 14, tint: glassTint))
        .overlay(GlassSheen(cornerRadius: 14))
    }

    private func cacheSavedTile(period: CostPeriodMetrics) -> some View {
        let dark = colorScheme == .dark
        let hasCacheData = period.cacheHitRate != nil || period.netCacheSavingsUsd > 0
        let hitRate = period.cacheHitRate.map { min(1, max(0, $0)) }

        return VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 5) {
                Image(systemName: "bolt.shield.fill")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(cachedInputColor)
                Text(tr("Cache saved"))
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let hitRate, hitRate >= 0.01 {
                    Text(tr("%@ hit", formatPercent(hitRate * 100)))
                        .font(.system(size: 9.5, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(dark ? Color(red: 0.62, green: 0.78, blue: 1.0) : Color(red: 0.16, green: 0.42, blue: 0.86))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(cachedInputColor.opacity(dark ? 0.18 : 0.13)))
                }
            }

            Text(hasCacheData ? period.netCacheSavingsDisplay : "—")
                .font(.system(size: 22, weight: .semibold, design: .rounded))
                .monospacedDigit()
                .tracking(-0.4)
                .foregroundStyle(hasCacheData ? .primary : .secondary)
                .lineLimit(1)
                .minimumScaleFactor(0.75)

            Text(hasCacheData ? tr("Net prompt cache savings") : tr("No cache usage reported"))
                .font(.system(size: 10.5))
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .truncationMode(.tail)
        }
        .padding(13)
        .frame(maxWidth: .infinity, minHeight: 88, alignment: .topLeading)
        .background(GlassCardBackground(cornerRadius: 14, tint: glassTint))
        .overlay(GlassSheen(cornerRadius: 14))
    }

    private func planPaybackTile(snapshot: CostSummarySnapshot, showingAllDevices: Bool = true) -> some View {
        let dark = colorScheme == .dark
        let payback = snapshot.payback.resolved(allDevices: showingAllDevices)
        let hasPlan = payback.monthlyPaidUsd > 0
        let hasManualOverrides = !costModel.manualSubscriptions.isEmpty
        let showsAutoBadge = hasPlan && (payback.autoDetectedCount ?? 0) > 0 && !hasManualOverrides
        let multipleText = CostFormatting.formatPaybackMultiple(payback.valueMultiple)
        let badgeTint = payback.positiveRoi ? PageTint.payAsYouGo : warningText
        let usageText = CostFormatting.formatCurrency(payback.monthlyUsageUsd * snapshot.rate, currency: snapshot.currency, symbol: snapshot.currencySymbol)
        let paidText = CostFormatting.formatCurrency(payback.monthlyPaidUsd * snapshot.rate, currency: snapshot.currency, symbol: snapshot.currencySymbol)
        let subline = payback.isRolling30d
            ? tr("30d %@ vs %@/mo", usageText, paidText)
            : tr("%@ value vs %@/mo", usageText, paidText)

        return Button {
            showPlanCosts = true
        } label: {
            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 5) {
                    Image(systemName: "chart.line.uptrend.xyaxis.circle.fill")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(PageTint.payAsYouGo)
                    Text(tr("Plan payback"))
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    if showsAutoBadge {
                        Text(tr("Auto"))
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(PageTint.payAsYouGo)
                            .padding(.horizontal, 5.5)
                            .padding(.vertical, 1.5)
                            .background(Capsule().fill(PageTint.payAsYouGo.opacity(dark ? 0.16 : 0.11)))
                            .lineLimit(1)
                            .fixedSize()
                    }
                    Spacer(minLength: 4)
                    Image(systemName: "slider.horizontal.3")
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundStyle(.tertiary)
                }

                if hasPlan, let multipleText {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(multipleText)
                            .font(.system(size: 22, weight: .semibold, design: .rounded))
                            .monospacedDigit()
                            .tracking(-0.4)
                            .foregroundStyle(badgeTint)
                            .lineLimit(1)
                            .minimumScaleFactor(0.75)
                    }
                    Text(subline)
                        .font(.system(size: 10.5))
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                } else {
                    Text("—")
                        .font(.system(size: 22, weight: .semibold, design: .rounded))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    Text(tr("Track plan cost"))
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(PageTint.payAsYouGo)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(PageTint.payAsYouGo.opacity(dark ? 0.16 : 0.11)))
                }
            }
            .padding(13)
            .frame(maxWidth: .infinity, minHeight: 88, alignment: .topLeading)
            .background(GlassCardBackground(cornerRadius: 14, tint: glassTint))
            .overlay(GlassSheen(cornerRadius: 14))
            .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(.plain)
        .help(tr("Plan costs"))
    }

    private func burnRateTile(burnRate: BurnRateSnapshot) -> some View {
        let active = !burnRate.idle && burnRate.tokensPerMinute > 0
        let formatted = CostFormatting.formatBurnRate(burnRate)

        return VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
                ZStack {
                    if active && !reduceMotion {
                        Circle()
                            .fill(PageTint.payAsYouGo.opacity(burnPulse ? 0.08 : 0.34))
                            .frame(width: burnPulse ? 13 : 8, height: burnPulse ? 13 : 8)
                    }
                    Circle()
                        .fill(active ? PageTint.payAsYouGo : Color.secondary.opacity(0.42))
                        .frame(width: 6.5, height: 6.5)
                }
                .frame(width: 13, height: 13)
                .onAppear {
                    guard active, !reduceMotion else { return }
                    withAnimation(.easeInOut(duration: 1.6).repeatForever(autoreverses: true)) {
                        burnPulse = true
                    }
                }
                .onChange(of: active) { _, isNowActive in
                    if isNowActive && !reduceMotion {
                        withAnimation(.easeInOut(duration: 1.6).repeatForever(autoreverses: true)) {
                            burnPulse = true
                        }
                    } else {
                        burnPulse = false
                    }
                }

                Text(tr("Live burn rate"))
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Spacer(minLength: 4)
            }

            Text(formatted.headline)
                .font(.system(size: 22, weight: .semibold, design: .rounded))
                .monospacedDigit()
                .tracking(-0.4)
                .foregroundStyle(active ? .primary : .secondary)
                .lineLimit(1)
                .minimumScaleFactor(0.7)

            Text(active ? (formatted.detail ?? tr("Active session")) : tr("No recent token activity"))
                .font(.system(size: 10.5))
                .monospacedDigit()
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .truncationMode(.tail)
        }
        .padding(13)
        .frame(maxWidth: .infinity, minHeight: 88, alignment: .topLeading)
        .background(GlassCardBackground(cornerRadius: 14, tint: glassTint))
        .overlay(GlassSheen(cornerRadius: 14))
    }

    // MARK: - Connected Machines Strip

    private func connectedMachinesStrip(_ fleet: FleetSummarySnapshot) -> some View {
        let dark = colorScheme == .dark
        return HStack(spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "desktopcomputer")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(PageTint.sync)
                Text(tr("%d machines", fleet.devices.count))
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            }
            .fixedSize()

            FlowLayout(spacing: 6, lineSpacing: 4) {
                ForEach(fleet.devices) { device in
                    HStack(spacing: 5) {
                        Circle()
                            .fill(device.stale ? Color.orange.opacity(0.85) : PageTint.payAsYouGo)
                            .frame(width: 6, height: 6)
                        Text(device.hostname)
                            .font(.system(size: 11, weight: .medium))
                            .lineLimit(1)
                        if device.todayTokens > 0 {
                            Text(formatTokens(device.todayTokens))
                                .font(.system(size: 10.5))
                                .monospacedDigit()
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(Color.primary.opacity(dark ? 0.08 : 0.055)))
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(GlassCardBackground(cornerRadius: 12, tint: glassTint))
        .overlay(GlassSheen(cornerRadius: 12))
        .accessibilityElement(children: .combine)
        .accessibilityLabel(tr("Connected machines"))
    }

    // MARK: - Provider Share Strip

    private func providerShareStrip(_ shares: [ProviderTokenShare]) -> some View {
        let dark = colorScheme == .dark
        let grandTotal = shares.reduce(0) { $0 + $1.tokens }
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline) {
                Text(tr("Provider share"))
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(.secondary)
                Spacer(minLength: 8)
                Text(formatTokens(grandTotal))
                    .font(.system(size: 12, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
            }

            GeometryReader { geometry in
                let gap: CGFloat = 2
                let room = max(0, geometry.size.width - CGFloat(max(0, shares.count - 1)) * gap)
                HStack(spacing: gap) {
                    ForEach(shares) { share in
                        let tint = providerQuotaTint(share.provider, dark: dark)
                        let dimmed = hoveredShareId != nil && hoveredShareId != share.id
                        Rectangle()
                            .fill(tint.opacity(dimmed ? 0.3 : 0.92))
                            .frame(width: max(4, room * CGFloat(share.fraction)))
                            .contentShape(Rectangle())
                            .onHover { inside in
                                let next = inside ? share.id : (hoveredShareId == share.id ? nil : hoveredShareId)
                                if reduceMotion { hoveredShareId = next } else {
                                    withAnimation(.easeOut(duration: 0.14)) { hoveredShareId = next }
                                }
                            }
                            .help("\(share.provider.cardTitle) · \(formatPercent(share.fraction * 100)) · \(formatTokens(share.tokens))")
                    }
                }
                .clipShape(Capsule())
            }
            .frame(height: 9)

            FlowLayout(spacing: 14, lineSpacing: 5) {
                ForEach(shares) { share in
                    let tint = providerQuotaTint(share.provider, dark: dark)
                    let dimmed = hoveredShareId != nil && hoveredShareId != share.id
                    HStack(spacing: 6) {
                        Circle().fill(tint).frame(width: 7, height: 7)
                        Text(share.provider.cardTitle)
                            .fontWeight(.medium)
                            .foregroundStyle(.primary)
                        Text(formatPercent(share.fraction * 100))
                            .fontWeight(.semibold)
                            .foregroundStyle(tint)
                        Text("·")
                            .foregroundStyle(.tertiary)
                        Text(formatTokens(share.tokens))
                            .foregroundStyle(.secondary)
                    }
                    .font(.system(size: 11))
                    .monospacedDigit()
                    .opacity(dimmed ? 0.45 : 1)
                    .onHover { inside in
                        let next = inside ? share.id : (hoveredShareId == share.id ? nil : hoveredShareId)
                        if reduceMotion { hoveredShareId = next } else {
                            withAnimation(.easeOut(duration: 0.14)) { hoveredShareId = next }
                        }
                    }
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 13)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(GlassCardBackground(cornerRadius: 14, tint: glassTint))
        .overlay(GlassSheen(cornerRadius: 14))
    }

    // MARK: - Breakdown Header & Cards

    private var breakdownHeader: some View {
        HStack(spacing: 8) {
            Text(tr("Breakdown by source"))
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(.secondary)
            Button { showMethodology.toggle() } label: {
                Image(systemName: "questionmark.circle")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                    .frame(width: 22, height: 22)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(tr("About token layers"))
            .accessibilityLabel(tr("About token layers"))
            .popover(isPresented: $showMethodology, arrowEdge: .bottom) {
                Text(tr("The three layers are never added together. The first two are recorded by this Mac's logs or by a provider; the third only multiplies a limit's percentage by its capacity. Input includes cached input and output includes reasoning, so neither is counted twice."))
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(14)
                    .frame(width: 320, alignment: .leading)
            }

            Spacer(minLength: 8)

            ChoiceStrip(
                options: TokenPeriodFilter.allCases,
                selected: activeFilter,
                title: \.title,
                help: \.title,
                choose: { chosenFilter = $0 }
            )
            .font(.system(size: 11))

            Button {
                showPlanCosts = true
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "creditcard")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(PageTint.payAsYouGo)
                    Text(tr("Plan costs"))
                        .font(.system(size: 11, weight: .medium))
                }
                .padding(.horizontal, 9)
                .frame(height: 24)
                .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color.primary.opacity(0.07)))
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            .buttonStyle(.plain)
            .help(tr("Plan costs"))

            Menu {
                ForEach(UsageExportFormat.allCases) { format in
                    Button(format.menuTitle) {
                        Task { await costModel.exportUsage(format: format) }
                    }
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "square.and.arrow.up")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(PageTint.history)
                    Text(tr("Export"))
                        .font(.system(size: 11, weight: .medium))
                }
                .padding(.horizontal, 9)
                .frame(height: 24)
                .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color.primary.opacity(0.07)))
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .disabled(costModel.isExporting)
            .help(tr("Export"))

            if let openLeague {
                Button(action: openLeague) {
                    HStack(spacing: 5) {
                        Image(systemName: "trophy")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(PageTint.league)
                        Text(tr("Leaderboard & Heatmap"))
                            .font(.system(size: 11, weight: .medium))
                        Image(systemName: "arrow.up.right")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 9)
                    .frame(height: 24)
                    .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color.primary.opacity(0.07)))
                    .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
                .help(tr("Open BurnBoard"))
            }
        }
        .padding(.horizontal, 2)
    }

    private func breakdownGrid(_ rows: [TokenEntry]) -> some View {
        let columns = rows.count == 1
            ? [GridItem(.flexible(), alignment: .top)]
            : [GridItem(.adaptive(minimum: 360), spacing: 12, alignment: .top)]
        return LazyVGrid(columns: columns, alignment: .leading, spacing: 12) {
            ForEach(rows) { entry in
                TokenProviderBreakdownCard(
                    provider: entry.provider,
                    layer: entry.layer,
                    showPeriodPill: activeFilter == .all || entry.layer.periodId != "today",
                    glassTint: glassTint
                )
            }
        }
    }

    private func emptyBreakdownCard(hasAnyLayers: Bool) -> some View {
        VStack(spacing: 10) {
            Text(tr("No token records in this view yet"))
                .font(.system(size: 12.5))
                .foregroundStyle(.secondary)
            if hasAnyLayers && activeFilter != .all {
                Button(tr("Show all layers")) { chosenFilter = .all }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 28)
        .padding(.horizontal, 16)
        .background(GlassCardBackground(cornerRadius: 14, tint: glassTint))
        .overlay(GlassSheen(cornerRadius: 14))
    }
}

// One per-provider glass breakdown card inside TokenUsagePage.
private struct TokenProviderBreakdownCard: View {
    let provider: UsageProvider
    let layer: TokenEstimate
    let showPeriodPill: Bool
    let glassTint: Double
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let dark = colorScheme == .dark
        let accent = providerQuotaTint(provider, dark: dark)
        let composition = tokenComposition(for: [layer])
        let models = (layer.models ?? [])
            .compactMap { model in model.estimatedTokens.map { (model, $0) } }
            .sorted { $0.1 > $1.1 }
            .prefix(5)
        let largestModel = models.first?.1 ?? 1
        let modelSum = max(composition.total, models.reduce(0) { $0 + $1.1 }, 1)

        VStack(alignment: .leading, spacing: 12) {
            // Header: brand emblem + source/basis pills + hero total.
            HStack(alignment: .center, spacing: 10) {
                GlassLogo(provider: provider, size: 30)
                VStack(alignment: .leading, spacing: 4) {
                    Text(provider.nameBesideMark)
                        .font(.system(size: 13.5, weight: .semibold))
                        .lineLimit(1)
                    FlowLayout(spacing: 5, lineSpacing: 3) {
                        metaPill(tokenBasisLabel(layer.basis))
                        if showPeriodPill {
                            metaPill(tokenPeriodLabel(layer))
                        }
                        if let sessions = layer.sessionCount {
                            metaPill(sessions == 1 ? tr("1 session") : tr("%d sessions", Int(sessions)))
                        }
                    }
                }
                Spacer(minLength: 8)
                VStack(alignment: .trailing, spacing: 2) {
                    Text((layer.estimated == true ? "≈" : "") + formatTokens(layer.totalTokens ?? 0))
                        .font(.system(size: 21, weight: .semibold, design: .rounded))
                        .monospacedDigit()
                        .tracking(-0.3)
                        .lineLimit(1)
                    if let share = composition.cacheShare, share >= 0.01 {
                        Text(tr("%@ cached", formatPercent(share * 100)))
                            .font(.system(size: 10, weight: .medium))
                            .monospacedDigit()
                            .foregroundStyle(dark ? Color(red: 0.62, green: 0.78, blue: 1.0) : Color(red: 0.16, green: 0.42, blue: 0.86))
                    }
                }
            }

            if let note = layer.coverageNote {
                HStack(alignment: .top, spacing: 5) {
                    Image(systemName: "info.circle")
                        .font(.system(size: 10))
                        .foregroundStyle(.tertiary)
                        .padding(.top, 1.5)
                    Text(trCollectorMessage(note))
                        .font(.system(size: 10.5))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            // Composition capsule + concentric recessed metric strip.
            if composition.hasBreakdown {
                VStack(alignment: .leading, spacing: 8) {
                    TokenCompositionBar(composition: composition, height: 8)
                    HStack(spacing: 0) {
                        if let cached = composition.cached {
                            metricCell(color: cachedInputColor.opacity(0.88), label: tr("Cached"), value: formatTokens(cached))
                            metricDivider
                            metricCell(color: freshInputColor, label: tr("New input"), value: formatTokens(composition.fresh))
                        } else {
                            metricCell(color: freshInputColor, label: tr("Input"), value: formatTokens(composition.input))
                        }
                        metricDivider
                        metricCell(color: outputColor, label: tr("Output"), value: formatTokens(composition.output))
                        if composition.reasoning > 0 {
                            metricDivider
                            metricCell(color: outputColor.opacity(0.55), label: tr("Reasoning"), value: formatTokens(composition.reasoning))
                        }
                    }
                    .padding(.vertical, 8)
                    .padding(.horizontal, 6)
                    .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(dark ? 0.055 : 0.04)))
                }
            }

            // Top models mini-bar list.
            if !models.isEmpty {
                VStack(alignment: .leading, spacing: 7) {
                    Divider().opacity(0.45)
                    Text(tr("Top models"))
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.secondary)
                    ForEach(Array(models), id: \.0.id) { model, tokens in
                        let barFraction = min(1, max(0, tokens / max(largestModel, 1)))
                        let sharePercent = min(100, max(0, tokens / modelSum * 100))
                        HStack(spacing: 8) {
                            Text(model.label)
                                .font(.system(size: 11, weight: .medium))
                                .lineLimit(1)
                                .truncationMode(.middle)
                                .frame(minWidth: 110, maxWidth: 175, alignment: .leading)
                                .help(model.label)
                            GeometryReader { geometry in
                                ZStack(alignment: .leading) {
                                    Capsule().fill(Color.primary.opacity(0.08))
                                    Capsule()
                                        .fill(LinearGradient(colors: [accent.opacity(0.75), accent], startPoint: .leading, endPoint: .trailing))
                                        .frame(width: max(3, geometry.size.width * CGFloat(barFraction)))
                                }
                            }
                            .frame(height: 5.5)
                            .accessibilityHidden(true)
                            Text(formatPercent(sharePercent))
                                .font(.system(size: 10))
                                .monospacedDigit()
                                .foregroundStyle(.secondary)
                                .frame(minWidth: 30, alignment: .trailing)
                            Text(formatTokens(tokens))
                                .font(.system(size: 11, weight: .semibold))
                                .monospacedDigit()
                                .frame(minWidth: 46, alignment: .trailing)
                        }
                        .accessibilityElement(children: .combine)
                    }
                }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .background(GlassCardBackground(cornerRadius: 14, tint: glassTint))
        .overlay(GlassSheen(cornerRadius: 14))
    }

    private func metaPill(_ text: String) -> some View {
        Text(text)
            .font(.system(size: 10, weight: .medium))
            .monospacedDigit()
            .foregroundStyle(.secondary)
            .padding(.horizontal, 6.5)
            .padding(.vertical, 2)
            .background(Capsule().fill(Color.primary.opacity(0.065)))
    }

    private func metricCell(color: Color, label: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 4) {
                Circle().fill(color).frame(width: 5.5, height: 5.5)
                Text(label)
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Text(value)
                .font(.system(size: 12.5, weight: .semibold))
                .monospacedDigit()
                .lineLimit(1)
                .minimumScaleFactor(0.85)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 6)
    }

    private var metricDivider: some View {
        Rectangle()
            .fill(Color.primary.opacity(0.08))
            .frame(width: 1, height: 22)
    }
}

// MARK: - Plan Costs Sheet

struct PlanCostsSheet: View {
    @ObservedObject var costModel: CostAndExportModel
    var initialProvider: String? = nil
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard

    @State private var draftEntries: [SubscriptionEntry] = []
    @State private var preservedTopUpEntries: [SubscriptionEntry] = []
    @State private var editingEntryID: String?
    @State private var selectedProvider = "codex"
    @State private var planLabel = ""
    @State private var amountText = "20"
    @State private var selectedCurrency = "USD"
    @State private var selectedInterval = "month"
    @State private var validationMessage: String?

    private var visibleInferredEntries: [SubscriptionEntry] {
        let overriddenProviders = Set(draftEntries.map { accountBaseID($0.provider) })
        return costModel.inferredSubscriptions.filter { !overriddenProviders.contains(accountBaseID($0.provider)) }
    }

    private var unpricedActiveProviders: [ProviderPaybackEntry] {
        let pricedProviders = Set((draftEntries + visibleInferredEntries).map { normalizeLimitProvider($0.provider) })
        let rows = costModel.cost?.payback.byProvider ?? []
        return rows
            .filter { row in
                row.usageCostUsd > 0 && row.monthlyPaidUsd <= 0 && !pricedProviders.contains(normalizeLimitProvider(row.provider))
            }
            .sorted { $0.usageCostUsd > $1.usageCostUsd }
    }

    private func usageHint(for providerId: String) -> String? {
        let norm = normalizeLimitProvider(providerId)
        guard let row = costModel.cost?.payback.byProvider.first(where: { normalizeLimitProvider($0.provider) == norm }),
              row.usageCostUsd > 0 else { return nil }
        let code = costModel.currency
        let rate = costModel.cost?.rate ?? CostFormatting.floorRates[code] ?? 1.0
        let symbol = costModel.cost?.currencySymbol ?? CostFormatting.currencySymbol(for: code)
        let usage = CostFormatting.formatCurrency(row.usageCostUsd * rate, currency: code, symbol: symbol)
        if let multiple = CostFormatting.formatPaybackMultiple(row.valueMultiple) {
            return tr("30d %@", usage) + " · " + multiple
        }
        return tr("30d %@", usage)
    }

    private var monthlyTotalDisplay: String {
        let totalUsd = CostFormatting.monthlyEquivalentUsd(for: draftEntries + visibleInferredEntries)
        let code = costModel.currency
        let rate = costModel.cost?.rate ?? CostFormatting.floorRates[code] ?? 1.0
        let symbol = costModel.cost?.currencySymbol ?? CostFormatting.currencySymbol(for: code)
        return CostFormatting.formatCurrency(totalUsd * rate, currency: code, symbol: symbol)
    }

    var body: some View {
        let dark = colorScheme == .dark
        let inferred = visibleInferredEntries
        let unpricedActive = unpricedActiveProviders
        let hasAnyPlans = !draftEntries.isEmpty || !inferred.isEmpty
        let includesCloud = costModel.cost?.payback.includesCloudDevices == true

        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(tr("Plan costs"))
                            .font(.system(size: 15, weight: .semibold))
                        if includesCloud {
                            Text(tr("All linked devices · rolling 30d"))
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(PageTint.sync)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(Capsule().fill(PageTint.sync.opacity(dark ? 0.18 : 0.11)))
                        }
                    }
                    Text(tr("Track monthly or yearly plan prices to calculate your API value payback."))
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                if hasAnyPlans {
                    Text(tr("Total: %@/mo", monthlyTotalDisplay))
                        .font(.system(size: 11, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(PageTint.payAsYouGo)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(Capsule().fill(PageTint.payAsYouGo.opacity(dark ? 0.18 : 0.12)))
                }
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if !inferred.isEmpty {
                        VStack(alignment: .leading, spacing: 7) {
                            HStack(spacing: 5) {
                                Image(systemName: "sparkles")
                                    .font(.system(size: 10.5, weight: .semibold))
                                    .foregroundStyle(PageTint.payAsYouGo)
                                Text(tr("Auto-detected from active plans"))
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(.secondary)
                            }
                            .padding(.horizontal, 2)

                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(Array(inferred.enumerated()), id: \.element.id) { index, entry in
                                    if index > 0 { Divider().opacity(0.45) }
                                    inferredSubscriptionRow(entry, dark: dark)
                                }
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 4)
                            .background(GlassCardBackground(cornerRadius: 12, tint: glassTint))
                            .overlay(GlassSheen(cornerRadius: 12))
                        }
                    }

                    if draftEntries.isEmpty && inferred.isEmpty {
                        VStack(spacing: 6) {
                            Text(tr("No plans tracked yet"))
                                .font(.system(size: 12.5, weight: .medium))
                            Text(tr("Add a subscription below to compare your monthly spend against API-equivalent token value."))
                                .font(.system(size: 11))
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 18)
                        .padding(.horizontal, 14)
                        .background(GlassCardBackground(cornerRadius: 12, tint: glassTint))
                        .overlay(GlassSheen(cornerRadius: 12))
                    } else if !draftEntries.isEmpty {
                        VStack(alignment: .leading, spacing: 7) {
                            if !inferred.isEmpty {
                                Text(tr("Custom plan costs"))
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 2)
                            }
                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(Array(draftEntries.enumerated()), id: \.element.id) { index, entry in
                                    if index > 0 { Divider().opacity(0.45) }
                                    subscriptionRow(entry)
                                }
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 4)
                            .background(GlassCardBackground(cornerRadius: 12, tint: glassTint))
                            .overlay(GlassSheen(cornerRadius: 12))
                        }
                    }

                    if !unpricedActive.isEmpty {
                        VStack(alignment: .leading, spacing: 7) {
                            HStack(spacing: 5) {
                                Image(systemName: "clock.arrow.circlepath")
                                    .font(.system(size: 10.5, weight: .semibold))
                                    .foregroundStyle(PageTint.sync)
                                Text(tr("Active in last 30 days (no plan price)"))
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(.secondary)
                            }
                            .padding(.horizontal, 2)

                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(Array(unpricedActive.enumerated()), id: \.element.id) { index, row in
                                    if index > 0 { Divider().opacity(0.45) }
                                    unpricedProviderRow(row)
                                }
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 4)
                            .background(GlassCardBackground(cornerRadius: 12, tint: glassTint))
                            .overlay(GlassSheen(cornerRadius: 12))
                        }
                    }

                    planEditorForm
                }
                .padding(.trailing, 2)
            }

            if let message = validationMessage ?? costModel.subscriptionError {
                Text(message)
                    .font(.system(size: 11))
                    .foregroundStyle(warningText)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(spacing: 8) {
                Spacer()
                Button(tr("Cancel")) { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button(costModel.isSavingSubscriptions ? tr("Saving…") : tr("Save")) {
                    Task {
                        let manualOnly = (draftEntries + preservedTopUpEntries).filter { $0.source != "auto" }
                        let ok = await costModel.saveSubscriptions(manualOnly)
                        if ok { dismiss() }
                    }
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(costModel.isSavingSubscriptions)
            }
        }
        .padding(18)
        .frame(width: 530, height: 560)
        .onAppear {
            draftEntries = costModel.subscriptions.entries.filter { $0.kind == "subscription" && $0.source != "auto" }
            preservedTopUpEntries = costModel.subscriptions.entries.filter { $0.kind != "subscription" && $0.source != "auto" }
            selectedCurrency = costModel.currency
            if let initialProvider {
                let rawBase = accountBaseID(initialProvider).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                let normalized = normalizeLimitProvider(initialProvider)
                if CostFormatting.planProviderOptions.contains(where: { $0.id == rawBase }) {
                    selectedProvider = rawBase
                } else if CostFormatting.planProviderOptions.contains(where: { $0.id == normalized }) {
                    selectedProvider = normalized
                } else if !rawBase.isEmpty {
                    selectedProvider = rawBase
                }
            }
            costModel.subscriptionError = nil
        }
    }

    private func unpricedProviderRow(_ row: ProviderPaybackEntry) -> some View {
        let providerTitle = CostFormatting.providerDisplayName(row.provider)
        let code = costModel.currency
        let rate = costModel.cost?.rate ?? CostFormatting.floorRates[code] ?? 1.0
        let symbol = costModel.cost?.currencySymbol ?? CostFormatting.currencySymbol(for: code)
        let usage = CostFormatting.formatCurrency(row.usageCostUsd * rate, currency: code, symbol: symbol)

        return HStack(spacing: 10) {
            ProviderLogo(
                id: row.provider,
                name: providerTitle,
                shortName: String(providerTitle.prefix(2)).uppercased(),
                accent: CostFormatting.providerAccent(row.provider),
                size: 22
            )

            VStack(alignment: .leading, spacing: 2) {
                Text(providerTitle)
                    .font(.system(size: 12.5, weight: .medium))
                    .lineLimit(1)
                Text(tr("30d %@", usage))
                    .font(.system(size: 10.5))
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            Spacer(minLength: 8)

            Button(tr("Set price")) {
                editingEntryID = nil
                selectedProvider = normalizeLimitProvider(row.provider)
                if let firstPreset = costModel.presets(for: selectedProvider).first {
                    planLabel = firstPreset.label
                    amountText = CostFormatting.formatEditableAmount(minor: firstPreset.amountMinor)
                    selectedCurrency = firstPreset.currency
                    selectedInterval = firstPreset.interval
                } else {
                    planLabel = ""
                }
                validationMessage = nil
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
        }
        .padding(.vertical, 7)
    }

    private func inferredSubscriptionRow(_ entry: SubscriptionEntry, dark: Bool) -> some View {
        let providerTitle = CostFormatting.providerDisplayName(entry.provider)
        let formattedPrice = CostFormatting.formatMinorAmount(entry.amountMinor, currency: entry.currency)
        let priceLine = entry.interval == "year" ? tr("%@/yr", formattedPrice) : tr("%@/mo", formattedPrice)
        let subtitleParts = [entry.label.isEmpty ? nil : entry.label, priceLine, usageHint(for: entry.provider)].compactMap { $0 }

        return HStack(spacing: 10) {
            ProviderLogo(
                id: entry.provider,
                name: providerTitle,
                shortName: String(providerTitle.prefix(2)).uppercased(),
                accent: CostFormatting.providerAccent(entry.provider),
                size: 22
            )

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(providerTitle)
                        .font(.system(size: 12.5, weight: .medium))
                        .lineLimit(1)
                    Text(tr("Auto"))
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(PageTint.payAsYouGo)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(PageTint.payAsYouGo.opacity(dark ? 0.16 : 0.11)))
                        .fixedSize()
                }
                Text(subtitleParts.joined(separator: " · "))
                    .font(.system(size: 10.5))
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            Spacer(minLength: 8)

            Button(tr("Customize")) {
                beginCustomizing(entry)
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
        }
        .padding(.vertical, 7)
    }

    private func subscriptionRow(_ entry: SubscriptionEntry) -> some View {
        let providerTitle = CostFormatting.providerDisplayName(entry.provider)
        let displayTitle = entry.label.isEmpty ? providerTitle : entry.label
        let formattedPrice = CostFormatting.formatMinorAmount(entry.amountMinor, currency: entry.currency)
        let priceLine = entry.interval == "year" ? tr("%@/yr", formattedPrice) : tr("%@/mo", formattedPrice)

        return HStack(spacing: 10) {
            ProviderLogo(
                id: entry.provider,
                name: providerTitle,
                shortName: String(providerTitle.prefix(2)).uppercased(),
                accent: CostFormatting.providerAccent(entry.provider),
                size: 22
            )

            VStack(alignment: .leading, spacing: 2) {
                Text(displayTitle)
                    .font(.system(size: 12.5, weight: .medium))
                    .lineLimit(1)
                Text(([providerTitle, priceLine, usageHint(for: entry.provider)].compactMap { $0 }).joined(separator: " · "))
                    .font(.system(size: 10.5))
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            Spacer(minLength: 8)

            Toggle(entry.active ? tr("Active") : tr("Paused"), isOn: Binding(
                get: { entry.active },
                set: { newValue in
                    if let idx = draftEntries.firstIndex(where: { $0.id == entry.id }) {
                        draftEntries[idx].active = newValue
                    }
                }
            ))
            .toggleStyle(.switch)
            .controlSize(.mini)
            .labelsHidden()
            .help(entry.active ? tr("Active") : tr("Paused"))

            Button(tr("Edit")) {
                beginEditing(entry)
            }
            .buttonStyle(.borderless)
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(.secondary)

            Button {
                draftEntries.removeAll { $0.id == entry.id }
                if editingEntryID == entry.id { resetForm() }
            } label: {
                Image(systemName: "trash")
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .frame(width: 22, height: 22)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .help(tr("Remove"))
            .accessibilityLabel(tr("Remove"))
        }
        .padding(.vertical, 7)
        .opacity(entry.active ? 1 : 0.58)
    }

    private var pickerProviderOptions: [PlanProviderOption] {
        if CostFormatting.planProviderOptions.contains(where: { $0.id == selectedProvider }) {
            return CostFormatting.planProviderOptions
        }
        return CostFormatting.planProviderOptions + [
            PlanProviderOption(id: selectedProvider, title: selectedProvider, defaultPlanLabel: selectedProvider, accent: "#8E8E93")
        ]
    }

    private var planEditorForm: some View {
        let dark = colorScheme == .dark
        let presets = costModel.presets(for: selectedProvider)
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(editingEntryID == nil ? tr("Add plan") : tr("Edit plan"))
                    .font(.system(size: 12, weight: .semibold))
                Spacer()
                if editingEntryID != nil {
                    Button(tr("Cancel")) { resetForm() }
                        .buttonStyle(.borderless)
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                }
            }

            HStack(spacing: 10) {
                Text(tr("Provider"))
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                    .frame(width: 72, alignment: .leading)
                Picker(tr("Provider"), selection: $selectedProvider) {
                    ForEach(pickerProviderOptions) { option in
                        Text(option.title).tag(option.id)
                    }
                }
                .labelsHidden()
                .frame(maxWidth: .infinity, alignment: .leading)
            }

            if !presets.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text(tr("Official plans"))
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                    FlowLayout(spacing: 6, lineSpacing: 6) {
                        ForEach(presets) { preset in
                            presetChip(preset, dark: dark)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.top, 1)
            }

            HStack(spacing: 10) {
                Text(tr("Plan name"))
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                    .frame(width: 72, alignment: .leading)
                TextField(defaultPlaceholderLabel, text: $planLabel)
                    .textFieldStyle(.roundedBorder)
            }

            HStack(spacing: 10) {
                Text(tr("Amount"))
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                    .frame(width: 72, alignment: .leading)
                HStack(spacing: 8) {
                    TextField("20", text: $amountText)
                        .textFieldStyle(.roundedBorder)
                        .monospacedDigit()
                        .frame(width: 110)

                    Picker(tr("Currency"), selection: $selectedCurrency) {
                        ForEach(CostFormatting.allCurrencies, id: \.self) { code in
                            Text(code).tag(code)
                        }
                    }
                    .labelsHidden()
                    .frame(width: 84)

                    Picker(tr("Billing cycle"), selection: $selectedInterval) {
                        Text(tr("Monthly")).tag("month")
                        Text(tr("Yearly")).tag("year")
                    }
                    .labelsHidden()
                    .pickerStyle(.segmented)
                }
            }

            HStack {
                Spacer()
                Button(editingEntryID == nil ? tr("Add plan") : tr("Update plan")) {
                    commitForm()
                }
                .controlSize(.small)
            }
        }
        .padding(13)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(Color.primary.opacity(dark ? 0.055 : 0.04))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Color.primary.opacity(dark ? 0.09 : 0.08), lineWidth: 1)
        )
    }

    private func presetChip(_ preset: OfficialPlanPreset, dark: Bool) -> some View {
        let matched = Self.matchesPreset(
            preset,
            label: planLabel,
            amountText: amountText,
            currency: selectedCurrency,
            interval: selectedInterval
        )
        return Button {
            applyPreset(preset)
        } label: {
            HStack(spacing: 4) {
                if matched {
                    Image(systemName: "checkmark")
                        .font(.system(size: 9, weight: .bold))
                        .foregroundStyle(PageTint.payAsYouGo)
                }
                Text(preset.label)
                    .font(.system(size: 11, weight: matched ? .semibold : .medium))
                    .foregroundStyle(Color.primary.opacity(matched ? 1 : 0.88))
                Text("·")
                    .font(.system(size: 10.5))
                    .foregroundStyle(.tertiary)
                Text(preset.compactPriceDisplay)
                    .font(.system(size: 11, weight: matched ? .semibold : .regular))
                    .monospacedDigit()
                    .foregroundStyle(matched ? PageTint.payAsYouGo : .secondary)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 4.5)
            .background(
                Capsule().fill(
                    matched
                        ? PageTint.payAsYouGo.opacity(dark ? 0.18 : 0.12)
                        : Color.primary.opacity(dark ? 0.075 : 0.05)
                )
            )
            .overlay(
                Capsule().strokeBorder(
                    matched
                        ? PageTint.payAsYouGo.opacity(dark ? 0.58 : 0.48)
                        : Color.primary.opacity(dark ? 0.11 : 0.09),
                    lineWidth: 1
                )
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }

    static func parseAmountMinor(_ text: String) -> Int? {
        let cleaned = text
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: ",", with: ".")
        guard let major = Double(cleaned), major.isFinite, major >= 0 else { return nil }
        return Int((major * 100.0).rounded())
    }

    static func matchesPreset(
        _ preset: OfficialPlanPreset,
        label: String,
        amountText: String,
        currency: String,
        interval: String
    ) -> Bool {
        guard let amountMinor = parseAmountMinor(amountText) else { return false }
        return label.trimmingCharacters(in: .whitespacesAndNewlines).caseInsensitiveCompare(preset.label) == .orderedSame
            && amountMinor == preset.amountMinor
            && CostFormatting.normalizeCurrency(currency) == preset.currency
            && interval == preset.interval
    }

    private func applyPreset(_ preset: OfficialPlanPreset) {
        planLabel = preset.label
        amountText = preset.amountInputText
        selectedCurrency = preset.currency
        selectedInterval = preset.interval
        validationMessage = nil
    }

    private var defaultPlaceholderLabel: String {
        CostFormatting.planProviderOptions.first { $0.id == selectedProvider }?.defaultPlanLabel ?? selectedProvider
    }

    private func beginCustomizing(_ entry: SubscriptionEntry) {
        editingEntryID = nil
        selectedProvider = entry.provider
        planLabel = entry.label
        let major = Double(entry.amountMinor) / 100.0
        amountText = major.truncatingRemainder(dividingBy: 1) == 0
            ? String(Int(major))
            : String(format: "%.2f", major)
        selectedCurrency = entry.currency
        selectedInterval = entry.interval
        validationMessage = nil
    }

    private func beginEditing(_ entry: SubscriptionEntry) {
        editingEntryID = entry.id
        selectedProvider = entry.provider
        planLabel = entry.label
        let major = Double(entry.amountMinor) / 100.0
        amountText = major.truncatingRemainder(dividingBy: 1) == 0
            ? String(Int(major))
            : String(format: "%.2f", major)
        selectedCurrency = entry.currency
        selectedInterval = entry.interval
        validationMessage = nil
    }

    private func resetForm() {
        editingEntryID = nil
        planLabel = ""
        amountText = "20"
        selectedCurrency = costModel.currency
        selectedInterval = "month"
        validationMessage = nil
    }

    private func commitForm() {
        guard let amountMinor = Self.parseAmountMinor(amountText) else {
            validationMessage = tr("Enter a valid non-negative amount.")
            return
        }
        validationMessage = nil
        let trimmedLabel = planLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedLabel = trimmedLabel.isEmpty ? defaultPlaceholderLabel : trimmedLabel

        if let editingEntryID, let idx = draftEntries.firstIndex(where: { $0.id == editingEntryID }) {
            draftEntries[idx].provider = selectedProvider
            draftEntries[idx].label = resolvedLabel
            draftEntries[idx].amountMinor = amountMinor
            draftEntries[idx].currency = selectedCurrency
            draftEntries[idx].interval = selectedInterval
            draftEntries[idx].source = "manual"
        } else {
            draftEntries.append(
                SubscriptionEntry(
                    provider: selectedProvider,
                    label: resolvedLabel,
                    kind: "subscription",
                    currency: selectedCurrency,
                    amountMinor: amountMinor,
                    interval: selectedInterval,
                    intervalCount: 1,
                    startDate: CostFormatting.todayISODate(),
                    active: true,
                    source: "manual"
                )
            )
        }
        resetForm()
    }
}
