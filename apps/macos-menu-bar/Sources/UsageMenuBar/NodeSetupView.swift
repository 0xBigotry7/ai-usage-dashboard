import SwiftUI

// In place of the cards while the collector has no Node.js to run on: why, what
// is fetched from where and how far it is, or the button that fetches it.
struct NodeSetupView: View {
    let setup: NodeSetup
    let why: String
    let start: () -> Void

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.system(size: 24))
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            Text(title).font(.system(size: 13, weight: .semibold))
            VStack(spacing: 3) {
                if case .waiting(let problem) = setup {
                    Text(problem.message)
                } else {
                    Text(why)
                    Text(tr("BurnRings keeps a copy from nodejs.org (%@ MB) in %@, for itself alone. No password is needed.",
                            megabytes(PrivateNodeRelease.forThisMac.bytes), "~/.usage-hub/node"))
                }
                if case .asking = setup {
                    Text(tr("If you install Node.js yourself, BurnRings finds it within a minute."))
                }
            }
            .font(.system(size: 11))
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: 480)
            switch setup {
            case .downloading(let received, let total):
                ProgressView(value: min(Double(received), Double(total)), total: Double(total))
                    .frame(width: 240)
                    .accessibilityLabel(title)
                Text(setup.progress ?? "").font(.system(size: 11)).monospacedDigit().foregroundStyle(.secondary)
            case .unpacking:
                ProgressView().controlSize(.small).accessibilityLabel(title)
            case .asking:
                Button(tr("Download Node.js"), action: start).buttonStyle(.borderedProminent).controlSize(.regular)
            case .waiting:
                Button(tr("Try again"), action: start).controlSize(.regular)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 20)
        .padding(.vertical, 24)
    }

    private var symbol: String {
        switch setup {
        case .asking, .downloading, .unpacking: "arrow.down.circle"
        case .waiting: "exclamationmark.triangle"
        }
    }

    private var title: String {
        switch setup {
        case .asking: tr("One part is missing")
        case .downloading: tr("Downloading Node.js…")
        case .unpacking: tr("Checking and unpacking Node.js…")
        case .waiting: tr("Node.js is not here yet")
        }
    }
}

extension NodeSetup {
    // `--demo-node asking` draws one of these without a download.
    init?(demo name: String) {
        switch name {
        case "asking": self = .asking
        case "downloading": self = .downloading(received: 12_000_000, of: PrivateNodeRelease.appleSilicon.bytes)
        case "unpacking": self = .unpacking
        case "offline": self = .waiting(.offline)
        case "unreachable": self = .waiting(.unreachable)
        case "refused": self = .waiting(.refused(503))
        case "mismatch": self = .waiting(.mismatch)
        case "noRoom": self = .waiting(.noRoom)
        case "unusable": self = .waiting(.unusable)
        default: return nil
        }
    }
}
