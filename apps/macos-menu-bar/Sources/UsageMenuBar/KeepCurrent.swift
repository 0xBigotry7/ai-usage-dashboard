import SwiftUI

// One line in Claude Code's settings, with which it hands over its remaining
// limits while it is used. The collector writes it and takes it out again
// (claude-line.mjs): after a press on "Keep it current", or once by itself, for
// somebody who has no status line. It can be undone under Sources at any time.

// How it stands for one Claude card, from GET /api/sources and from the
// answer to a press. `message` says why something was not done, `idle` why a
// line that is on is of no use.
struct ClaudeLine: Decodable, Equatable {
    let state: String
    var own: Bool? = nil
    var heard: Bool? = nil
    var message: String? = nil
    var idle: String? = nil
    // Due without a press when Claude Code has no status line yet.
    var byItself: Bool? = nil

    var isOn: Bool { state == "on" }
    var canTurnOn: Bool { state == "off" }

    // For the Sources page, which has room for the whole of it.
    var summary: String {
        switch state {
        case "on" where idle != nil: trCollectorMessage(idle!)
        case "on" where heard == false:
            tr("On. Nothing has arrived yet: it comes with Claude Code’s next reply in a terminal. A project or an organization with a status line of its own hands nothing over.")
        case "on": tr("On. The ring updates when you use Claude Code in a terminal.")
        case "off": tr("The Claude ring is as old as the last /usage.")
        default: message.map(trCollectorMessage) ?? ""
        }
    }
}

extension UsageProvider {
    // What the line is known by; nil for a card of another tool or computer.
    var claudeLineCard: String? {
        guard accountBaseID(id) == "claude", sourceKind != "remote_snapshot" else { return nil }
        return id.hasSuffix("--local") ? String(id.dropLast("--local".count)) : id
    }

    // A ring that is missing or old, and not for a fault of another kind.
    var lacksCurrentLimits: Bool {
        state == "ready" ? gauge == nil || isStale : state == "needs_configuration"
    }
}

// The button, or what is on and the way back, and what either has to say.
struct KeepCurrent: View {
    let card: String
    let line: ClaudeLine
    // On a card the words are smaller and the state stands beside "Undo".
    var onCard = false
    // Counts what VoiceOver asks of the card, which is one element and hides
    // the button from it.
    var asked = 0
    @ObservedObject private var sources = SourcesModel.shared
    @State private var open = false
    @State private var working = false
    // What came of the last press, when it is not what was asked for.
    @State private var refused: String?

    var body: some View {
        HStack(spacing: 6) {
            if line.isOn {
                if onCard {
                    Image(systemName: "checkmark.circle.fill").font(.system(size: 10)).foregroundStyle(.green)
                    Text(tr("Switched on")).foregroundStyle(.secondary)
                }
                Button(tr("Undo")) { press(on: false) }
            } else if line.canTurnOn {
                Button(tr("Keep it current")) { ask() }
            }
        }
        .controlSize(.small)
        .font(onCard ? .system(size: 11) : nil)
        .fixedSize()
        .disabled(working)
        .popover(isPresented: $open, arrowEdge: .bottom) { question }
        .onChange(of: asked) { line.isOn ? press(on: false) : ask() }
    }

    private func ask() {
        refused = nil
        open = true
    }

    private var question: some View {
        VStack(alignment: .leading, spacing: 9) {
            if let refused {
                Text(refused).font(.system(size: 12)).fixedSize(horizontal: false, vertical: true)
            } else {
                Text(tr("Keep the Claude ring current?")).font(.system(size: 13, weight: .semibold))
                Text(tr("This adds one line to Claude Code’s settings. Claude Code then hands over its remaining limits while you use it in a terminal. No sign-in is read, and you can undo it under Sources at any time."))
                    .font(.system(size: 12)).fixedSize(horizontal: false, vertical: true)
                Text(line.own == true
                    ? tr("Your own status line shows the same as before. Its entry in the settings is extended, and Undo restores it.")
                    : tr("In Claude Code, some hints below the prompt no longer appear, such as “? for shortcuts”."))
                    .font(.system(size: 12)).fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 8) {
                Spacer()
                if refused != nil {
                    Button(tr("OK")) { open = false }.keyboardShortcut(.defaultAction)
                } else {
                    Button(tr("Cancel")) { open = false }.keyboardShortcut(.cancelAction)
                    Button(tr("Keep it current")) { press(on: true) }.keyboardShortcut(.defaultAction)
                }
            }
            .disabled(working)
        }
        .padding(14)
        .frame(width: 320)
    }

    private func press(on: Bool) {
        working = true
        Task {
            refused = await sources.setClaudeLine(card, on: on)
            working = false
            open = refused != nil
        }
    }
}

