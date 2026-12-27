import SwiftUI

struct ResetFeedToggle: View {
    @ObservedObject private var feed = ResetFeed.shared
    @ObservedObject private var alerts = ResetAnnouncementAlertState.shared
    let stopped: Bool
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            SettingsRow(tr("Reset news and forecasts")) {
                Toggle(tr("Reset news and forecasts"), isOn: Binding(
                    get: { feed.enabled }, set: { feed.setEnabled($0) }
                )).labelsHidden().toggleStyle(.switch).controlSize(.small)
                    .disabled(ProcessInfo.processInfo.arguments.contains("--demo"))
            }
            Text(stopped ? tr("Collection stopped") : tr("Every 5 minutes, ai-resets.sailinglabs.ai receives a request from your IP. No accounts, usage or credentials are sent."))
                .font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if feed.enabled {
                Divider().opacity(0.45).padding(.vertical, 2)
                SettingsRow(tr("Notify on official reset announcements")) {
                    Toggle(tr("Notify on official reset announcements"), isOn: $alerts.notifyEnabled)
                        .labelsHidden().toggleStyle(.switch).controlSize(.small)
                }
                Text(tr("Only for your connected plans when a verified vendor post gives a reset deadline (≥ 80% confidence). Sent once per round."))
                    .font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

struct ResetShortcut: View {
    @ObservedObject private var feed = ResetFeed.shared
    @ObservedObject private var updates = Updater.shared
    let showIcon: Bool
    let providers: [UsageProvider]
    var openSettings: () -> Void = {}
    let open: () -> Void
    var body: some View {
        TimelineView(.everyMinute) { context in
            let now = context.date
            let notice = feed.currentNotices(at: now).first { notice in
                notice.activeScore(now) != nil && providers.contains { provider in
                    notice.pending(for: provider.id) && !provider.isDegraded &&
                    provider.windows.contains { window in
                        ResetPeriod.week.includes(window.id, seconds: window.durationSeconds) &&
                        (parseISO8601(window.resetsAt) ?? .distantPast) > (notice.scheduled ?? .distantFuture)
                    }
                }
            }
            let updatePill = showIcon ? UpdatePillState(updater: updates) : nil
            if showIcon || notice != nil || updatePill != nil {
                HStack(spacing: 7) {
                    if let pill = updatePill {
                        CompactUpdatePill(state: pill) {
                            if pill.canDirectInstall && updates.canInstallDirectly {
                                Task { await updates.installAvailableUpdate() }
                            } else {
                                openSettings()
                            }
                        }
                    }
                    if showIcon || notice != nil {
                        Button(action: open) {
                            HStack(spacing: 5) {
                                Image(systemName: "calendar.badge.clock")
                                if let notice, !showIcon, let score = notice.activeScore(now) {
                                    Text(notice.title + " · " + tr("Scheduled reset") + " " + formatPercent(Double(score)))
                                        .font(.system(size: 11, weight: .medium)).monospacedDigit().lineLimit(1)
                                }
                            }
                            .foregroundStyle(notice == nil ? Color.secondary : Color.orange)
                            .frame(minWidth: 28, minHeight: 28).contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                        .accessibilityLabel(tr("Reset calendar"))
                        .help(notice?.scheduled.map { tr("Expected by %@", resetDateTime($0)) } ?? tr("Reset calendar"))
                        if notice != nil && !showIcon {
                            Link("codex-reset.com", destination: URL(string: "https://codex-reset.com/")!)
                                .font(.system(size: 10)).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                }
            }
        }
    }
}

struct UpcomingReset: Identifiable {
    let provider: UsageProvider
    let window: UsageWindow
    let date: Date
    var id: String { "\(provider.id)/\(window.id)" }
}

func meterName(_ id: String, label: String? = nil) -> String {
    if id == "monthly" { return tr("Monthly") }
    if id == "weekly" || id == "gemini_weekly" || id == "ag_gemini_weekly" { return tr("Weekly") }
    if id == "five_hour" || id == "ag_gemini_5h" || id == "gemini_5h" { return tr("5-hour") }
    return tr(label ?? id)
}

struct ResetCalendarPage: View {
    @ObservedObject var store: UsageStore
    @ObservedObject private var feed = ResetFeed.shared
    @State private var events = [ResetEvent]()
    @State private var unavailable = false
    @State private var loaded = false
    let wide: Bool
    @State private var expanded = false
    @State private var allHistory = false
    @State private var period: ResetPeriod = .week
    @State private var week = 0
    @State private var selected: Date?
    @State private var focusedPoint: String?
    @State private var focusedHistory: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var scheme
    @Environment(\.layoutDirection) private var layoutDirection
    private var accent: Color { scheme == .dark ? PageTint.history : Color(red: 0.03, green: 0.38, blue: 0.6) }
    private var mint: Color { scheme == .dark ? PageTint.payAsYouGo : Color(red: 0, green: 0.42, blue: 0.28) }
    private var motion: Animation? { reduceMotion ? nil : .easeOut(duration: 0.16) }
    private var demo: Bool { ProcessInfo.processInfo.arguments.contains("--demo") }
    private var calendar: Calendar { Calendar.autoupdatingCurrent }

    var body: some View {
        TimelineView(.everyMinute) { _ in
            let now = Date()
            let items = accountTimes(now).filter {
                period.includes($0.window.id, seconds: $0.window.durationSeconds) && $0.date.timeIntervalSince(now) <= period.span
            }
            let notices = period.weekly && feed.enabled && !store.collectionStopped ? feed.currentNotices(at: now).filter { n in
                store.providers.contains { n.matches($0.id) }
            } : []
            let points = ResetPoint.schedule(items, notices, providers: store.providers, now: now, period: period)
            let layout = wide ? AnyLayout(HStackLayout(alignment: .top, spacing: 14))
                              : AnyLayout(VStackLayout(alignment: .leading, spacing: 12))
            VStack(alignment: .leading, spacing: 12) {
                ResetTimeline(now: now, points: points, selection: $focusedPoint, period: $period, wide: wide)
                if period.weekly {
                    ResetPlatformPanel(feed: feed, providers: store.providers, notices: notices,
                                       events: loaded && !unavailable ? cycleEvents : nil, now: now,
                                       stopped: store.collectionStopped, wide: wide)
                }
                layout {
                    upcoming(items, now: now)
                    history(now)
                }
            }
            .frame(maxWidth: .infinity, alignment: .topLeading)
            .onChange(of: period) {
                focusedPoint = nil
                expanded = false
                changeWeek(0)
            }
            .onChange(of: points.map(\.id)) {
                if let focusedPoint, !points.contains(where: { $0.id == focusedPoint }) { self.focusedPoint = nil }
            }
            .onAppear {
                markOfficialResetsSeen(at: now)
            }
            .onChange(of: feed.notices.map(\.id)) {
                markOfficialResetsSeen(at: Date())
            }
        }
        .task(id: store.collectionStopped ? nil : store.lastUpdated) {
            if demo {
                events = Self.examples().filter { event in store.providers.contains { $0.id == event.providerId } }
                loaded = true
                return
            }
            guard !store.collectionStopped else { return }
            feed.refreshIfDue()
            do {
                let rows = try await ResetEvent.read()
                guard !Task.isCancelled else { return }
                events = rows
                unavailable = false
            } catch {
                guard !Task.isCancelled else { return }
                unavailable = true
            }
            loaded = true
        }
    }


    private func markOfficialResetsSeen(at now: Date) {
        guard !demo, feed.enabled, !store.collectionStopped else { return }
        let eligible = ResetAnnouncementAlertPolicy.eligibleNotices(
            from: feed.currentNotices(at: now),
            providers: store.providers,
            now: now
        )
        ResetAnnouncementAlertState.shared.markSeen(eligible)
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }

    private func accountTimes(_ now: Date) -> [UpcomingReset] {
        guard !store.collectionStopped else { return [] }
        return store.providers.filter { !$0.isDegraded && !$0.isPrepaid }.flatMap { provider in
            provider.windows.compactMap { window -> UpcomingReset? in
                guard let date = parseISO8601(window.resetsAt), date > now, window.usedPercent != nil else { return nil }
                return UpcomingReset(provider: provider, window: window, date: date)
            }
        }.sorted { $0.date == $1.date ? $0.id < $1.id : $0.date < $1.date }
    }

    private func upcoming(_ items: [UpcomingReset], now: Date) -> some View {
        SettingsGroup {
            HStack(spacing: 8) {
                Text(tr("Upcoming resets")).font(.system(size: 15, weight: .semibold))
                Spacer()
                note(tr("Account times only"))
            }.padding(.bottom, 5)
            if store.collectionStopped {
                note(tr("Collection stopped"))
            } else if items.isEmpty {
                note(tr("No upcoming reset times available"))
            } else {
                VStack(spacing: 0) {
                    ForEach(items.prefix(expanded ? items.count : 7)) { item in
                        if item.id != items.first?.id { Divider().opacity(0.55).padding(.leading, 45) }
                        upcomingRow(item, now: now)
                    }
                }
                if items.count > 7 {
                    expandButton($expanded)
                }
            }
        }
    }

    private func expandButton(_ expanded: Binding<Bool>) -> some View {
        Button {
            withAnimation(motion) { expanded.wrappedValue.toggle() }
        } label: {
            HStack(spacing: 5) {
                Text(expanded.wrappedValue ? tr("Show less") : tr("Show all"))
                Image(systemName: expanded.wrappedValue ? "chevron.up" : "chevron.down")
            }.frame(maxWidth: .infinity).padding(.vertical, 4).contentShape(Rectangle())
        }.buttonStyle(.plain).font(.system(size: 11, weight: .medium)).foregroundStyle(.secondary)
    }

    private func upcomingRow(_ item: UpcomingReset, now: Date) -> some View {
        let window = item.window
        let meter = meterName(window.id, label: window.label)
        let cycle = item.provider.gauge?.value?.pools.flatMap(\.rings).first { $0.windowId == window.id }?.billingCaption
        let tint = BrandAssets.tint(id: item.provider.id, fallback: item.provider.accent, dark: scheme == .dark)
        let active = focusedPoint == item.id
        return Button {
            focusedPoint = active ? nil : item.id
        } label: {
            HStack(spacing: 10) {
                ProviderLogo(provider: item.provider, size: 29)
                VStack(alignment: .leading, spacing: 5) {
                    Text(item.provider.resetAccountName).font(.system(size: 13, weight: .medium)).lineLimit(1)
                    HStack(spacing: 7) {
                        note(meter).lineLimit(1)
                        Capsule().fill(tint.opacity(0.15)).frame(width: 42, height: 4)
                            .overlay(alignment: .leading) {
                                Capsule().fill(tint).frame(width: 42 * min(1, max(0, (window.remainingPercent ?? 0) / 100)))
                            }
                        Text(formatPercent(window.remainingPercent)).font(.system(size: 11, weight: .medium))
                            .monospacedDigit().foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 2)
                VStack(alignment: .trailing, spacing: 4) {
                    Text(localizedShortDuration(item.date.timeIntervalSince(now)))
                        .font(.system(size: 13, weight: .semibold)).foregroundStyle(active ? accent : .primary)
                    note(resetDateTime(item.date))
                }.monospacedDigit().fixedSize()
            }
            .padding(.horizontal, 6).frame(height: 59)
            .background(RoundedRectangle(cornerRadius: 10).fill(accent.opacity(active ? 0.10 : 0)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(item.provider.resetAccountName), \(meter), \(tr("%@ remaining", formatPercent(window.remainingPercent))), \(localizedShortDuration(item.date.timeIntervalSince(now))), \(resetDateTime(item.date))")
        .accessibilityAddTraits(active ? .isSelected : [])
        .help(cycle ?? (item.provider.name + " · " + meter + " · " + resetDateTime(item.date)))
    }

    private var cycleEvents: [ResetEvent] {
        events.filter { event in
            guard let provider = store.providers.first(where: { $0.id == event.providerId }) else { return false }
            let seconds = provider.windows.first(where: { $0.id == event.windowId })?.durationSeconds
            return period.includes(event.windowId, seconds: seconds)
        }
    }

    private func history(_ now: Date) -> some View {
        let today = calendar.startOfDay(for: now)
        let low = calendar.date(byAdding: .day, value: -7 * week - 6, to: today) ?? today
        let high = calendar.date(byAdding: .day, value: 7, to: low) ?? now
        let existing = cycleEvents
        let filtered = existing.filter { event in
            selected.map { calendar.isDate(event.date, inSameDayAs: $0) }
                ?? (week == 0 || (event.date >= low && event.date < high))
        }
        let early = filtered.filter { $0.kind == "early" }.count
        return SettingsGroup {
            HStack(spacing: 10) {
                Text(tr("On this Mac")).font(.system(size: 15, weight: .semibold))
                    .help(tr("Earlier than scheduled, based on consecutive readings. Times show when this Mac first saw the change."))
                Spacer(minLength: 0)
                if !store.collectionStopped && loaded && !unavailable {
                    summary(tr("Early reset"), early, accent)
                    summary(tr("Quota refill"), filtered.count - early, mint)
                }
            }
            if store.collectionStopped {
                note(tr("Collection stopped"))
            } else if unavailable {
                note(tr("Could not read reset history"))
            } else if !loaded {
                ProgressView().controlSize(.small)
            } else {
                datePicker(now, events: existing)
                if filtered.isEmpty {
                    note(selected == nil ? tr("No early refills observed") : tr("No resets on this day")).padding(.vertical, 10)
                } else {
                    let rows = filtered.prefix(allHistory || selected != nil ? filtered.count : 5)
                    VStack(spacing: 0) {
                        ForEach(rows) { event in
                            if let provider = store.providers.first(where: { $0.id == event.providerId }) {
                                if event.id != filtered.first?.id { Divider().opacity(0.55).padding(.leading, 44) }
                                eventRow(event, provider: provider)
                            }
                        }
                    }
                    if selected == nil && filtered.count > 5 { expandButton($allHistory) }
                }
            }
        }
    }

    private func summary(_ label: String, _ count: Int, _ color: Color) -> some View {
        HStack(spacing: 5) {
            Circle().fill(color).frame(width: 6, height: 6)
            Text(label).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.78)
            Text(String(count)).fontWeight(.semibold).monospacedDigit()
        }.font(.system(size: 11))
    }

    private func datePicker(_ now: Date, events: [ResetEvent]) -> some View {
        let today = calendar.startOfDay(for: now)
        let days = (0...6).compactMap { calendar.date(byAdding: .day, value: $0 - 6 - 7 * week, to: today) }
        return VStack(spacing: 8) {
            HStack(spacing: 6) {
                Button { changeWeek(week + 1) } label: { Image(systemName: "chevron.backward").frame(width: 21, height: 22).contentShape(Rectangle()) }
                    .disabled(week >= 4).help(tr("Previous week")).accessibilityLabel(tr("Previous week"))
                Text(days.first.map(dayLabel) ?? "")
                Text("–")
                Text(days.last.map(dayLabel) ?? "")
                Button { changeWeek(week - 1) } label: { Image(systemName: "chevron.forward").frame(width: 21, height: 22).contentShape(Rectangle()) }
                    .disabled(week == 0).help(tr("Next week")).accessibilityLabel(tr("Next week"))
                Spacer(minLength: 2)
                if selected == nil && week == 0 {
                    note(tr("Last 30 days"))
                } else {
                    Button(tr("All dates")) { changeWeek(0) }.foregroundStyle(accent)
                }
            }.font(.system(size: 11, weight: .medium)).buttonStyle(.plain)
            HStack(spacing: 3) {
                ForEach(days, id: \.self) { day in
                    let records = events.filter { calendar.isDate(day, inSameDayAs: $0.date) }
                    dayButton(day, today: today, records: records)
                }
            }
        }.padding(.top, 3)
    }

    private func changeWeek(_ number: Int) {
        week = min(4, max(0, number))
        selected = nil
        focusedHistory = nil
        allHistory = false
    }

    private func dayButton(_ day: Date, today: Date, records: [ResetEvent]) -> some View {
        let active = selected.map { calendar.isDate(day, inSameDayAs: $0) } ?? false
        let weekday = day.formatted(.dateTime.weekday(.abbreviated).locale(AppLanguage.current.locale))
        return Button {
            selected = active ? nil : day
            focusedHistory = nil
            allHistory = false
        } label: {
            VStack(spacing: 5) {
                Text(weekday).font(.system(size: 10)).foregroundStyle(.secondary).lineLimit(1)
                Text(day.formatted(.dateTime.day().locale(AppLanguage.current.locale)))
                    .font(.system(size: 16, weight: .medium, design: .rounded))
                    .monospacedDigit()
                    .foregroundStyle(day == today || active ? accent : .primary)
                HStack(spacing: 3) {
                    ForEach(records.prefix(4)) { event in
                        Circle().fill(event.kind == "early" ? accent : mint).frame(width: 5, height: 5)
                    }
                }.frame(height: 5)
            }.frame(maxWidth: .infinity).padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: 9).fill(active ? accent.opacity(0.17) : Color.primary.opacity(day == today ? 0.085 : 0.032)))
            .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(accent.opacity(active ? 0.65 : 0), lineWidth: 1))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(day < (calendar.date(byAdding: .day, value: -30, to: today) ?? today))
        .accessibilityLabel(records.isEmpty ? dayLabel(day) : "\(dayLabel(day)), \(records.count == 1 ? tr("1 reset") : tr("%d resets", records.count))")
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private func dayLabel(_ date: Date) -> String {
        date.formatted(.dateTime.month(.abbreviated).day().locale(AppLanguage.current.locale))
    }

    private func eventRow(_ event: ResetEvent, provider: UsageProvider) -> some View {
        let open = event.id == focusedHistory
        let early = event.kind == "early"
        let label = provider.windows.first(where: { $0.id == event.windowId })?.label
        let first = parseISO8601(event.previousResetAt).map { resetDateTime($0) } ?? "—"
        let last = parseISO8601(event.nextResetAt).map { resetDateTime($0) } ?? "—"
        return VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(motion) { focusedHistory = open ? nil : event.id }
            } label: {
                HStack(spacing: 9) {
                    ProviderLogo(provider: provider, size: 28)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(provider.nameBesideMark).font(.system(size: 13, weight: .medium)).lineLimit(1)
                        note(meterName(event.windowId, label: label) + " · " + resetDateTime(event.date))
                    }
                    Spacer(minLength: 3)
                    VStack(alignment: .trailing, spacing: 4) {
                        HStack(spacing: 6) {
                            Text(formatPercent(Double(event.beforeRemaining))).foregroundStyle(.secondary)
                            Image(systemName: "arrow.forward").font(.system(size: 10)).foregroundStyle(.secondary)
                            Text(formatPercent(Double(event.afterRemaining))).fontWeight(.semibold)
                        }.monospacedDigit().font(.system(size: 13))
                        Text(early ? tr("Early reset") : tr("Quota refill"))
                            .font(.system(size: 11)).foregroundStyle(early ? accent : mint)
                    }.fixedSize()
                    Image(systemName: "chevron.forward").font(.system(size: 10, weight: .medium))
                        .foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(open ? (layoutDirection == .rightToLeft ? -90 : 90) : 0))
                }.padding(.horizontal, 5).frame(height: 55).contentShape(Rectangle())
            }.buttonStyle(.plain)
                .help(open ? tr("Hide details") : tr("Show details"))
                .accessibilityHint(open ? tr("Hide details") : tr("Show details"))
                .accessibilityAddTraits(open ? .isSelected : [])
            if open {
                VStack(alignment: .leading, spacing: 6) {
                    detail(tr("As observed on this Mac"), resetDateTime(event.date))
                    detail(early ? tr("Previous reset time") : tr("Reset time unchanged"), first)
                    if early { detail(tr("New reset time"), last) }
                }.padding(.leading, 42).padding(.trailing, 15).padding(.bottom, 12)
            }
        }.background(RoundedRectangle(cornerRadius: 9).fill(Color.primary.opacity(open ? 0.045 : 0)))
    }

    private func detail(_ title: String, _ value: String) -> some View {
        HStack {
            Text(title).foregroundStyle(.secondary)
            Spacer(minLength: 5)
            Text(value).monospacedDigit()
        }.font(.system(size: 11))
    }

    private static func examples() -> [ResetEvent] {
        let now = Date()
        let samples: [(Int, Int, String, Int)] = [
            (1, 442, "codex", 12), (2, 1070, "antigravity", 32), (2, 553, "claude", 48),
            (4, 1245, "codex", 8), (6, 755, "codex", 18), (10, 712, "claude", 22)
        ]
        return samples.map { days, minutes, id, left in
            let start = Calendar.current.startOfDay(for: now)
            let observed = start.addingTimeInterval(Double(minutes * 60 - days * 86_400))
            let old = observed.addingTimeInterval(2 * 86_400)
            let early = id == "codex"
            return ResetEvent(providerId: id, windowId: "weekly", kind: early ? "early" : "refill",
                              observedAt: observed.ISO8601Format(), previousResetAt: old.ISO8601Format(),
                              nextResetAt: (early ? observed.addingTimeInterval(7 * 86_400) : old).ISO8601Format(),
                              beforeRemaining: left, afterRemaining: 100)
        }
    }
}
