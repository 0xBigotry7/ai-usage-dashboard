import SwiftUI

// The halo that breathes around a live dot. It never stops while the window is
// open, so it is left to Core Animation: as a SwiftUI animation it would lay
// the whole window out again on every frame.
struct PulseHalo: NSViewRepresentable {
    let color: Color
    // The halo's width at rest and at its widest.
    let from: CGFloat
    let to: CGFloat

    func makeNSView(context: Context) -> HaloView { HaloView() }

    func updateNSView(_ view: HaloView, context: Context) {
        view.show(NSColor(color), from: from, to: to)
    }

    final class HaloView: NSView {
        private let halo = CALayer()
        private var span: (from: CGFloat, to: CGFloat) = (0, 0)

        override init(frame: NSRect) {
            super.init(frame: frame)
            wantsLayer = true
            layer?.addSublayer(halo)
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        func show(_ color: NSColor, from: CGFloat, to: CGFloat) {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            effectiveAppearance.performAsCurrentDrawingAppearance { halo.backgroundColor = color.cgColor }
            if span != (from, to) {
                span = (from, to)
                halo.bounds = CGRect(x: 0, y: 0, width: to, height: to)
                halo.cornerRadius = to / 2
                halo.opacity = 0.34
                halo.transform = CATransform3DMakeScale(from / to, from / to, 1)
                breathe()
            }
            CATransaction.commit()
        }

        override func layout() {
            super.layout()
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            halo.position = CGPoint(x: bounds.midX, y: bounds.midY)
            CATransaction.commit()
        }

        // A layer loses its animations with its window.
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if window != nil { breathe() }
        }

        private func breathe() {
            guard span.to > 0 else { return }
            let size = CABasicAnimation(keyPath: "transform.scale")
            size.fromValue = span.from / span.to
            size.toValue = 1
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = 0.34
            fade.toValue = 0.08
            let breath = CAAnimationGroup()
            breath.animations = [size, fade]
            breath.duration = 1.6
            breath.autoreverses = true
            breath.repeatCount = .infinity
            breath.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            halo.add(breath, forKey: "breath")
        }
    }
}
