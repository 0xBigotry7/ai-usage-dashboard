import AppKit
import SwiftUI
import WidgetKit

// Draws every size and state of the desktop widget to PNG files, with made-up
// readings: `node scripts/render-widget.mjs <folder>`. The system adds the
// plate, the margin and, in its one-colour modes, the desaturation; what is
// drawn here for those is an approximation of a Mac desktop.

@MainActor
private enum Preview {
    static let now = Date()
    static let sizes: [(WidgetSize, String, CGSize)] = [
        (.small, "small", CGSize(width: 170, height: 170)),
        (.medium, "medium", CGSize(width: 364, height: 170)),
        (.large, "large", CGSize(width: 364, height: 382)),
    ]

    static func limit(_ caption: String, _ tag: String, _ left: Double, _ hours: Double, _ window: Double, pool: Int = 0, allowance: String? = nil, scope: String? = nil) -> WidgetLimit {
        WidgetLimit(pool: pool, allowance: allowance, scope: scope, caption: caption, tag: tag, remaining: left,
                    reset: now.addingTimeInterval(hours * 3_600).formatted(.iso8601), dayOnly: false, seconds: window * 3_600)
    }

    static func plan(_ id: String, _ name: String, _ tier: String, _ limits: [WidgetLimit], hoursOld: Double = 0, accent: String? = nil) -> WidgetPool {
        WidgetPool(id: id, name: name, plan: tier, accent: accent, remaining: limits[0].remaining, reset: limits[0].reset, dayOnly: false,
                   stale: hoursOld > 0, readAt: now.addingTimeInterval(-hoursOld * 3_600).formatted(.iso8601), limits: limits)
    }

    // Besides the plain ones: `aged` has one low plan last read 40 minutes
    // ago, `outage` a collector that has reached no provider since then, and
    // `stale` and `away` a collector that has been gone for three hours. The
    // third line has a single plan each, for the words of every kind of limit.
    static let states = ["normal", "fast", "low", "out", "worst", "aged", "outage", "stale", "away", "two",
                         "full", "month", "session", "part", "day", "one", "starting", "setup", "offline", "disabled"]

    static func reading(_ state: String) -> WidgetReading {
        let codex: Double = ["fast": 34, "low": 18, "out": 0, "aged": 5, "away": 5, "outage": 40, "stale": 40][state] ?? 63
        let away = state == "stale" || state == "away"
        let old: Double = away ? 3 : state == "outage" ? 0.67 : 0
        if state == "setup" { return WidgetReading(date: now, answered: now, connected: 0) }
        if state == "starting" { return WidgetReading(starting: true, date: now, answered: now, connected: 0) }
        if state == "disabled" { return WidgetReading(enabled: false, date: now, answered: now) }
        if state == "offline" { return WidgetReading(offline: true, date: now) }
        if state == "worst" { return worst }
        let single: [String: WidgetPool] = [
            "full": plan("codex", "OpenAI Codex", "Pro", [limit("This week", "Wk", 100, 167, 168), limit("This session", "5h", 100, 4.9, 5)]),
            "month": plan("opencode-go", "OpenCode Go", "Go", [limit("This month", "Mo", 71, 288, 720)]),
            "session": plan("kimi", "Kimi Code", "Allegretto", [limit("This week", "Wk", 82, 130, 168), limit("This session", "5h", 12, 3.5, 5)], hoursOld: 1.6),
            "part": plan("antigravity", "Antigravity", "Ultra", [limit("This week", "Wk", 41, 30, 168, allowance: "Gemini"), limit("This week", "Wk", 22, 60, 168, pool: 1, allowance: "Claude")]),
            "day": worst.pools[2],
        ]
        if let pool = single[state] { return WidgetReading(date: now, answered: now, pools: [pool], connected: 1) }
        let pools = [
            plan("codex", "OpenAI Codex", "Pro", [limit("This week", "Wk", codex, 74, 168), limit("This session", "5h", 72, 3.2, 5)], hoursOld: state == "aged" ? 0.67 : old),
            plan("claude", "Claude Code", "Max 20x", [limit("This week", "Wk", 64, 102, 168), limit("Fable this week", "Fable", 70, 102, 168, scope: "Fable"), limit("This session", "5h", 88, 4.1, 5)], hoursOld: old),
            plan("opencode-go", "OpenCode Go", "Go", [limit("This month", "Mo", 71, 288, 720)], hoursOld: old),
            plan("kimi", "Kimi Code", "Allegretto", [limit("This week", "Wk", 82, 130, 168), limit("This session", "5h", 46, 0.6, 5)], hoursOld: old),
            plan("antigravity", "Antigravity", "Pro", [limit("This week", "Wk", 97, 150, 168, allowance: "Gemini"), limit("This week", "Wk", 100, 150, 168, pool: 1, allowance: "Claude")], hoursOld: old),
            plan("github-copilot", "GitHub Copilot", "Pro", [limit("This month", "Mo", state == "normal" ? 84 : 54, 22, 720)], hoursOld: state == "normal" ? 0 : 3, accent: "#F0C96B"),
        ]
        if state == "one" { return WidgetReading(date: now, answered: now, pools: [pools[1]], connected: 1) }
        if state == "two" { return WidgetReading(date: now, answered: now, pools: Array(pools.prefix(2)), connected: 2) }
        return WidgetReading(offline: away, date: now, answered: now.addingTimeInterval(away ? -old * 3_600 : 0), pools: pools, connected: 6,
                             balances: [WidgetBalance(id: "deepseek", name: "DeepSeek", value: 8.4, unit: "USD")])
    }

    // Everything that strains the layout at once: accounts told apart by long
    // names, a limit with only a day, a lone limit, a reading with nothing but
    // a number (as an older collector sends it), 100% and big balances.
    static var worst: WidgetReading {
        let day = now.addingTimeInterval(9 * 86_400).formatted(.iso8601.year().month().day())
        return WidgetReading(date: now, answered: now, pools: [
            plan("claude--k3f9", "Claude Code · studio-macbook-pro · 4f2a", "Max 20x (5x weekly)", [limit("This week", "Wk", 12, 100, 168), limit("Fable this week", "Fable", 0, 100, 168, scope: "Fable"), limit("This session", "5h", 100, 4.9, 5)]),
            plan("codex--a2", "OpenAI Codex #2", "Business", [limit("This week", "Wk", 9, 120, 168), limit("This session", "5h", 4, 1.2, 5)]),
            WidgetPool(id: "alibaba", name: "Alibaba Coding Plan", plan: "Pro", remaining: 38, reset: nil, dayOnly: false, stale: false, readAt: nil,
                       limits: [WidgetLimit(pool: 0, caption: "This month", tag: "Mo", remaining: 38, reset: day, dayOnly: true)]),
            WidgetPool(id: "zai", name: "Z.ai", remaining: 100, reset: nil, dayOnly: false, stale: false),
            plan("antigravity", "Antigravity", "Ultra", [limit("This week", "Wk", 41, 30, 168, allowance: "Gemini"), limit("This session", "5h", 63, 2, 5, allowance: "Gemini"), limit("This week", "Wk", 22, 30, 168, pool: 1, allowance: "Claude")]),
            plan("muse", "Meta Muse", "", [limit("3-day", "3-day", 55, 20, 72)], hoursOld: 50),
            plan("kimi", "Kimi Code", "Allegretto", [limit("This week", "Wk", 100, 168, 168)]),
        ], connected: 7, balances: [WidgetBalance(id: "deepseek", name: "DeepSeek", value: 12_408.4, unit: "CNY"),
                                    WidgetBalance(id: "openrouter", name: "OpenRouter", value: 1_284.07, unit: "USD"),
                                    WidgetBalance(id: "openai-api", name: "OpenAI API", value: 250_000, unit: "credits")])
    }

    // As plain 8-bit sRGB: the renderer's own pictures are several times larger.
    static func write(_ view: some View, to file: URL) throws {
        let renderer = ImageRenderer(content: view)
        renderer.scale = 2
        guard let image = renderer.cgImage,
              let context = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
        else { throw CocoaError(.fileWriteUnknown) }
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        guard let flat = context.makeImage(),
              let png = NSBitmapImageRep(cgImage: flat).representation(using: .png, properties: [:]) else { throw CocoaError(.fileWriteUnknown) }
        try png.write(to: file, options: .atomic)
    }

    // One widget on its plate, as the system would set it.
    @ViewBuilder static func plate(_ reading: WidgetReading, _ size: WidgetSize, _ box: CGSize, dark: Bool, mode: WidgetRenderingMode) -> some View {
        let shape = RoundedRectangle(cornerRadius: 22, style: .continuous)
        WidgetBoard(reading: reading, size: size)
            .padding(16)
            .frame(width: box.width, height: box.height)
            .background {
                if mode == .fullColor { shape.fill(dark ? Color(white: 0.118) : .white) }
                else { shape.fill(.white.opacity(dark ? 0.12 : 0.34)) }
            }
            .clipShape(shape)
            .environment(\.widgetRenderingMode, mode)
            .environment(\.widgetLinks, false)
            .environment(\.colorScheme, dark ? .dark : .light)
            .saturation(mode == .fullColor ? 1 : 0)
    }

    static func desk(dark: Bool) -> Color {
        dark ? Color(red: 0.10, green: 0.14, blue: 0.21) : Color(red: 0.80, green: 0.85, blue: 0.91)
    }

    static func run() throws {
        let arguments = Array(CommandLine.arguments.dropFirst().prefix { !$0.hasPrefix("-") })
        let folder = URL(fileURLWithPath: arguments.first ?? ".", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let modes: [(String, Bool, WidgetRenderingMode)] = [
            ("light", false, .fullColor), ("dark", true, .fullColor), ("mono-dark", true, .vibrant), ("mono-light", false, .vibrant),
        ]
        for (size, name, box) in sizes {
            for (look, dark, mode) in modes {
                // Every state of one size and look, side by side.
                let columns = 5
                let grid = Grid(horizontalSpacing: 18, verticalSpacing: 18) {
                    ForEach(Array(stride(from: 0, to: states.count, by: columns)), id: \.self) { start in
                        GridRow {
                            ForEach(states[start..<start + columns], id: \.self) { state in
                                plate(reading(state), size, box, dark: dark, mode: mode)
                            }
                        }
                    }
                }
                .padding(26).background(desk(dark: dark))
                try write(grid, to: folder.appendingPathComponent("widget-\(name)-\(look).png"))
            }
        }
    }
}

try Preview.run()
