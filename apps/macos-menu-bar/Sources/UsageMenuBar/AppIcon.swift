import AppKit
import SwiftUI

// BurnRings' mark ("Solar Liquid Glass"): an obsidian macOS 26 Liquid Glass
// squircle with a curved top-dome glass reflection, molten solar-gold outer
// 7d ring, ice-cyan inner 5h ring, tinted circular tracks, and the app's
// signature lower-left white Pace Bead — drawn on a 36-point canonical grid so
// it renders razor-sharp from 16pt menu bar icons up to 1024px AppIcon.icns.
struct MeterTile: View {
    var cornerRadius: CGFloat = 10

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        ZStack {
            // Deep obsidian glass base
            shape.fill(
                LinearGradient(
                    colors: [
                        Color(red: 0.106, green: 0.133, blue: 0.188),
                        Color(red: 0.051, green: 0.067, blue: 0.098),
                        Color(red: 0.024, green: 0.031, blue: 0.051),
                    ],
                    startPoint: UnitPoint(x: 0.15, y: 0.0),
                    endPoint: UnitPoint(x: 0.85, y: 1.0)
                )
            )

            // Subtle warm solar ambient glow behind the outer burn ring
            shape.fill(
                RadialGradient(
                    colors: [
                        Color(red: 0.96, green: 0.62, blue: 0.05).opacity(0.24),
                        Color(red: 0.92, green: 0.35, blue: 0.05).opacity(0.06),
                        Color.clear,
                    ],
                    center: UnitPoint(x: 0.46, y: 0.38),
                    startRadius: 1,
                    endRadius: 21
                )
            )

            // Soft macOS 26 Liquid Glass top refraction glow (feathered cleanly, no harsh horizon step)
            shape.fill(
                LinearGradient(
                    stops: [
                        .init(color: Color.white.opacity(0.20), location: 0.0),
                        .init(color: Color.white.opacity(0.06), location: 0.24),
                        .init(color: Color.clear, location: 0.50),
                    ],
                    startPoint: .top,
                    endPoint: .bottom
                )
            )
            .overlay {
                LiquidGlassDomeSheen()
                    .fill(
                        LinearGradient(
                            colors: [
                                Color.white.opacity(0.09),
                                Color.clear,
                            ],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                    )
                    .clipShape(shape)
            }

            // Outer 7-day burn ring: luminous solar gold -> ember orange (76%)
            ring(
                diameter: 22.8,
                lineWidth: 3.9,
                progress: 0.76,
                track: Color(red: 0.96, green: 0.62, blue: 0.05),
                colors: [
                    Color(red: 0.996, green: 0.941, blue: 0.541), // #FEF08A crisp top luminance
                    Color(red: 0.961, green: 0.620, blue: 0.043), // #F59E0B
                    Color(red: 0.918, green: 0.345, blue: 0.047), // #EA580C
                ]
            )
            .shadow(color: Color(red: 0.96, green: 0.55, blue: 0.08).opacity(0.38), radius: 1.8)

            // Inner 5-hour velocity ring: ice white -> sky cyan (60%)
            ring(
                diameter: 12.6,
                lineWidth: 2.55,
                progress: 0.60,
                track: Color(red: 0.22, green: 0.74, blue: 0.97),
                colors: [
                    Color(red: 0.941, green: 0.976, blue: 1.000), // #F0F9FF
                    Color(red: 0.490, green: 0.827, blue: 0.988), // #7DD3FC
                    Color(red: 0.055, green: 0.647, blue: 0.914), // #0EA5E9
                ]
            )

            // Signature Pace Bead at 7:30 (0.62 * 2π clockwise from 12 o'clock)
            let beadAngle = 0.62 * 2.0 * Double.pi
            let outerRadius = 11.4
            let beadX = CGFloat(outerRadius * sin(beadAngle))
            let beadY = CGFloat(-outerRadius * cos(beadAngle))
            Circle()
                .fill(Color.white)
                .overlay(
                    Circle()
                        .strokeBorder(Color(red: 0.035, green: 0.047, blue: 0.071), lineWidth: 0.45)
                )
                .frame(width: 4.15, height: 4.15)
                .offset(x: beadX, y: beadY)

            // Crisp specular glass rim
            shape.strokeBorder(
                LinearGradient(
                    colors: [
                        Color.white.opacity(0.36),
                        Color(red: 1.0, green: 0.84, blue: 0.67).opacity(0.14),
                        Color.white.opacity(0.08),
                    ],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                ),
                lineWidth: 0.65
            )
        }
        .frame(width: 36, height: 36)
    }

    private func ring(
        diameter: CGFloat,
        lineWidth: CGFloat,
        progress: CGFloat,
        track: Color,
        colors: [Color]
    ) -> some View {
        ZStack {
            Circle()
                .stroke(track.opacity(0.19), lineWidth: lineWidth)
            Circle()
                .trim(from: 0, to: progress)
                .stroke(
                    LinearGradient(
                        colors: colors,
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    ),
                    style: StrokeStyle(lineWidth: lineWidth, lineCap: .round)
                )
                .rotationEffect(.degrees(-90))
        }
        .frame(width: diameter, height: diameter)
    }
}

private struct LiquidGlassDomeSheen: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        let sideY = rect.height * 0.34
        let dipY = rect.height * 0.49
        path.move(to: CGPoint(x: rect.minX, y: rect.minY))
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.minY))
        path.addLine(to: CGPoint(x: rect.maxX, y: sideY))
        path.addQuadCurve(
            to: CGPoint(x: rect.minX, y: sideY),
            control: CGPoint(x: rect.midX, y: dipY)
        )
        path.closeSubpath()
        return path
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
            .shadow(color: .black.opacity(0.34), radius: 14, y: 9)
            .frame(width: canvas, height: canvas)
            // The tile is dark whatever the system appearance; draw its glass
            // tracks the way they look on a dark obsidian surface.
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
    // and the rings come out as blurred blobs.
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
