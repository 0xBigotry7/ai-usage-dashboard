import SwiftUI

// How the accounts of one source are told apart: by a number in the corner
// of the source's mark, wherever the mark is shown. The collector gives the
// numbers, starting with the default account.

extension UsageProvider {
    // The source's name, whichever of its accounts this is.
    var plainName: String { sourceName ?? name }

    // The name to print beside a mark that carries the account's number.
    var nameBesideMark: String {
        guard accountNumber != nil else { return name }
        return accountAlias.map { plainName + " · " + $0 } ?? plainName
    }
}

// The number, on a disc cut into the mark's bottom trailing corner. The cut
// leaves a gap around the disc on any background, glass included.
private struct AccountBadge: ViewModifier {
    let number: Int?
    let size: CGFloat
    let fill: AnyShapeStyle
    // How far the disc stands out past the mark's corner.
    let overhang: CGFloat

    func body(content: Content) -> some View {
        if let number {
            content
                .overlay(alignment: .bottomTrailing) {
                    Circle().frame(width: size + 3, height: size + 3)
                        .offset(x: overhang + 1.5, y: overhang + 1.5)
                        .blendMode(.destinationOut)
                }
                .compositingGroup()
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

extension View {
    func accountBadge(_ number: Int?, size: CGFloat, fill: some ShapeStyle, overhang: CGFloat) -> some View {
        modifier(AccountBadge(number: number, size: size, fill: AnyShapeStyle(fill), overhang: overhang))
    }
}
