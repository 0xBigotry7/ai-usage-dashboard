import SwiftUI

extension UsageProvider {
    var resetAccountName: String {
        if let localCardName { return localCardName }
        if let number = accountNumber, accountLabel?.isEmpty != false {
            return plainName + " · " + tr("Account %d", number)
        }
        return nameBesideMark
    }
}

// A platform commitment has its own lane. It never inherits the first
// account's number and cannot override a meter's renewal date.
struct ResetPoint: Identifiable {
    let provider: UsageProvider
    let date: Date
    let category: String
    let notice: ResetNotice?
    let id: String
    var title: String { notice?.title ?? provider.resetAccountName }
    var isPublic: Bool { notice != nil }

    static func schedule(_ items: [UpcomingReset], _ notices: [ResetNotice], providers: [UsageProvider],
                         now: Date, period: ResetPeriod) -> [Self] {
        let account = items.filter {
            period.includes($0.window.id, seconds: $0.window.durationSeconds) &&
            $0.date > now && $0.date.timeIntervalSince(now) <= period.span
        }.map { item in
            Self(provider: item.provider, date: item.date, category: meterName(item.window.id, label: item.window.label),
                 notice: nil, id: item.id)
        }
        let published: [Self] = notices.compactMap { notice in
            guard period.weekly, !notice.conflict, notice.observedAt == nil,
                  notice.kind == .full || notice.kind == .partial,
                  notice.expires.map({ $0 > now }) ?? true,
                  let date = notice.scheduled, date > now, date.timeIntervalSince(now) <= period.span,
                  let provider = providers.first(where: { notice.pending(for: $0.id) }) else { return nil }
            return Self(provider: provider, date: date, category: notice.category, notice: notice, id: notice.id)
        }
        return (account + published).sorted { $0.date == $1.date ? $0.id < $1.id : $0.date < $1.date }
    }
}

extension ResetNotice {
    var category: String {
        switch kind {
        case .full: return tr(scheduled == nil ? "Reset announced" : "Scheduled reset")
        case .partial: return tr("Partial refill")
        case .banked: return tr("Reset credit")
        case .boost: return tr("Boost")
        }
    }
}

struct ResetTimeline: View {
    let now: Date
    let points: [ResetPoint]
    @Binding var selection: String?
    @Binding var period: ResetPeriod
    let wide: Bool
    @State private var hover: String?
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduced
    private var personal: Color { scheme == .dark ? Color(red: 0.46, green: 0.84, blue: 1) : Color(red: 0.04, green: 0.36, blue: 0.62) }
    private var gold: Color { scheme == .dark ? Color(red: 1, green: 0.79, blue: 0.44) : Color(red: 0.58, green: 0.31, blue: 0.04) }
    private var motion: Animation? { reduced ? nil : .easeOut(duration: 0.16) }
    private var visible: ResetPoint? {
        points.first { $0.id == hover } ?? points.first { $0.id == selection }
            ?? points.first { $0.notice?.activeScore(now) != nil } ?? points.first
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            if let point = visible {
                let layout = wide ? AnyLayout(HStackLayout(alignment: .center, spacing: 20))
                                  : AnyLayout(VStackLayout(alignment: .leading, spacing: 12))
                layout {
                    focus(point).frame(width: wide ? 233 : nil)
                    if wide { Divider().frame(height: max(96, CGFloat(points.count * 26))) }
                    scale(point)
                }
            } else {
                HStack(spacing: 8) {
                    Image(systemName: "calendar")
                    Text(tr("No resets in this range"))
                    if period == .day {
                        Button(tr("Show full week")) { change(.week) }.buttonStyle(.link)
                    }
                }.font(.system(size: 12)).foregroundStyle(.secondary).padding(.vertical, 16)
            }
        }
        .padding(.horizontal, wide ? 19 : 14).padding(.vertical, 15)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            let colors = scheme == .dark
                ? [Color(red: 0.09, green: 0.18, blue: 0.26), Color(red: 0.105, green: 0.13, blue: 0.185)]
                : [Color(red: 0.88, green: 0.945, blue: 1), Color(red: 0.95, green: 0.974, blue: 1)]
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(LinearGradient(colors: colors, startPoint: .topLeading, endPoint: .bottomTrailing))
                .overlay(GlassSheen(cornerRadius: 16))
        }
    }

    private func change(_ next: ResetPeriod) {
        hover = nil
        selection = nil
        withAnimation(motion) { period = next }
    }

    private var header: some View {
        HStack(spacing: wide ? 12 : 5) {
            Button { change(.week) } label: {
                HStack(spacing: 5) {
                    Image(systemName: "calendar")
                    Text(tr("Weekly quota"))
                    Text(tr("%d days", 7)).foregroundStyle(period == .week ? personal : Color.secondary)
                }
                .font(.system(size: wide ? 14 : 12, weight: .semibold))
                .foregroundStyle(period == .week ? Color.primary : Color.secondary)
                .padding(.horizontal, 9).frame(height: 27)
                .background(RoundedRectangle(cornerRadius: 8).fill(personal.opacity(period == .week ? 0.13 : 0)))
                .contentShape(Rectangle())
            }
            .help(tr("Show full week")).accessibilityAddTraits(period == .week ? .isSelected : [])
            if period.weekly {
                Button { change(period == .day ? .week : .day) } label: {
                    HStack(spacing: 3) {
                        Image(systemName: period == .day ? "minus.magnifyingglass" : "plus.magnifyingglass")
                        Text(wide ? tr("24 hours") : "24h")
                    }
                    .padding(.horizontal, 5).frame(height: 26)
                    .foregroundStyle(period == .day ? personal : Color.secondary)
                    .background(RoundedRectangle(cornerRadius: 7).fill(personal.opacity(period == .day ? 0.14 : 0)))
                    .contentShape(Rectangle())
                }
                .help(tr(period == .day ? "Show full week" : "View next 24 hours"))
                .accessibilityAddTraits(period == .day ? .isSelected : [])
            }
            Spacer(minLength: 0)
            if wide {
                legend(publicEvent: false)
                if points.contains(where: \.isPublic) { legend(publicEvent: true) }
                Divider().frame(height: 13)
            }
            alternative(.month, tr("Monthly quota"))
            alternative(.session, tr("5-hour quota"))
        }
        .font(.system(size: 11.5, weight: .medium)).buttonStyle(.plain).lineLimit(1).minimumScaleFactor(0.78)
    }

    private func alternative(_ value: ResetPeriod, _ title: String) -> some View {
        Button { change(value) } label: {
            Text(title).foregroundStyle(period == value ? personal : Color.secondary)
                .padding(.horizontal, 6).frame(height: 26)
                .background(RoundedRectangle(cornerRadius: 7).fill(personal.opacity(period == value ? 0.14 : 0)))
                .contentShape(Rectangle())
        }.accessibilityAddTraits(period == value ? .isSelected : [])
    }

    private func legend(publicEvent: Bool) -> some View {
        HStack(spacing: 5) {
            marker(publicEvent, side: 6)
            Text(tr(publicEvent ? "Public estimate" : "Account reset")).foregroundStyle(.secondary)
        }
    }

    private func focus(_ point: ResetPoint) -> some View {
        let score = point.notice?.activeScore(now)
        let tint = point.isPublic ? gold : personal
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                logo(point, size: 22)
                Text(point.title).font(.system(size: 14, weight: .semibold)).lineLimit(1)
                if let score {
                    Text(formatPercent(Double(score))).font(.system(size: 12, weight: .semibold)).monospacedDigit()
                        .foregroundStyle(gold).help(tr("Announcement confidence") + " · codex-reset.com")
                }
                Text(point.category).font(.system(size: 11, weight: .medium)).foregroundStyle(tint)
                    .lineLimit(1).minimumScaleFactor(0.8)
                Spacer(minLength: 0)
                if selection != nil {
                    Button { hover = nil; selection = nil } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) }
                        .buttonStyle(.plain).help(tr("Back to the next reset")).accessibilityLabel(tr("Back to the next reset"))
                }
            }
            Text(countdown(point.date.timeIntervalSince(now)))
                .lineLimit(1).minimumScaleFactor(0.62).monospacedDigit()
                .accessibilityLabel(tr(point.isPublic ? "Time until the announcement deadline" : "Time until reset")
                                     + " · " + localizedShortDuration(point.date.timeIntervalSince(now)))
            HStack(spacing: 6) {
                Text(point.isPublic ? tr("Check by %@", resetDateTime(point.date, now: now)) :
                         tr("Reset time") + " · " + resetDateTime(point.date, now: now))
                    .font(.system(size: 11.5, weight: .medium)).lineLimit(1).minimumScaleFactor(0.78)
                if let source = point.notice?.link {
                    Link(destination: source) { Image(systemName: "arrow.up.right").font(.system(size: 11, weight: .semibold)) }
                        .foregroundStyle(tint).help(tr("Source post")).accessibilityLabel(tr("Source post"))
                }
            }.foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .animation(motion, value: point.id)
    }

    @ViewBuilder private func logo(_ item: ResetPoint, size: CGFloat) -> some View {
        if item.isPublic {
            ProviderLogo(id: item.provider.id, name: item.title, shortName: item.provider.shortName,
                         accent: item.provider.accent, size: size)
        } else {
            ProviderLogo(provider: item.provider, size: size)
        }
    }

    private func countdown(_ seconds: TimeInterval) -> AttributedString {
        guard seconds.isFinite else { return AttributedString("—") }
        var text = AttributedString()
        var digits = false
        for character in localizedShortDuration(max(60, seconds)) {
            let numeric = character.isNumber
            if digits != numeric, !text.characters.isEmpty, !character.isWhitespace, text.characters.last?.isWhitespace != true {
                text += AttributedString("\u{2009}")
            }
            var part = AttributedString(String(character))
            part.font = numeric ? .system(size: wide ? 35 : 29, weight: .medium, design: .rounded) : .system(size: 15, weight: .medium)
            part.foregroundColor = numeric ? Color.primary : Color.secondary
            text += part
            digits = numeric
        }
        return text
    }


    private var nameWidth: CGFloat { wide ? 148 : 111 }
    private var stampWidth: CGFloat { wide ? 94 : 74 }
    private var rowHeight: CGFloat { wide ? 27 : 29 }

    private func scale(_ point: ResetPoint) -> some View {
        VStack(spacing: 0) {
            ForEach(points) { item in
                lane(item, active: point.id == item.id)
            }
            axis.frame(height: 21)
                .padding(.leading, nameWidth + 10).padding(.trailing, stampWidth + 10)
        }
        .background(alignment: .topLeading) {
            guides.frame(height: CGFloat(points.count) * rowHeight)
                .padding(.leading, nameWidth + 10).padding(.trailing, stampWidth + 10)
        }
        .environment(\.layoutDirection, .leftToRight)
    }

    private func lane(_ item: ResetPoint, active: Bool) -> some View {
        let color = item.isPublic ? gold : personal
        let fraction = min(1, max(0, item.date.timeIntervalSince(now) / period.span))
        let name = !wide && item.provider.localCardName == nil && item.provider.accountNumber != nil && item.provider.accountLabel == nil
            ? item.provider.plainName + " #" + String(item.provider.accountNumber ?? 1) : item.title
        let label = item.isPublic ? item.title + " · " + tr("Public estimate") : name
        let style = Date.FormatStyle.dateTime.locale(AppLanguage.current.locale)
        let stamp = item.date.formatted(period.days == 1 ? style.hour().minute() : style.month(.defaultDigits).day().hour().minute())
        let description = "\(item.title) · \(item.category) · \(resetDateTime(item.date, now: now))"
        return Button {
            hover = nil
            selection = selection == item.id ? nil : item.id
        } label: {
            HStack(spacing: 0) {
                HStack(spacing: 6) {
                    logo(item, size: 17)
                    Text(label).font(.system(size: 11.5, weight: active ? .semibold : .medium))
                        .lineLimit(1).minimumScaleFactor(0.80).truncationMode(.middle)
                        .foregroundStyle(item.isPublic ? gold : Color.primary)
                }.frame(width: nameWidth, alignment: .leading)
                GeometryReader { proxy in
                    let width = proxy.size.width
                    let end = width * fraction
                    let y = proxy.size.height / 2
                    Path { p in
                        p.move(to: CGPoint(x: 0, y: y))
                        p.addLine(to: CGPoint(x: width, y: y))
                    }.stroke(Color.primary.opacity(0.11), lineWidth: 1)
                    Path { p in
                        p.move(to: CGPoint(x: 0, y: y))
                        p.addLine(to: CGPoint(x: end, y: y))
                    }
                    .stroke(color.opacity(active ? 0.94 : 0.55),
                            style: StrokeStyle(lineWidth: active ? 2 : 1.5, lineCap: .round, dash: item.isPublic ? [3, 3] : []))
                    marker(item.isPublic, side: active ? 8.5 : 6.5)
                        .background { Circle().fill(color.opacity(active ? 0.18 : 0)).frame(width: 18, height: 18) }
                        .position(x: end, y: y)
                }.padding(.horizontal, 10)
                Text(stamp).monospacedDigit().font(.system(size: wide ? 11.5 : 10.5, weight: .medium))
                    .foregroundStyle(active || item.isPublic ? color : Color.secondary)
                    .lineLimit(1).minimumScaleFactor(0.7).frame(width: stampWidth, alignment: .trailing)
            }
            .frame(height: rowHeight)
            .background(RoundedRectangle(cornerRadius: 6).fill(color.opacity(active ? 0.07 : 0)).padding(.horizontal, -5))
            .contentShape(Rectangle())
        }.buttonStyle(.plain)
        .onHover { inside in
            if inside { hover = item.id } else if hover == item.id { hover = nil }
        }
        .help(description).accessibilityLabel(description).accessibilityAddTraits(active ? .isSelected : [])
    }

    private var divisions: Int { period.days == 7 ? 7 : 4 }

    private var guides: some View {
        Canvas { c, size in
            for index in 0...divisions {
                let x = size.width * CGFloat(index) / CGFloat(divisions)
                var p = Path()
                p.move(to: CGPoint(x: x, y: 0))
                p.addLine(to: CGPoint(x: x, y: size.height))
                c.stroke(p, with: .color(.primary.opacity(index == 0 ? 0.24 : 0.11)),
                         style: StrokeStyle(lineWidth: 0.8, dash: index == 0 ? [] : [2, 3]))
            }
        }.allowsHitTesting(false)
    }

    private var axis: some View {
        Canvas { c, size in
            for index in 0...divisions {
                let step = size.width / CGFloat(divisions)
                if step < 52 && index != 0 && index != divisions && (index != divisions / 2 || size.width < 155) { continue }
                let date = now.addingTimeInterval(period.span * Double(index) / Double(divisions))
                let format = period.days == 1 ? Date.FormatStyle.dateTime.hour().minute() : Date.FormatStyle.dateTime.month(.defaultDigits).day()
                let title = index == 0 ? tr("Now") : date.formatted(format.locale(AppLanguage.current.locale))
                let anchor: UnitPoint = index == 0 ? .leading : index == divisions ? .trailing : .center
                let text = Text(title).font(.system(size: 10, weight: .medium)).monospacedDigit().foregroundColor(.secondary)
                c.draw(text, at: CGPoint(x: CGFloat(index) * step, y: 12), anchor: anchor)
            }
        }.allowsHitTesting(false)
    }

    private func marker(_ isPublic: Bool, side: CGFloat) -> some View {
        RoundedRectangle(cornerRadius: isPublic ? 1.5 : side / 2)
            .fill(isPublic ? gold : personal).frame(width: side, height: side)
            .rotationEffect(.degrees(isPublic ? 45 : 0))
    }
}
