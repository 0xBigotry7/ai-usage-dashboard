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

// Claude Code and Codex are the sources whose tokens come from this Mac's logs.
// An account signed in here only to read its limits has no logs here, so its
// missing tokens say nothing about what the account can report.
// Left out are readings that may never have looked at those logs: a status line
// or a local quota file holds only limits, and a remote snapshot's logs would be
// on the other machine.
func countsTokensFromLocalLogs(_ provider: UsageProvider) -> Bool {
    ["claude", "codex"].contains(accountBaseID(provider.id))
        && !["status_line", "local_cache", "remote_snapshot"].contains(provider.sourceKind)
}

// Why a source shows no tokens.
func noTokensText(_ provider: UsageProvider) -> String {
    countsTokensFromLocalLogs(provider)
        ? tr("No recent tokens for %@ in this Mac's logs. Limits cover the whole account, wherever it is used; tokens are counted only from logs on this Mac.", provider.name)
        : tr("%@ reports only how much of each limit is used, not tokens.", provider.name)
}

// The note under the token table: which sources have no row in it, and why.
func tokenTableNote(plans: [UsageProvider], prepaid: [UsageProvider]) -> String? {
    let silent = plans.filter { tokenLayers($0).isEmpty }
    let unlogged = silent.filter(countsTokensFromLocalLogs)
    let percentOnly = silent.filter { !countsTokensFromLocalLogs($0) }
    func names(_ plans: [UsageProvider]) -> String {
        plans.map(\.name).formatted(.list(type: .and).locale(AppLanguage.current.locale))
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
    case "api_usage": return tr("Official API records")
    case "quota_percentage": return tr("Worked out from the limit")
    default: return tr("Other")
    }
}

// Cached and new input are two strengths of one blue, because both are input.
private let cachedInputColor = Color(red: 0.47, green: 0.63, blue: 1.0)
private let outputColor = Color(red: 0.88, green: 0.64, blue: 0.23)

// One layer: its period and basis, the total, what it is made of, and the
// models that used it.
struct TokenLayerView: View {
    let layer: TokenEstimate
    let accent: Color

    var body: some View {
        // A source that reports no cached figure has said nothing about its
        // split: its input is drawn as one piece, not as "nothing cached".
        let cached = layer.cachedInputTokens
        let input = layer.inputTokens ?? 0
        let fresh = max(0, input - (cached ?? 0))
        let output = layer.outputTokens ?? 0
        let models = (layer.models ?? []).compactMap { model in model.estimatedTokens.map { (model, $0) } }
            .sorted { $0.1 > $1.1 }.prefix(6)
        let largest = models.first?.1 ?? 1
        VStack(alignment: .leading, spacing: 7) {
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
            if (cached ?? 0) + fresh + output > 0 {
                GeometryReader { geometry in
                    let cachedPart = max(0, cached ?? 0)
                    let total = cachedPart + fresh + output
                    let activeSegments = (cached != nil && cachedPart > 0 ? 1 : 0) + (fresh > 0 ? 1 : 0) + (output > 0 ? 1 : 0)
                    let room = max(0, geometry.size.width - CGFloat(max(0, activeSegments - 1)))
                    HStack(spacing: 1) {
                        if cached != nil, cachedPart > 0 {
                            Rectangle().fill(cachedInputColor.opacity(0.85)).frame(width: room * cachedPart / total)
                        }
                        if fresh > 0 {
                            Rectangle().fill(cachedInputColor.opacity(0.42)).frame(width: room * fresh / total)
                        }
                        if output > 0 {
                            Rectangle().fill(outputColor).frame(width: room * output / total)
                        }
                    }
                }
                .frame(height: 7)
                .clipShape(Capsule())
                .accessibilityHidden(true)
                FlowLayout(spacing: 12, lineSpacing: 3) {
                    if let cached {
                        swatch(cachedInputColor.opacity(0.85), tr("Cached input %@", formatTokens(cached)))
                        swatch(cachedInputColor.opacity(0.42), tr("New input %@", formatTokens(fresh)))
                    } else {
                        swatch(cachedInputColor.opacity(0.42), tr("Input %@", formatTokens(input)))
                    }
                    swatch(outputColor, tr("Output %@", formatTokens(output)))
                    if let reasoning = layer.reasoningOutputTokens, reasoning > 0 {
                        Text(tr("(reasoning %@, counted in output)", formatTokens(reasoning)))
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

// The window's token page: the three layers summed across sources, then
// every layer of every source in one table.
struct TokenUsagePage: View {
    let plans: [UsageProvider]
    let prepaid: [UsageProvider]
    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard
    @State private var width: CGFloat = 0

    private struct Entry {
        let provider: UsageProvider
        let layer: TokenEstimate
    }

    // An API record beats this Mac's logs for the same period, as on the web.
    private func recorded(_ period: String) -> [Entry] {
        plans.compactMap { provider in
            let matches = tokenLayers(provider).filter {
                $0.periodId == period && ($0.basis == "api_usage" || $0.basis == "session_logs")
            }
            return (matches.first { $0.basis == "api_usage" } ?? matches.first).map { Entry(provider: provider, layer: $0) }
        }
    }

    // A week of records: the subscription cycle where a source's logs know when
    // it began, otherwise the last seven days. Each line of the tile says which.
    private var recordedThisWeek: [Entry] {
        let cycle = recorded("weekly_cycle"), rolling = recorded("rolling_7d")
        return plans.compactMap { plan in
            cycle.first { $0.provider.id == plan.id } ?? rolling.first { $0.provider.id == plan.id }
        }
    }

    private var converted: [Entry] {
        plans.compactMap { provider in
            tokenLayers(provider).first { $0.basis == "quota_percentage" && ($0.capacityTokens ?? 0) > 0 }
                .map { Entry(provider: provider, layer: $0) }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            // Side by side at one height where they fit, else one above another.
            let tiles = Group {
                tile(tr("Recorded today"), recorded("today"), empty: tr("No token records for today yet"))
                tile(tr("Recorded this week"), recordedThisWeek, empty: tr("No token records for this week yet"), namesPeriod: true)
                tile(tr("Worked out from limits"), converted, empty: tr("No source has a calibrated capacity, so nothing is worked out."))
            }
            Group {
                if width == 0 || width >= 640 {
                    HStack(alignment: .top, spacing: 10) { tiles }
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    VStack(spacing: 10) { tiles }
                }
            }
            .frame(maxWidth: .infinity)
            .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
            Text(tr("The three layers are never added together. The first two are recorded by this Mac's logs or by a provider; the third only multiplies a limit's percentage by its capacity. Input includes cached input and output includes reasoning, so neither is counted twice."))
                .font(.system(size: 11)).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            table
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(GlassCardBackground(tint: glassTint))
                .overlay(GlassSheen())
        }
    }

    private func tile(_ title: String, _ entries: [Entry], empty: String, namesPeriod: Bool = false) -> some View {
        let total = entries.reduce(0) { $0 + ($1.layer.totalTokens ?? 0) }
        let covered = Set(entries.map(\.provider.id))
        let missing = plans.filter { !covered.contains($0.id) }.map(\.name)
        // Why the sum carries "≈", each reason once, as on the web.
        var notes: [String] = []
        for note in entries.compactMap(\.layer.coverageNote) where !notes.contains(note) { notes.append(note) }
        let caption = entries.isEmpty ? empty
            : (entries.map { entry in
                ([entry.provider.name, tokenBasisLabel(entry.layer.basis)] + (namesPeriod ? [tokenPeriodLabel(entry.layer)] : []))
                    .joined(separator: " · ")
            }
               + (missing.isEmpty ? [] : [tr("none for %@", missing.formatted(.list(type: .and).locale(AppLanguage.current.locale)))])
               + notes.map(trCollectorMessage))
                .joined(separator: "\n")
        return VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.system(size: 11)).foregroundStyle(.secondary)
            Text(entries.isEmpty ? "—" : (entries.contains { $0.layer.estimated == true } ? "≈" : "") + formatTokens(total))
                .font(.system(size: 24, weight: .semibold)).monospacedDigit()
            Text(caption).font(.system(size: 10.5)).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(14)
        .frame(maxWidth: .infinity, minHeight: 104, maxHeight: .infinity, alignment: .topLeading)
        .background(GlassCardBackground(tint: glassTint))
        .overlay(GlassSheen())
    }

    private var table: some View {
        let rows = plans.flatMap { provider in tokenLayers(provider).map { (provider, $0) } }
        return VStack(alignment: .leading, spacing: 10) {
            // Every column but the models keeps its width, so no heading breaks
            // inside a word; where that is too wide the table slides sideways.
            ViewThatFits(in: .horizontal) {
                grid(rows)
                ScrollView(.horizontal) { grid(rows) }
            }
            if let note = tokenTableNote(plans: plans, prepaid: prepaid) {
                Text(note)
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func grid(_ rows: [(UsageProvider, TokenEstimate)]) -> some View {
        Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 7) {
            GridRow {
                Text(tr("Source"))
                Text(tr("Period"))
                Text(tr("Total")).gridColumnAlignment(.trailing)
                Text(tr("Input")).gridColumnAlignment(.trailing)
                Text(tr("Of which cached")).gridColumnAlignment(.trailing)
                Text(tr("Output")).gridColumnAlignment(.trailing)
                Text(tr("Sessions")).gridColumnAlignment(.trailing)
                Text(tr("Models")).frame(minWidth: 90, alignment: .leading)
            }
            .font(.system(size: 10.5, weight: .semibold)).foregroundStyle(.secondary)
            .fixedSize()
            Divider().gridCellUnsizedAxes(.horizontal)
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                let (provider, layer) = row
                let models = (layer.models ?? []).map(\.label).joined(separator: ", ")
                GridRow {
                    Group {
                        HStack(spacing: 6) {
                            ProviderLogo(provider: provider, size: 16)
                            Text(provider.nameBesideMark)
                        }
                        Text(tokenPeriodLabel(layer))
                        Text((layer.estimated == true ? "≈" : "") + formatTokens(layer.totalTokens ?? 0)).fontWeight(.semibold)
                        Text(layer.inputTokens.map(formatTokens) ?? "—")
                        Text(layer.cachedInputTokens.map(formatTokens) ?? "—")
                        Text(layer.outputTokens.map(formatTokens) ?? "—")
                        Text(layer.sessionCount.map { "\(Int($0))" } ?? "—")
                    }
                    .fixedSize()
                    // Narrow at rest, so that the table is measured without
                    // it, and as wide as the room left once the table fits.
                    Text(models)
                        .lineLimit(1).truncationMode(.tail)
                        .frame(minWidth: 90, idealWidth: 90, maxWidth: .infinity, alignment: .leading)
                        .foregroundStyle(.secondary)
                        .help(models)
                }
                .font(.system(size: 12)).monospacedDigit()
            }
        }
    }
}
