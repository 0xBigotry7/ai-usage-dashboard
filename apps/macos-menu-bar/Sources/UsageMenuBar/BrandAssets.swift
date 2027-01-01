import AppKit
import SwiftUI

// Also compiled into the desktop widget (see scripts/build-menu-bar.mjs), which
// carries its own copy of public/brands: keep to what the widget has too.

// The marks and colours, shared with the web dashboard. The built app carries a
// copy; `swift run` finds them in the repository, if it is started there.
enum BrandAssets {
    private static let names = [
        "codex": "codex",
        "claude": "claude",
        "claude-fable": "claude",
        "openai-api": "openai",
        "kimi": "kimi",
        "deepseek": "deepseek",
        "openrouter": "openrouter",
        "opencode-go": "opencode",
        "opencode-local": "opencode",
        "github-copilot": "githubcopilot",
        // Grok Build keeps the mark of the desktop app it absorbed.
        "grok": "cursor",
        "antigravity": "antigravity-mark",
        "gemini": "gemini",
        "gemini-cli": "gemini",
        "zai": "zai",
        "minimax": "minimax",
        "volcengine": "volcengine",
        "alibaba": "alibaba",
        "relay": "relay",
        "qwen-code": "qwen",
        "command-code": "commandcode",
        "mcode": "minimax",
        // Not a source: the sidebar's link to the project.
        "github": "github",
        // Nor are these: the systems a synced device may run (DeviceMark).
        "os-windows": "os-windows",
        "os-linux": "os-linux",
        "os-ubuntu": "os-ubuntu",
        "os-debian": "os-debian",
        "os-fedora": "os-fedora",
        "os-arch": "os-arch",
        "os-mint": "os-mint",
        "os-nixos": "os-nixos",
        "os-raspberrypi": "os-raspberrypi",
    ]
    private static let palette: [String: [String]] = {
        for base in [Bundle.main.resourceURL?.appendingPathComponent("brands"), URL(fileURLWithPath: "public/brands", isDirectory: true)].compactMap({ $0 }) {
            if let data = try? Data(contentsOf: base.appendingPathComponent("palette.json")),
               let colors = try? JSONDecoder().decode([String: [String]].self, from: data) { return colors }
        }
        return [:]
    }()

    // The palette has two colours per brand, for dark backgrounds and for light.
    static func tint(id: String, fallback: String, dark: Bool) -> Color {
        let colors = palette[id] ?? palette[accountBaseID(id)] ?? []
        let hex = colors.count == 2 ? colors[dark ? 0 : 1] : fallback
        return Color(hex: hex) ?? .primary
    }

    // Parsed once per mark; the cards and the menu bar ask on every redraw.
    @MainActor private static var images: [String: NSImage?] = [:]

    @MainActor static func image(for providerID: String) -> NSImage? {
        let base = accountBaseID(providerID)
        if let cached = images[base] { return cached }
        let image = loadImage(for: base)
        images[base] = image
        return image
    }

    static func assetName(for providerID: String) -> String? {
        names[accountBaseID(providerID)] ?? names[providerID]
    }

    private static func loadImage(for providerID: String) -> NSImage? {
        guard let name = assetName(for: providerID) else { return nil }
        let fileName = "\(name).svg"
        let candidates = [
            Bundle.main.resourceURL?
                .appendingPathComponent("brands", isDirectory: true)
                .appendingPathComponent(fileName),
            URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
                .appendingPathComponent("public/brands", isDirectory: true)
                .appendingPathComponent(fileName),
        ].compactMap { $0 }

        guard let url = candidates.first(where: {
            FileManager.default.fileExists(atPath: $0.path)
        }) else {
            return nil
        }
        return NSImage(contentsOf: url)
    }
}

extension Color {
    init?(hex: String) {
        let value = hex.trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
        guard value.count == 6, let integer = UInt64(value, radix: 16) else { return nil }
        self.init(
            .sRGB,
            red: Double((integer >> 16) & 0xff) / 255,
            green: Double((integer >> 8) & 0xff) / 255,
            blue: Double(integer & 0xff) / 255,
            opacity: 1
        )
    }
}
