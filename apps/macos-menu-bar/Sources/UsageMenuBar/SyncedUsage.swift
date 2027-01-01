import SwiftUI

// Cloud rows have daily UTC counters. They cannot identify the remote
// subscription price, and a second local plan can have the same provider.
struct SyncedCost: Decodable {
    let todayUsd, weeklyUsd, monthlyUsageUsd, rolling30dUsageUsd: Double?
    let partial, monthlyPartial: Bool
    let rolling30dPartial: Bool?
    let asOf, latestUsageDate: String?

    init(
        todayUsd: Double?,
        weeklyUsd: Double?,
        monthlyUsageUsd: Double?,
        rolling30dUsageUsd: Double? = nil,
        partial: Bool,
        monthlyPartial: Bool,
        rolling30dPartial: Bool? = nil,
        asOf: String?,
        latestUsageDate: String?
    ) {
        self.todayUsd = todayUsd
        self.weeklyUsd = weeklyUsd
        self.monthlyUsageUsd = monthlyUsageUsd
        self.rolling30dUsageUsd = rolling30dUsageUsd
        self.partial = partial
        self.monthlyPartial = monthlyPartial
        self.rolling30dPartial = rolling30dPartial
        self.asOf = asOf
        self.latestUsageDate = latestUsageDate
    }

    var paybackUsageUsd: Double? {
        if rolling30dUsageUsd != nil {
            return rolling30dPartial == true ? nil : rolling30dUsageUsd
        }
        return monthlyPartial ? nil : monthlyUsageUsd
    }

    func payback(monthlyUSD: Double) -> Double? {
        guard let value = paybackUsageUsd, value.isFinite, value > 0,
              monthlyUSD.isFinite, monthlyUSD > 0 else { return nil }
        return value / monthlyUSD
    }
}

extension UsageProvider {
    var isCloudCard: Bool {
        sourceKind == "remote_snapshot" && id.range(of: #"--cloud[a-f0-9]{12}$"#, options: .regularExpression) != nil
    }
}

// The price stays on this Mac under the full card ID. It never modifies
// provider-wide subscriptions or the local Overview's spend total.
struct SyncedPlanPrice: View {
    let provider: UsageProvider
    @Binding var price: Double
    @Environment(\.dismiss) private var dismiss
    @State private var amount = ""

    static func parsed(_ text: String) -> Double? {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.isEmpty { return 0 }
        guard value.range(of: #"^[0-9]{1,7}([.,][0-9]{1,2})?$"#, options: .regularExpression) != nil else { return nil }
        return Double(value.replacingOccurrences(of: ",", with: "."))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                GlassLogo(provider: provider, size: 24)
                Text(provider.cardTitle).font(.headline).lineLimit(1)
            }
            HStack {
                Text(tr("Monthly")).font(.callout)
                Spacer()
                TextField("0.00", text: $amount).multilineTextAlignment(.trailing)
                    .frame(width: 110).accessibilityLabel(tr("Amount"))
                Text("USD").foregroundStyle(.secondary)
            }
            Text(tr("Saved on this Mac for this card only. Clear the price to remove it."))
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack {
                Spacer()
                Button(tr("Cancel")) { dismiss() }.keyboardShortcut(.cancelAction)
                Button(tr("Save")) {
                    if let parsed = Self.parsed(amount) { price = parsed; dismiss() }
                }
                .disabled(Self.parsed(amount) == nil).keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: 340)
        .onAppear { amount = price > 0 ? String(format: "%.2f", price) : "" }
    }
}
