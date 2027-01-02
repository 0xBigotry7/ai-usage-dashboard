import SwiftUI

// Accounts read on another device and brought here by Cloud Sync: which
// device one is from, the mark that says so and what the device is called. All
// of it stays on this Mac. Then the folders that the sidebar puts accounts in.

// What stands in the top corner of a cloud account's mark. A cloud until the
// user picks the kind of machine or the system it runs.
enum DeviceMark: String, CaseIterable, Identifiable {
    case cloud, laptop, desktop, server
    case mac, windows, linux, ubuntu, debian, fedora, arch, mint, nixos, raspberryPi

    static let machines: [DeviceMark] = [.cloud, .laptop, .desktop, .server]
    static let systems: [DeviceMark] = [.mac, .windows, .linux, .ubuntu, .debian, .fedora, .arch, .mint, .nixos, .raspberryPi]

    var id: String { rawValue }

    @MainActor var title: String {
        switch self {
        case .cloud: tr("Cloud")
        case .laptop: tr("Laptop")
        case .desktop: tr("Desktop computer")
        case .server: tr("Server")
        case .mac: "macOS"
        case .windows: "Windows"
        case .linux: "Linux"
        case .ubuntu: "Ubuntu"
        case .debian: "Debian"
        case .fedora: "Fedora"
        case .arch: "Arch Linux"
        case .mint: "Linux Mint"
        case .nixos: "NixOS"
        case .raspberryPi: "Raspberry Pi"
        }
    }

    // The system's own symbol, or nil for a mark kept with the brands.
    var symbol: String? {
        switch self {
        case .cloud: "cloud.fill"
        case .laptop: "laptopcomputer"
        case .desktop: "display"
        case .server: "server.rack"
        case .mac: "apple.logo"
        default: nil
        }
    }

    var asset: String { "os-" + rawValue.lowercased() }

    @MainActor var image: Image {
        if let symbol { return Image(systemName: symbol) }
        return BrandAssets.image(for: asset).map { Image(nsImage: $0).renderingMode(.template) } ?? Image(systemName: "questionmark")
    }
}

struct DeviceGlyph: View {
    let mark: DeviceMark
    let size: CGFloat

    var body: some View {
        mark.image.resizable().scaledToFit().fontWeight(.semibold).frame(width: size, height: size)
    }
}

// Keyed by the device, so that all accounts of one machine carry its mark.
struct DeviceMarks {
    static let key = "devices.marks"
    private var values: [String: String]
    private let defaults: UserDefaults?

    init(defaults: UserDefaults? = .standard) {
        self.defaults = defaults
        values = defaults?.dictionary(forKey: Self.key) as? [String: String] ?? [:]
    }

    func mark(of device: String) -> DeviceMark { values[device].flatMap(DeviceMark.init) ?? .cloud }

    mutating func set(_ mark: DeviceMark, of device: String) {
        values[device] = mark == .cloud ? nil : mark.rawValue
        defaults?.set(values, forKey: Self.key)
    }

    func presenting(_ provider: UsageProvider) -> UsageProvider {
        guard let device = provider.deviceID else { return provider }
        var copy = provider
        copy.deviceMark = mark(of: device)
        return copy
    }
}

extension UsageProvider {
    // Which device a cloud card was read on. The collector ends the card's id
    // in a digest of the device's.
    var deviceID: String? { isCloudCard ? String(id.suffix(12)) : nil }

    // What tells this account from the source's others, if it has a name.
    var accountLabel: String? { localDeviceName ?? accountAlias }
}

extension UsageStore {
    func markBinding(_ device: String) -> Binding<DeviceMark> {
        Binding(get: { self.deviceMarks.mark(of: device) }, set: { self.deviceMarks.set($0, of: device) })
    }
}

// What is being renamed: an account's card, or a device with all its accounts.
struct Renaming: Equatable {
    // The id the name is kept under.
    let id: String
    let original: String
    let current: String

    init(_ provider: UsageProvider) {
        id = provider.id
        original = provider.localDeviceName.map { provider.plainName + " · " + $0 } ?? provider.name
        current = provider.localCardName ?? ""
    }

    init?(deviceOf provider: UsageProvider) {
        guard let device = provider.deviceID else { return nil }
        id = CardNames.key(device: device)
        original = provider.accountAlias ?? provider.name
        current = provider.localDeviceName ?? ""
    }
}

// Asks for the name, wherever in the window it was asked for.
struct RenameDialog: ViewModifier {
    @ObservedObject var store: UsageStore
    @State private var draft = ""

    func body(content: Content) -> some View {
        content
            .alert(tr("Rename %@", store.renaming.map { $0.current.isEmpty ? $0.original : $0.current } ?? ""),
                   isPresented: Binding(get: { store.renaming != nil }, set: { if !$0 { store.renaming = nil } }),
                   presenting: store.renaming) { asked in
                TextField(asked.original, text: $draft)
                Button(tr("Save")) { store.cardNames.set(draft, for: asked.id) }
                Button(tr("Cancel"), role: .cancel) {}
            } message: { _ in
                Text(tr("Clear to restore the original name."))
            }
            .onChange(of: store.renaming) { _, asked in if let asked { draft = asked.current } }
    }
}

// The menu under an account, on its line in the sidebar and on its card.
struct AccountMenu: View {
    @ObservedObject var store: UsageStore
    let provider: UsageProvider

    var body: some View {
        Button(tr("Rename…")) { store.renaming = Renaming(provider) }
        if provider.deviceID != nil {
            Divider()
            DeviceMenu(store: store, provider: provider)
        }
    }
}

// The part about the device, which the device's own line has by itself.
struct DeviceMenu: View {
    @ObservedObject var store: UsageStore
    let provider: UsageProvider

    var body: some View {
        if let device = provider.deviceID {
            Button(tr("Rename device…")) { store.renaming = Renaming(deviceOf: provider) }
            Menu(tr("Device icon")) {
                Picker(tr("Device icon"), selection: store.markBinding(device)) {
                    options(DeviceMark.machines)
                    Divider()
                    options(DeviceMark.systems)
                }
                .pickerStyle(.inline)
                .labelsHidden()
            }
        }
    }

    private func options(_ marks: [DeviceMark]) -> some View {
        ForEach(marks) { mark in
            Label { Text(mark.title) } icon: { MenuGlyph(mark: mark) }.tag(mark)
        }
    }
}

// A menu draws an image at the size it comes in.
private struct MenuGlyph: View {
    let mark: DeviceMark

    var body: some View {
        if let symbol = mark.symbol { Image(systemName: symbol) }
        else if let image = BrandAssets.image(for: mark.asset) { Image(nsImage: Self.small(image)) }
    }

    private static func small(_ image: NSImage) -> NSImage {
        let copy = NSImage(size: NSSize(width: 15, height: 15), flipped: false) { image.draw(in: $0); return true }
        copy.isTemplate = true
        return copy
    }
}

// On a cloud account's page: its device.
struct DeviceSettings: View {
    @ObservedObject var store: UsageStore
    let provider: UsageProvider

    var body: some View {
        if let device = provider.deviceID {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    Text(provider.accountLabel ?? provider.name).font(.system(size: 13, weight: .medium)).lineLimit(1).truncationMode(.middle)
                    Button(tr("Rename device…")) { store.renaming = Renaming(deviceOf: provider) }.controlSize(.small)
                }
                VStack(alignment: .leading, spacing: 4) {
                    choices(DeviceMark.machines, device)
                    choices(DeviceMark.systems, device)
                }
            }
        }
    }

    private func choices(_ marks: [DeviceMark], _ device: String) -> some View {
        // Goes on in a second line in a narrow window: a row of a fixed width
        // would push the page out of it.
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 30, maximum: 30), spacing: 4)], alignment: .leading, spacing: 4) {
            ForEach(marks) { choice($0, device) }
        }
    }

    private func choice(_ mark: DeviceMark, _ device: String) -> some View {
        let chosen = store.deviceMarks.mark(of: device) == mark
        return Button { store.deviceMarks.set(mark, of: device) } label: {
            DeviceGlyph(mark: mark, size: 16)
                .foregroundStyle(chosen ? Color.primary : Color.secondary)
                .frame(width: 30, height: 28)
                .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(Color.primary.opacity(chosen ? 0.14 : 0.04)))
                .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(Color.primary.opacity(chosen ? 0.45 : 0), lineWidth: 1))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(mark.title)
        .accessibilityLabel(mark.title)
        .accessibilityAddTraits(chosen ? .isSelected : [])
    }
}

// The accounts in the sidebar, in folders: a source's own ones under the
// source, and those of another device under that device, whatever their
// source. The sources come first. Both kinds are in the order of the cards, so
// moving a card moves its folder.
struct SidebarGroup: Identifiable {
    enum Kind { case source, device }
    let id: String
    let kind: Kind
    var plans: [UsageProvider]

    // One account needs no folder around it.
    var folds: Bool { plans.count > 1 }

    static func groups(_ plans: [UsageProvider]) -> [SidebarGroup] {
        var groups: [SidebarGroup] = []
        for plan in plans {
            let id = plan.deviceID.map { "device:" + $0 } ?? accountBaseID(plan.id)
            if let index = groups.firstIndex(where: { $0.id == id }) { groups[index].plans.append(plan) }
            else { groups.append(SidebarGroup(id: id, kind: plan.deviceID == nil ? .source : .device, plans: [plan])) }
        }
        return groups.filter { $0.kind == .source } + groups.filter { $0.kind == .device }
    }
}

// Which folders of the sidebar are closed.
enum ClosedFolders {
    static let key = "windowSidebarClosed"

    static func toggled(_ id: String, in stored: String) -> String {
        var ids = KeptOrder.decode(stored)
        if ids.contains(id) { ids.removeAll { $0 == id } } else { ids.append(id) }
        return KeptOrder.encode(ids)
    }
}
