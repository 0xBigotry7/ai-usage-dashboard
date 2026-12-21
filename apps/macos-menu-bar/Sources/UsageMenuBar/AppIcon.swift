import AppKit
import SwiftUI

// The dashboard's mark: a dark tile with three meters, drawn on a 36-point
// grid. The popover's header adds a status dot to it; the app icon doesn't,
// since Finder and the Dock can't keep a status current.
struct MeterTile: View {
    var cornerRadius: CGFloat = 10

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                .fill(
                    LinearGradient(
                        colors: [
                            Color(red: 0.10, green: 0.13, blue: 0.14),
                            Color(red: 0.04, green: 0.07, blue: 0.08),
                        ],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                )

            HStack(alignment: .bottom, spacing: 2.5) {
                meter(height: 13, filled: 6, color: .green)
                meter(height: 21, filled: 13, color: Color(red: 0.14, green: 0.91, blue: 0.67))
                meter(height: 16, filled: 8, color: Color(red: 0.08, green: 0.74, blue: 0.82))
            }
            .padding(.bottom, 7)
        }
        .frame(width: 36, height: 36)
    }

    private func meter(height: CGFloat, filled: CGFloat, color: Color) -> some View {
        ZStack(alignment: .bottom) {
            Capsule()
                .fill(Color.primary.opacity(0.09))
            Capsule()
                .fill(color)
                .frame(height: filled)
        }
        .frame(width: 5, height: height)
    }
}

// The app icon. The bundle used to ship none, and the Dock got the mark from
// code at run time, which Finder, Stage Manager, Mission Control, Spotlight
// and notifications never see: they showed a blank placeholder. Now
// build-menu-bar.mjs runs the app with `--export-icon <folder>.iconset` and
// packs the folder into AppIcon.icns.
enum AppIcon {
    // Apple's macOS icon grid: an 824-point tile centred on a 1024-point
    // canvas, with corners of about 185 points.
    private static let canvas: CGFloat = 1024
    private static let tile: CGFloat = 824
    private static let corner: CGFloat = 185.4

    @MainActor
    private static var art: some View {
        MeterTile(cornerRadius: corner * 36 / tile)
            .scaleEffect(tile / 36)
            .frame(width: tile, height: tile)
            .overlay {
                RoundedRectangle(cornerRadius: corner, style: .continuous)
                    .strokeBorder(Color.white.opacity(0.10), lineWidth: 3)
            }
            .shadow(color: .black.opacity(0.28), radius: 12, y: 8)
            .frame(width: canvas, height: canvas)
            // The tile is dark whatever the system appearance; draw its empty
            // meters the way they look on a dark tile.
            .environment(\.colorScheme, .dark)
    }

    // An .iconset holds 16 to 512 points, each at 1x and 2x.
    @MainActor
    static func export(to folder: URL) throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let master = try drawn()
        for points in [16, 32, 128, 256, 512] {
            for scale in [1, 2] {
                let name = "icon_\(points)x\(points)" + (scale == 2 ? "@2x" : "") + ".png"
                try png(master, pixels: points * scale).write(to: folder.appendingPathComponent(name), options: .atomic)
            }
        }
    }

    // Drawn once at full size, then scaled down. Asked to draw small, the
    // renderer rasterises the tile at its 36-point size before scaling it up,
    // and the meters come out as blurred blobs.
    @MainActor
    static func drawn() throws -> CGImage {
        let renderer = ImageRenderer(content: art)
        renderer.scale = 1
        guard let image = renderer.cgImage else { throw CocoaError(.fileWriteUnknown) }
        return image
    }

    static func png(_ master: CGImage, pixels: Int) throws -> Data {
        guard let context = CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
            throw CocoaError(.fileWriteUnknown)
        }
        context.interpolationQuality = .high
        context.draw(master, in: CGRect(x: 0, y: 0, width: pixels, height: pixels))
        guard let image = context.makeImage(),
              let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        return data
    }
}
