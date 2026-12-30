import SwiftUI

// A newer version of a vendor's command line, as the collector reports it
// (collector/tool-updates.mjs). The app only shows the command that installs
// it: the user runs it, and the mark goes once the newer version is there.
struct ToolUpdate: Decodable, Equatable {
    let name: String
    let installed: String
    let latest: String
    let command: String
    // It will update itself: said in Sources, and not on its cards.
    var auto: Bool? = nil

    var headline: String { tr("%@ %@ is out", name, latest) }
    var summary: String { tr("%@ %@ is out. This Mac has %@.", name, latest, installed) }
}

// The arrow in the mark, on the system's accent colour: white does not show on
// yellow. Worked out as it is drawn, since the accent can change meanwhile.
func updateGlyph(on accent: NSColor) -> NSColor {
    guard let color = accent.usingColorSpace(.sRGB) else { return .white }
    let brightness = 0.2126 * color.redComponent + 0.7152 * color.greenComponent + 0.0722 * color.blueComponent
    return brightness > 0.7 ? NSColor.black.withAlphaComponent(0.85) : .white
}

private let accentGlyph = Color(nsColor: NSColor(name: nil) { appearance in
    var glyph = NSColor.white
    appearance.performAsCurrentDrawingAppearance { glyph = updateGlyph(on: .controlAccentColor) }
    return glyph
})

// On a card, beside its health dot. A click there opens the plan's page, as
// anywhere on the card.
struct UpdateMark: View {
    let update: ToolUpdate

    var body: some View {
        Image(systemName: "arrow.down.circle.fill")
            .font(.system(size: 12, weight: .semibold))
            .symbolRenderingMode(.palette)
            .foregroundStyle(accentGlyph, Color.accentColor)
            .help(update.summary)
            .accessibilityLabel(update.summary)
    }
}

// On a plan's own page, for as long as the older version is installed.
struct UpdateLine: View {
    let update: ToolUpdate

    var body: some View {
        HStack(spacing: 7) {
            UpdateMark(update: update).accessibilityHidden(true)
            let headline = Text(update.headline).font(.system(size: 11.5, weight: .medium)).lineLimit(1)
            // Half of the installed version says nothing; the steps have it too.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 7) {
                    headline
                    Text(tr("This Mac has %@", update.installed)).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                }
                headline
            }
            .help(update.summary)
            Spacer(minLength: 8)
            UpdateButton(update: update)
        }
        .padding(.horizontal, 4)
    }
}

struct UpdateButton: View {
    let update: ToolUpdate
    // The newer version itself, where there is no room for the words.
    var compact = false
    @State private var open = false

    var body: some View {
        Group {
            if compact {
                Button { open = true } label: {
                    HStack(spacing: 3) {
                        UpdateMark(update: update).accessibilityHidden(true)
                        Text(update.latest).font(.system(size: 10.5, design: .monospaced))
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(update.summary)
            } else {
                Button(tr("How to update…")) { open = true }.controlSize(.small)
            }
        }
            .fixedSize()
            .popover(isPresented: $open, arrowEdge: .bottom) {
                TerminalSteps(
                    title: tr("Update %@ in Terminal", update.name),
                    explanation: tr("This Mac has %@; the newest is %@. This app never updates %@ for you. Run this, then come back and choose Check Again.",
                                    update.installed, update.latest, update.name),
                    command: update.command
                ) {
                    open = false
                    Task { await SourcesModel.shared.lookForUpdates(after: 0) }
                }
            }
    }
}
