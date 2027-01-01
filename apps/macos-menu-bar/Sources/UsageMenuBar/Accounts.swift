import SwiftUI

// How the accounts of one source are told apart: by a number in the corner
// of the source's mark, wherever the mark is shown. The collector gives the
// numbers, starting with the default account.

// Local names are keyed by the complete card ID, including its cloud or
// account suffix. Only a copy used by the Mac UI receives the name. Never
// write it back to a collector snapshot, sharing payload or account profile.
struct CardNames {
    static let key = "cards.names"
    static let limit = 36
    private var values: [String: String]
    private let defaults: UserDefaults?

    init(defaults: UserDefaults? = .standard) {
        self.defaults = defaults
        values = defaults?.dictionary(forKey: Self.key) as? [String: String] ?? [:]
    }

    static func cleaned(_ name: String) -> String {
        let text = name.replacingOccurrences(of: #"[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]+"#,
                                             with: " ", options: .regularExpression)
        return String(text.split(whereSeparator: \.isWhitespace).joined(separator: " ").prefix(limit))
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // A device's name is kept beside the cards', and every card of it has it.
    static func key(device: String) -> String { "device:" + device }

    mutating func set(_ name: String, for id: String) {
        let clean = Self.cleaned(name)
        values[id] = clean.isEmpty ? nil : clean
        defaults?.set(values, forKey: Self.key)
    }

    func presenting(_ provider: UsageProvider) -> UsageProvider {
        var copy = provider
        copy.localCardName = values[provider.id]
        copy.localDeviceName = provider.deviceID.flatMap { values[Self.key(device: $0)] }
        return copy
    }
}

extension UsageProvider {
    var cardTitle: String { localCardName ?? localDeviceName.map { plainName + " · " + $0 } ?? name }

    // The source's name, whichever of its accounts this is.
    var plainName: String { sourceName ?? name }

    // The name to print beside a mark that carries the account's number.
    var nameBesideMark: String {
        if let localCardName { return localCardName }
        guard accountNumber != nil else { return cardTitle }
        if let alias = accountLabel, !alias.isEmpty { return plainName + " · " + alias }
        return plainName
    }
}

// The mark's own area less a disc at one of its trailing or leading corners. A mask, not
// a blend mode: that one reached through the window in an exported picture
// and left the ring see-through.
private struct BadgeCut: Shape {
    let disc: CGFloat
    let offset: CGFloat
    let mirrored: Bool
    var top = false

    // SwiftUI would turn the shape around once more right to left.
    var layoutDirectionBehavior: LayoutDirectionBehavior { .fixed }

    func path(in rect: CGRect) -> Path {
        var path = Path(rect)
        let x = mirrored ? rect.minX - offset : rect.maxX - disc + offset
        path.addEllipse(in: CGRect(x: x, y: top ? rect.minY - offset : rect.maxY - disc + offset, width: disc, height: disc))
        return path
    }
}

// The number, on a disc cut into the mark's bottom trailing corner. The cut
// leaves a gap around the disc on any background, glass included.
private struct AccountBadge: ViewModifier {
    @Environment(\.layoutDirection) private var layoutDirection
    let number: Int?
    let size: CGFloat
    let fill: AnyShapeStyle
    // How far the disc stands out past the mark's corner.
    let overhang: CGFloat

    func body(content: Content) -> some View {
        if let number {
            content
                .mask {
                    BadgeCut(disc: size + 3, offset: overhang + 1.5, mirrored: layoutDirection == .rightToLeft)
                        .fill(style: FillStyle(eoFill: true))
                }
                .overlay(alignment: .bottomTrailing) {
                    Text(String(number))
                        .font(.system(size: size * 0.76, weight: .bold, design: .rounded))
                        .foregroundStyle(Color(nsColor: .windowBackgroundColor))
                        .frame(width: size, height: size)
                        .background(Circle().fill(fill))
                        .offset(x: overhang, y: overhang)
                }
        } else {
            content
        }
    }
}

// The device a cloud account was read on, in the opposite corner. No disc: at
// this size a laptop or a penguin is told by its outline.
private struct DeviceBadge: ViewModifier {
    @Environment(\.layoutDirection) private var layoutDirection
    let mark: DeviceMark?
    let size: CGFloat
    let fill: AnyShapeStyle
    let overhang: CGFloat

    func body(content: Content) -> some View {
        if let mark {
            content
                .mask {
                    BadgeCut(disc: size + 3, offset: overhang + 1.5, mirrored: layoutDirection == .leftToRight, top: true)
                        .fill(style: FillStyle(eoFill: true))
                }
                .overlay(alignment: .topLeading) {
                    DeviceGlyph(mark: mark, size: size)
                        .foregroundStyle(fill)
                        .offset(x: -overhang, y: -overhang)
                        .accessibilityHidden(true)
                }
        } else {
            content
        }
    }
}

extension View {
    func accountBadge(_ number: Int?, size: CGFloat, fill: some ShapeStyle, overhang: CGFloat) -> some View {
        modifier(AccountBadge(number: number, size: size, fill: AnyShapeStyle(fill), overhang: overhang))
    }

    func deviceBadge(_ mark: DeviceMark?, size: CGFloat, fill: some ShapeStyle, overhang: CGFloat) -> some View {
        modifier(DeviceBadge(mark: mark, size: size, fill: AnyShapeStyle(fill), overhang: overhang))
    }
}
