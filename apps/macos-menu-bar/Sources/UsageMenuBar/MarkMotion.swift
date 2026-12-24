import AppKit
import SwiftUI

// How a brand's mark moves while the pointer rests on its card, drawn in code
// after the brand's own motion: Claude's app loader, the Codex CLI's opening
// spin, the line-drawing of OpenCode's wordmark, the tumble of the Cursor
// cube (the Grok Build card wears Cursor's mark, hence `grok` below), the
// breathing of Antigravity's launch screen. DeepSeek's whale has no
// motion of its own; it swims, a motion of ours. Other marks stay still, and
// every mark stays still when the system is asked to reduce motion.
enum MarkMotion: Sendable {
    case claudeLoader, codexSpin, openCodeDraw, cubeTumble, breathe, swim

    // Every account of a source has its mark's motion.
    init?(providerID: String) {
        switch accountBaseID(providerID) {
        case "claude", "claude-fable": self = .claudeLoader
        case "codex": self = .codexSpin
        case "opencode-go": self = .openCodeDraw
        case "grok": self = .cubeTumble
        case "antigravity": self = .breathe
        case "deepseek": self = .swim
        default: return nil
        }
    }
}

// Passed down by the card so the header mark doesn't need a binding threaded
// through every view in between.
private struct MarkPlayingKey: EnvironmentKey {
    static var defaultValue: Bool { false }
}

extension EnvironmentValues {
    // Whether the pointer rests on the card a mark heads.
    var markPlaying: Bool {
        get { self[MarkPlayingKey.self] }
        set { self[MarkPlayingKey.self] = newValue }
    }
}

// A mark in its brand colour, `side` points square, moving while `playing`.
struct MovingMark: View {
    let motion: MarkMotion?
    let image: NSImage
    // The mark the Codex mark turns into on its way round, in its own colour.
    var turnsInto: NSImage?
    var turnsIntoTint: Color?
    let tint: Color
    let side: CGFloat
    let playing: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let still = MarkImage(image: image, tint: tint, side: side)
        if reduceMotion { still } else {
            switch motion {
            case .claudeLoader?: ClaudeLoader(still: still, tint: tint, side: side, playing: playing)
            case .codexSpin?: CodexSpin(image: image, turnsInto: turnsInto ?? image, tint: tint,
                                                  blossomTint: turnsIntoTint ?? tint, side: side, playing: playing)
            case .openCodeDraw?: PlayedOnce(duration: OpenCodeDraw.duration, playing: playing, still: still) { t in
                OpenCodeDraw(t: t, tint: tint, side: side)
            }
            case .cubeTumble?: PlayedOnce(duration: CubeTumble.duration, playing: playing, still: still) { t in
                CubeTumble(t: t, tint: tint, side: side)
            }
            case .breathe?: Swaying(playing: playing, settle: 0.35) { t in
                // 1 → 0.5 → 1 every 2.2 seconds, easing in and out.
                MarkPose(opacity: 1 - 0.25 * (1 - cos(2 * .pi * t / 2.2)))
            } content: { pose in still.opacity(pose.opacity) }
            case .swim?: Swaying(playing: playing, settle: 0.3) { t in
                // Back and forth between 10° left and 8° right, 1.3 seconds
                // each way, starting from where the whale rests.
                let p = (1 + sin(2 * .pi * t / 2.6 + asin(1.0 / 9))) / 2
                return MarkPose(angle: -10 + 18 * p, shift: (-1 + 2 * p) / 16)
            } content: { pose in
                still.rotationEffect(.degrees(pose.angle)).offset(x: pose.shift * side)
            }
            case nil: still
            }
        }
    }
}

// The resting mark: a template image filled with the brand colour.
private struct MarkImage: View {
    let image: NSImage
    let tint: Color
    let side: CGFloat

    var body: some View {
        Image(nsImage: image)
            .resizable().renderingMode(.template).scaledToFit()
            .frame(width: side, height: side)
            .foregroundStyle(tint)
    }
}

// MARK: - Timing

// Plain easing helpers; all take and return 0...1 unless noted.
private func clamp01(_ x: Double) -> Double { min(1, max(0, x)) }

// The GLSL classic: 0 below `a`, 1 above `b`, an S-curve in between.
private func smoothstep(_ a: Double, _ b: Double, _ x: Double) -> Double {
    let t = clamp01((x - a) / (b - a))
    return t * t * (3 - 2 * t)
}

// Perlin's smootherstep: like smoothstep but with zero acceleration at both
// ends too, so a full spin starts and stops without a visible kick.
private func quintic(_ x: Double) -> Double {
    let x = clamp01(x)
    return x * x * x * (x * (6 * x - 15) + 10)
}

// CSS's ease-in-out-cubic.
private func cubicInOut(_ x: Double) -> Double {
    x <= 0 ? 0 : x >= 1 ? 1 : x < 0.5 ? 4 * x * x * x : 1 - pow(-2 * x + 2, 3) / 2
}

// cubic-bezier(.65, 0, .35, 1), the curve of OpenCode's line-drawing. A
// bezier is parametric, so we bisect for the parameter that gives `x` and
// then read off y. 24 rounds is well past what a 1x screen can show.
private func openCodeCurve(_ x: Double) -> Double {
    func bx(_ m: Double) -> Double { 3 * m * (1 - m) * (1 - m) * 0.65 + 3 * m * m * (1 - m) * 0.35 + m * m * m }
    var lo = 0.0, hi = 1.0
    for _ in 0..<24 {
        let m = (lo + hi) / 2
        if bx(m) < x { lo = m } else { hi = m }
    }
    let m = (lo + hi) / 2
    return 3 * m * m * (1 - m) + m * m * m
}

// The other way round: what x gives this y. Lets the drawing pick up mid-way
// from wherever the stroke already is.
private func openCodeCurveInverse(_ y: Double) -> Double {
    var lo = 0.0, hi = 1.0
    for _ in 0..<24 {
        let m = (lo + hi) / 2
        if openCodeCurve(m) < y { lo = m } else { hi = m }
    }
    return (lo + hi) / 2
}

// MARK: - Players

// The handful of things the looping motions animate. `shift` is a share of
// the mark's side, so it scales with the card.
struct MarkPose {
    var opacity: Double = 1
    var angle: Double = 0
    var shift: Double = 0

    static let rest = MarkPose()

    // Linear blend; k = 0 is self, k = 1 is `other`.
    func toward(_ other: MarkPose, _ k: Double) -> MarkPose {
        MarkPose(opacity: opacity + (other.opacity - opacity) * k,
                 angle: angle + (other.angle - angle) * k,
                 shift: shift + (other.shift - shift) * k)
    }
}

// A motion that repeats while the pointer stays, and eases back to rest from
// wherever it was when the pointer leaves.
private struct Swaying<Content: View>: View {
    let playing: Bool
    let settle: TimeInterval
    let pose: (TimeInterval) -> MarkPose
    @ViewBuilder let content: (MarkPose) -> Content
    @State private var since: Date?
    @State private var settling: (at: Date, from: MarkPose)?

    var body: some View {
        TimelineView(.animation(paused: since == nil && settling == nil)) { timeline in
            content(current(at: timeline.date))
        }
        .onChange(of: playing, initial: true) { _, playing in
            let now = Date()
            if playing {
                guard since == nil else { return }
                settling = nil
                since = now
            } else if since != nil {
                settling = (now, current(at: now))
                since = nil
            }
        }
        .task(id: settling?.at) {
            guard settling != nil else { return }
            try? await Task.sleep(for: .seconds(settle))
            if since == nil { settling = nil }
        }
    }

    private func current(at date: Date) -> MarkPose {
        if let since { return pose(date.timeIntervalSince(since)) }
        if let settling {
            let k = clamp01(date.timeIntervalSince(settling.at) / settle)
            return settling.from.toward(.rest, 1 - pow(1 - k, 3))
        }
        return .rest
    }
}

// A motion that plays through once each time the pointer arrives, even if it
// leaves before the end, and ends on the mark itself.
private struct PlayedOnce<Frame: View>: View {
    let duration: TimeInterval
    let playing: Bool
    let still: MarkImage
    @ViewBuilder let frame: (TimeInterval) -> Frame
    @State private var since: Date?

    var body: some View {
        Group {
            if let since {
                TimelineView(.animation) { timeline in
                    frame(min(duration, timeline.date.timeIntervalSince(since)))
                }
            } else {
                still
            }
        }
        .onChange(of: playing) { _, playing in
            if playing, since == nil { since = Date() }
        }
        .task(id: since) {
            guard since != nil else { return }
            try? await Task.sleep(for: .seconds(duration))
            since = nil
        }
    }
}

// MARK: - Claude: the claude.ai loader

// The loader's 84 frames, 60 ms each: from a dot, a twelve-spoke spark, a
// six-petal drop, a six-point star, a flower with a heart and a six-armed
// asterisk each grow and shrink back. Sizes are fractions of the half-width.
private enum LoaderShape: Sendable { case dot, spark, drop, star, flower, asterisk }

private let claudeLoaderFrames: [(LoaderShape, Double)] = [
    (.dot, 0.30), (.spark, 0.65), (.spark, 0.82), (.spark, 0.87), (.spark, 0.90), (.spark, 0.87), (.spark, 0.86), (.spark, 0.81), (.spark, 0.60), (.dot, 0.30),
    (.drop, 0.38), (.drop, 0.70), (.drop, 0.85), (.drop, 0.90), (.drop, 0.90), (.drop, 0.88), (.drop, 0.86), (.drop, 0.80), (.drop, 0.60), (.drop, 0.38), (.drop, 0.34),
    (.dot, 0.25), (.spark, 0.55), (.spark, 0.80), (.spark, 0.90), (.spark, 0.90), (.spark, 0.90), (.spark, 0.88), (.spark, 0.85), (.spark, 0.60),
    (.dot, 0.32), (.dot, 0.16), (.star, 0.25), (.star, 0.62), (.star, 0.79), (.star, 0.79), (.star, 0.79), (.star, 0.79), (.star, 0.79), (.star, 0.55), (.star, 0.22), (.star, 0.20),
    (.dot, 0.28), (.spark, 0.60), (.spark, 0.82), (.spark, 0.88), (.spark, 0.90), (.spark, 0.88), (.spark, 0.87), (.spark, 0.82), (.spark, 0.60),
    (.dot, 0.30), (.dot, 0.17), (.flower, 0.38), (.flower, 0.66), (.flower, 0.85), (.flower, 0.85), (.flower, 0.85), (.flower, 0.83), (.flower, 0.75), (.flower, 0.55),
    (.dot, 0.25), (.dot, 0.25), (.dot, 0.30), (.spark, 0.60), (.spark, 0.85), (.spark, 0.90), (.spark, 0.90), (.spark, 0.90), (.spark, 0.88), (.spark, 0.85), (.spark, 0.60),
    (.dot, 0.27), (.asterisk, 0.22), (.asterisk, 0.40), (.asterisk, 0.60), (.asterisk, 0.69), (.asterisk, 0.69), (.asterisk, 0.69), (.asterisk, 0.69), (.asterisk, 0.69), (.asterisk, 0.69), (.asterisk, 0.69), (.asterisk, 0.69),
]

// Steps through the frame table above at ~16 fps, looping for as long as
// the pointer stays. Snaps straight back to the still mark on exit, same as
// the app does.
private struct ClaudeLoader: View {
    let still: MarkImage
    let tint: Color
    let side: CGFloat
    let playing: Bool
    @State private var since: Date?

    var body: some View {
        Group {
            if let since {
                TimelineView(.animation(minimumInterval: 0.03)) { timeline in
                    // The first frame's date can lie just before `since`.
                    let index = Int(max(0, timeline.date.timeIntervalSince(since)) / 0.06) % claudeLoaderFrames.count
                    Canvas { context, size in
                        context.translateBy(x: size.width / 2, y: size.height / 2)
                        context.scaleBy(x: size.width / 2, y: size.height / 2)
                        Self.draw(claudeLoaderFrames[index], in: &context, tint: tint)
                    }
                }
                .frame(width: side, height: side)
            } else {
                still
            }
        }
        .onChange(of: playing, initial: true) { _, playing in since = playing ? Date() : nil }
    }

    static func draw(_ frame: (LoaderShape, Double), in context: inout GraphicsContext, tint: Color) {
        let (shape, r) = frame
        let shading = GraphicsContext.Shading.color(tint)
        switch shape {
        case .dot:
            context.fill(Path(ellipseIn: CGRect(x: -r, y: -r, width: 2 * r, height: 2 * r)), with: shading)
        case .spark:
            let width = 0.19, length = max(0.001, r - width / 2)
            var path = Path()
            for k in 0..<6 {
                let a = Double(k) * .pi / 6, x = length * sin(a), y = length * cos(a)
                path.move(to: CGPoint(x: -x, y: -y))
                path.addLine(to: CGPoint(x: x, y: y))
            }
            context.stroke(path, with: shading, style: StrokeStyle(lineWidth: width, lineCap: .round))
        case .asterisk:
            var path = Path()
            for k in 0..<3 {
                let a = Double(k) * .pi / 3, x = r * sin(a), y = r * cos(a)
                path.move(to: CGPoint(x: -x, y: -y))
                path.addLine(to: CGPoint(x: x, y: y))
            }
            context.stroke(path, with: shading, style: StrokeStyle(lineWidth: 0.17, lineCap: .butt))
        case .star:
            var path = Path()
            for k in 0..<12 {
                let a = -Double.pi / 2 + Double(k) * .pi / 6, rr = k % 2 == 1 ? r * 0.42 : r
                let point = CGPoint(x: rr * cos(a), y: rr * sin(a))
                if k == 0 { path.move(to: point) } else { path.addLine(to: point) }
            }
            path.closeSubpath()
            context.fill(path, with: shading)
        case .drop:
            context.fill(petals(r: r, tip: 0.06 * r, bulb: 0.27 * r), with: shading)
        case .flower:
            context.fill(petals(r: r, tip: 0.36 * r, bulb: 0.24 * r), with: shading)
            context.fill(Path(ellipseIn: CGRect(x: -0.2 * r, y: -0.2 * r, width: 0.4 * r, height: 0.4 * r)), with: shading)
        }
    }

    // Six petals, each a point near the middle swelling to a round end.
    private static func petals(r: Double, tip: Double, bulb: Double) -> Path {
        let d = r - bulb, length = d - tip, phi = acos(min(1, bulb / length))
        var path = Path()
        for k in 0..<6 {
            var petal = Path()
            petal.move(to: CGPoint(x: tip, y: 0))
            petal.addArc(center: CGPoint(x: d, y: 0), radius: bulb,
                         startAngle: .radians(.pi + phi), endAngle: .radians(3 * .pi - phi), clockwise: false)
            petal.closeSubpath()
            path.addPath(petal, transform: CGAffineTransform(rotationAngle: .pi / 2 + Double(k) * .pi / 3))
        }
        return path
    }
}

// MARK: - Codex: the CLI's opening spin

// A solid of some thickness turns once about its upright axis in 2.95
// seconds on a quintic ease, nodding and leaning a little as it goes; on the
// last third it becomes the OpenAI blossom and stays so while the pointer
// rests. When the pointer leaves it turns once more and comes back.
private struct CodexSpin: View {
    let image: NSImage
    let turnsInto: NSImage
    let tint: Color
    // The blossom is black or white wherever OpenAI shows it.
    let blossomTint: Color
    let side: CGFloat
    let playing: Bool

    // rest -> turningIn -> held (pointer still there) -> turningOut -> rest.
    // Leave mid-turn and it either finishes the turn out (blossom's mostly
    // open) or unwinds back from wherever it got to (`returning`).
    private enum Phase: Equatable {
        case rest, held
        case turningIn(Date), turningOut(Date)
        case returning(Date, from: Double)
    }

    @State private var phase = Phase.rest
    private static let turn: TimeInterval = 2.95
    private static let back: TimeInterval = 0.45

    var body: some View {
        TimelineView(.animation(paused: phase == .rest || phase == .held)) { timeline in
            let (angle, blossom, t) = pose(at: timeline.date)
            solid(angle: angle, blossom: blossom, t: t)
        }
        .frame(width: side, height: side)
        .onChange(of: playing) { _, playing in
            let now = Date()
            if playing {
                switch phase {
                case .turningIn, .held: break
                default: phase = .turningIn(now)
                }
            } else {
                let (angle, blossom, _) = pose(at: now)
                switch phase {
                case .held: phase = .turningOut(now)
                case .turningIn where blossom > 0.5: phase = .turningOut(now)
                case .turningIn:
                    let from = angle > 180 ? angle - 360 : angle
                    phase = .returning(now, from: from)
                default: break
                }
            }
        }
        .task(id: phase) {
            switch phase {
            case .turningIn:
                try? await Task.sleep(for: .seconds(Self.turn))
                if case .turningIn = phase { phase = .held }
            case .turningOut:
                try? await Task.sleep(for: .seconds(Self.turn))
                if case .turningOut = phase { phase = .rest }
            case .returning:
                try? await Task.sleep(for: .seconds(Self.back))
                if case .returning = phase { phase = .rest }
            default: break
            }
        }
    }

    // The angle in degrees, how far the mark has become the blossom, and the
    // time into the turn for the lean.
    private func pose(at date: Date) -> (Double, Double, Double) {
        switch phase {
        case .rest: return (0, 0, 0)
        case .held: return (0, 1, 0)
        case .turningIn(let start):
            let t = date.timeIntervalSince(start)
            if t >= Self.turn { return (0, 1, 0) }
            let angle = 360 * quintic(t / Self.turn)
            return (angle.truncatingRemainder(dividingBy: 360), smoothstep(250, 290, angle), t)
        case .turningOut(let start):
            let t = date.timeIntervalSince(start)
            if t >= Self.turn { return (0, 0, 0) }
            let angle = 360 * quintic(t / Self.turn)
            return (angle.truncatingRemainder(dividingBy: 360), 1 - smoothstep(250, 290, angle), t + 3.6)
        case .returning(let start, let from):
            let k = cubicInOut(date.timeIntervalSince(start) / Self.back)
            return (from * (1 - k), 0, 0)
        }
    }

    private func solid(angle: Double, blossom: Double, t: Double) -> some View {
        let radius = side / 2
        let count = max(2, min(14, Int((0.33 * radius / 1.2).rounded())))
        let gap = 0.33 * radius / CGFloat(count)
        let facing = cos(angle * .pi / 180) >= 0
        // Back to front: the face toward the viewer is drawn last.
        let layers = facing ? Array((0...count).reversed()) : Array(0...count)
        // The sides of the solid, between its two faces.
        let edge = Color(white: 0.5)
        return ZStack {
            ForEach(layers, id: \.self) { i in
                let depth = -CGFloat(i) * gap + 0.165 * radius
                ZStack {
                    MarkImage(image: image, tint: i == 0 || i == count ? tint : edge, side: side).opacity(1 - blossom)
                    MarkImage(image: turnsInto, tint: i == 0 || i == count ? blossomTint : edge, side: side).opacity(blossom)
                }
                .rotation3DEffect(.degrees(angle), axis: (x: 0, y: 1, z: 0), anchorZ: -depth, perspective: 0.7)
            }
        }
        .rotation3DEffect(.degrees(sin(angle * .pi / 180) * 6.4), axis: (x: 1, y: 0, z: 0), perspective: 0.7)
        .rotationEffect(.degrees(sin(t / 7.2 * 2 * .pi) * 2.6))
    }
}

// MARK: - OpenCode: the wordmark's line-drawing

// From opencode.ai's footer: a hairline traces each outline in 700 ms, a
// small square comes up at each corner as the line reaches it, and a hatch
// opens out from the top left; then the mark fills in solid.
private struct OpenCodeDraw: View {
    static let duration: TimeInterval = 1.0
    let t: TimeInterval
    let tint: Color
    let side: CGFloat

    // The mark's outer box and its hole, on a grid of 240 by 300, and each
    // corner with the share of its outline's length at which it is reached.
    private static let outer = CGRect(x: 0, y: 0, width: 240, height: 300)
    private static let hole = CGRect(x: 60, y: 60, width: 120, height: 180)
    private static let corners: [(CGPoint, Double, Bool)] = [
        (CGPoint(x: 0, y: 0), 0, true), (CGPoint(x: 240, y: 0), 240.0 / 1080, true),
        (CGPoint(x: 240, y: 300), 540.0 / 1080, true), (CGPoint(x: 0, y: 300), 780.0 / 1080, true),
        (CGPoint(x: 60, y: 60), 0, false), (CGPoint(x: 180, y: 60), 120.0 / 600, false),
        (CGPoint(x: 180, y: 240), 300.0 / 600, false), (CGPoint(x: 60, y: 240), 420.0 / 600, false),
    ]

    private static func outline(_ rect: CGRect) -> Path {
        var path = Path()
        path.move(to: CGPoint(x: rect.minX, y: rect.minY))
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.minY))
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
        path.addLine(to: CGPoint(x: rect.minX, y: rect.maxY))
        path.closeSubpath()
        return path
    }

    var body: some View {
        Canvas { context, size in
            // The same box the still mark fills: 16 by 20 of its 24 by 24.
            let unit = size.width / 360
            context.translateBy(x: size.width * 4 / 24, y: size.height * 2 / 24)
            context.scaleBy(x: unit, y: unit)
            let shading = GraphicsContext.Shading.color(tint)
            // The box with the hole cut out of it, filled even-odd.
            var mark = Self.outline(Self.outer)
            mark.addPath(Self.outline(Self.hole))
            let drawn = openCodeCurve(min(1, t / 0.7))
            let inner = openCodeCurve(clamp01((t - 0.15) / 0.7))
            let solid = clamp01((t - 0.85) / 0.15)

            // The hatch, opening from the top left.
            var hatch = context
            let reach = drawn * 600
            var wedge = Path()
            wedge.move(to: .zero)
            wedge.addLine(to: CGPoint(x: reach, y: 0))
            wedge.addLine(to: CGPoint(x: 0, y: reach))
            wedge.closeSubpath()
            hatch.clip(to: mark, style: FillStyle(eoFill: true))
            hatch.clip(to: wedge)
            hatch.opacity = 1 - solid
            var stripes = Path()
            for k in stride(from: -300.0, through: 540, by: 14) {
                stripes.move(to: CGPoint(x: k, y: 0))
                stripes.addLine(to: CGPoint(x: k - 300, y: 300))
            }
            hatch.stroke(stripes, with: shading, lineWidth: 5)

            // The two outlines.
            var lines = context
            lines.opacity = 1 - solid
            let hairline = 1 / unit
            lines.stroke(Self.outline(Self.outer).trimmedPath(from: 0, to: drawn), with: shading, lineWidth: hairline)
            lines.stroke(Self.outline(Self.hole).trimmedPath(from: 0, to: inner), with: shading, lineWidth: hairline)

            // A square at each corner as the line reaches it.
            for (point, share, isOuter) in Self.corners {
                let reached = (isOuter ? 0 : 0.15) + openCodeCurveInverse(share) * 0.7
                let k = clamp01((t - reached) / 0.15), e = 1 - pow(1 - k, 3)
                guard e > 0 else { continue }
                let half = 9 * (0.4 + 0.6 * e)
                var dot = context
                dot.opacity = e * (1 - solid)
                dot.fill(Path(CGRect(x: point.x - half, y: point.y - half, width: 2 * half, height: 2 * half)), with: shading)
            }

            // The mark itself, last.
            var fill = context
            fill.opacity = solid
            fill.fill(mark, with: shading, style: FillStyle(eoFill: true))
        }
        .frame(width: side, height: side)
    }
}

// MARK: - Grok Build: the Cursor cube's tumble

// The hexagon of the mark is a cube. In 1.52 seconds its light face rolls to
// the front, turns half round there and rolls on, landing as the mark it
// started from. Worked out from cursor.com's own clip, frame by frame.
private struct CubeTumble: View {
    static let duration: TimeInterval = 1.52
    let t: TimeInterval
    let tint: Color
    let side: CGFloat

    var body: some View {
        Canvas { context, size in
            context.translateBy(x: size.width / 2, y: size.height / 2)
            context.scaleBy(x: size.width / 2 * 0.6, y: size.height / 2 * 0.6)
            let m = Cube.at(t)
            let shading = GraphicsContext.Shading.color(tint)
            for face in Cube.faces where Cube.apply(m, face.normal)[2] > 1e-3 {
                for triangle in face.triangles {
                    var path = Path()
                    for (i, p) in triangle.enumerated() {
                        let q = Cube.apply(m, p)
                        if i == 0 { path.move(to: CGPoint(x: q[0], y: q[1])) } else { path.addLine(to: CGPoint(x: q[0], y: q[1])) }
                    }
                    path.closeSubpath()
                    context.fill(path, with: shading)
                    context.stroke(path, with: shading, style: StrokeStyle(lineWidth: 0.07, lineJoin: .round))
                }
            }
        }
        .frame(width: side, height: side)
    }
}

// Tiny bit of 3D for the tumbling cube: an isometric cube built from the
// mark's three visible faces, plain 3x3 rotation matrices, and the keyframed
// tumble/twist curves. Arrays instead of simd to keep it Sendable-friendly
// and readable; it's 5 faces, perf doesn't matter here.
private enum Cube {
    typealias Vector = [Double]
    typealias Matrix = [[Double]]

    struct Face {
        var normal: Vector
        var triangles: [[Vector]]
    }

    private static let s2 = 2.0.squareRoot(), s3 = 3.0.squareRoot(), s6 = 6.0.squareRoot()
    private static let right: Vector = [1 / s2, 1 / s6, 1 / s3]
    private static let top: Vector = [0, -2 / s6, 1 / s3]
    private static let left: Vector = [-1 / s2, 1 / s6, 1 / s3]

    private static func vertex(_ a: Double, _ b: Double, _ c: Double) -> Vector {
        (0..<3).map { a * right[$0] + b * top[$0] + c * left[$0] }
    }

    // Rodrigues' rotation about a unit axis.
    static func rotation(_ axis: Vector, _ angle: Double) -> Matrix {
        let (x, y, z) = (axis[0], axis[1], axis[2]), c = cos(angle), s = sin(angle), k = 1 - c
        return [[c + x * x * k, x * y * k - z * s, x * z * k + y * s],
                [y * x * k + z * s, c + y * y * k, y * z * k - x * s],
                [z * x * k - y * s, z * y * k + x * s, c + z * z * k]]
    }

    static func multiply(_ a: Matrix, _ b: Matrix) -> Matrix {
        a.map { row in (0..<3).map { j in row[0] * b[0][j] + row[1] * b[1][j] + row[2] * b[2][j] } }
    }

    static func apply(_ m: Matrix, _ v: Vector) -> Vector {
        m.map { $0[0] * v[0] + $0[1] * v[1] + $0[2] * v[2] }
    }

    private static let theta = acos(1 / s3)
    private static let tumbleAxis: Vector = [0.5, 3.0.squareRoot() / 2, 0]
    private static let viewAxis: Vector = [0, 0, 1]

    // The three faces seen at rest: the top half dark, the right half dark,
    // the left all light; the dark parts are the arrow cut out of the mark.
    // The two faces on the far side carry the same pattern turned round, so
    // that the cube lands looking exactly as it started.
    static let faces: [Face] = {
        let c0 = vertex(1, 1, 1), ur = vertex(1, 1, -1), t0 = vertex(-1, 1, -1), ul = vertex(-1, 1, 1)
        let lr = vertex(1, -1, -1), b0 = vertex(1, -1, 1), ll = vertex(-1, -1, 1)
        let start = [
            Face(normal: top, triangles: [[ul, t0, ur]]),
            Face(normal: right, triangles: [[ur, lr, b0]]),
            Face(normal: left, triangles: [[c0, ul, ll], [c0, ll, b0]]),
        ]
        let turned = multiply(rotation(viewAxis, .pi), rotation(tumbleAxis, 2 * theta))
        return start + start.prefix(2).map { face in
            Face(normal: apply(turned, face.normal), triangles: face.triangles.map { $0.map { apply(turned, $0) } })
        }
    }()

    // Monotone cubic through the keyframes, so the speed never jumps.
    private static func monotone(_ xs: [Double], _ ys: [Double]) -> @Sendable (Double) -> Double {
        let n = xs.count
        var d = [Double](repeating: 0, count: n - 1), m = [Double](repeating: 0, count: n)
        for k in 0..<(n - 1) { d[k] = (ys[k + 1] - ys[k]) / (xs[k + 1] - xs[k]) }
        for k in 1..<(n - 1) { m[k] = d[k - 1] * d[k] <= 0 ? 0 : (d[k - 1] + d[k]) / 2 }
        for k in 0..<(n - 1) {
            if d[k] == 0 { m[k] = 0; m[k + 1] = 0; continue }
            let a = m[k] / d[k], b = m[k + 1] / d[k], q = a * a + b * b
            if q > 9 { let s = 3 / q.squareRoot(); m[k] = s * a * d[k]; m[k + 1] = s * b * d[k] }
        }
        let slopes = m
        return { x in
            let m = slopes
            if x <= xs[0] { return ys[0] }
            if x >= xs[n - 1] { return ys[n - 1] }
            var k = 0
            while x > xs[k + 1] { k += 1 }
            let h = xs[k + 1] - xs[k], t = (x - xs[k]) / h, t2 = t * t, t3 = t2 * t
            return (2 * t3 - 3 * t2 + 1) * ys[k] + (t3 - 2 * t2 + t) * h * m[k]
                + (-2 * t3 + 3 * t2) * ys[k + 1] + (t3 - t2) * h * m[k + 1]
        }
    }

    private static let tumble = monotone([0, 0.05, 0.42, 0.88, 1.18, 1.52], [0, 0, 0.92, 1.12, 2, 2])
    private static let twist = monotone([0, 0.92, 1.3, 1.52], [0, 0, 1, 1])

    // The cube's transform `t` seconds in: tumble, then a half twist so it
    // lands the right way up, with a slight swell mid-flight.
    static func at(_ t: Double) -> Matrix {
        let m = multiply(rotation(viewAxis, .pi * twist(t)), rotation(tumbleAxis, theta * tumble(t)))
        let grow = 1 + 0.18 * sin(.pi * clamp01((t - 0.15) / 0.95))
        return m.map { $0.map { $0 * grow } }
    }
}
