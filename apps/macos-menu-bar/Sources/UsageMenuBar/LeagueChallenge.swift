import SwiftUI
import CoreImage
import UniformTypeIdentifiers

// Only ranks and public sample sizes survive a visit. No counters, names or credentials.
struct LeagueSeason: Equatable {
    let period: String
    let rank: Int
    let size: Int
    let tied: Int
    let local: Bool
    let partial: Bool
    /// On the Global board, whose field is not Tokscale's.
    let global: Bool
    /// People ahead may be missing from the field.
    let atBest: Bool

    init?(period:String, rank:Int, size:Int, tied:Int, local:Bool, partial:Bool = false, global:Bool = false, atBest:Bool = false) {
        guard size > 1, size < 1_000_000_000, rank > 0, rank <= size,
              tied > 0, tied <= size - rank + 1, local || (size >= 20 && !partial) else { return nil }
        self.period = period
        self.rank = rank
        self.size = size
        self.tied = tied
        self.local = local
        self.partial = partial
        self.global = global
        self.atBest = atBest
    }

    /// A place that is only "at best" earns none: the history keeps the highest one for good.
    var medal: Int? {
        atBest ? nil : [1,5,10].first { (rank + tied - 1) * 100 <= size * $0 }
    }
    var day: Bool { period.count == 10 }
    var key: String { "League.season.v1." + (global ? "global." : local ? "local." : "community.") + (day ? "day" : "month") }
    var source: String { global ? "GLOBAL BOARD  /  LOCAL ESTIMATE" : local ? "TOKSCALE  /  LOCAL ESTIMATE" : "AI USAGE LEAGUE  /  COMMUNITY" }
    static let install = "https://github.com/0xBigotry7/ai-usage-dashboard#quick-start"

    struct Visit: Codable {
        let rank, size: Int
        let previous: Int?
        let best: Int
        let earned: Int?
    }
    func record(in defaults:UserDefaults = .standard) -> [String:Visit] {
        var history = defaults.data(forKey:key).flatMap { try? JSONDecoder().decode([String:Visit].self,from:$0) } ?? [:]
        let old = history[period]
        let earned = [medal,old?.earned].compactMap { $0 }.min()
        if old?.rank == rank && old?.size == size && old?.earned == earned { return history }
        history[period] = Visit(rank:rank,size:size,previous:old?.rank == rank ? old?.previous : old?.rank,
                                best:min(rank,old?.best ?? rank),earned:earned)
        for expired in history.keys.sorted().dropLast(day ? 90 : 24) { history.removeValue(forKey:expired) }
        if let data = try? JSONEncoder().encode(history) { defaults.set(data,forKey:key) }
        return history
    }
}

// A fixed QR target, generated entirely offline with the required quiet zone.
private let installQR: CGImage? = {
    guard let filter = CIFilter(name:"CIQRCodeGenerator") else { return nil }
    filter.setValue(Data(LeagueSeason.install.utf8),forKey:"inputMessage")
    filter.setValue("M",forKey:"inputCorrectionLevel")
    guard let code = filter.outputImage else { return nil }
    let white = CIImage(color:.white).cropped(to:code.extent.insetBy(dx:-4,dy:-4))
    let image = code.composited(over:white).transformed(by:CGAffineTransform(scaleX:6,y:6))
    return CIContext().createCGImage(image,from:image.extent)
}()

struct LeagueInsignia: View {
    let medal: Int?
    var accent: Color {
        switch medal {
        case 1: Color(red:1,green:0.84,blue:0.58)
        case 5: Color(red:0.81,green:0.72,blue:1)
        case 10: Color(red:0.56,green:0.83,blue:1)
        default: Color(red:0.57,green:0.94,blue:0.88)
        }
    }
    var body: some View {
        ZStack {
            Canvas { ctx,size in
                ctx.translateBy(x:size.width/2,y:size.height/2)
                ctx.scaleBy(x:size.width/256,y:size.height/256)
                let n = medal == 1 ? 8 : medal == 5 ? 6 : medal == 10 ? 5 : 3
                let pi = Double.pi
                let ink = GraphicsContext.Shading.linearGradient(
                    Gradient(colors:[accent,.indigo,accent,.white,accent,.indigo,accent]),
                    startPoint:CGPoint(x:-100,y:-86),endPoint:CGPoint(x:108,y:102))
                for i in 0..<96 {
                    let f = Double(i)/96
                    var path = Path()
                    for j in 0...240 {
                        let a = Double(j)*pi/120
                        let wave = cos(Double(n)*a + f*2*pi)
                        let radius = 82 + 18*wave + 11*cos(2*pi*f)
                        let t = a + 0.18*sin(2*pi*f)
                        let point = CGPoint(x:radius*sin(t),y:-radius*cos(t))
                        if j == 0 { path.move(to:point) } else { path.addLine(to:point) }
                    }
                    ctx.opacity = 0.70
                    ctx.stroke(path,with:ink,lineWidth:i%12 == 0 ? 0.86 : 0.39)
                }
                for r in [44.0,47.0,115.0,122.0] {
                    ctx.opacity = 0.65
                    ctx.stroke(Path(ellipseIn:CGRect(x:-r,y:-r,width:r*2,height:r*2)),with:ink,lineWidth:0.55)
                }
                for i in 0..<120 {
                    ctx.rotate(by:.degrees(3))
                    let major = i%10 == 0
                    ctx.fill(Path(CGRect(x:-0.45,y:-121,width:0.9,height:major ? 5 : 1.6)),with:.color(accent))
                }
            }
            GeometryReader { g in
                VStack(spacing:0) {
                    Text(medal == nil ? "LEAGUE" : "TOP").font(.system(size:g.size.width*0.04,weight:.medium,design:.monospaced)).tracking(1)
                    Text(medal.map { "\($0)%" } ?? "∞").font(.system(size:g.size.width*0.112,weight:.semibold,design:.rounded))
                }.foregroundStyle(accent).frame(width:g.size.width,height:g.size.height)
            }
        }.aspectRatio(1,contentMode:.fit)
    }
}

struct LeagueChallengeCard: View {
    let season: LeagueSeason
    var body: some View {
        let seal = LeagueInsignia(medal:season.medal)
        VStack(spacing:0) {
            HStack {
                Text("AI Usage League").font(.system(size:18,weight:.semibold))
                Spacer()
                Text(season.day ? "DAILY SEASON" : "MONTHLY SEASON").font(.system(size:11,design:.monospaced)).foregroundStyle(seal.accent)
            }
            seal.frame(width:245,height:245).padding(.vertical,7)
            Text(season.source).tracking(1.6).font(.system(size:11,weight:.medium,design:.monospaced)).foregroundStyle(seal.accent)
            HStack(alignment:.firstTextBaseline,spacing:10) {
                Text("#\(season.rank)").font(.system(size:58,weight:.semibold,design:.rounded))
                Text("/  \(season.size)").font(.system(size:25,design:.rounded)).foregroundStyle(.white.opacity(0.7))
            }.lineLimit(1).minimumScaleFactor(0.65)
            Text(season.period + " UTC" + (season.tied > 1 ? "   ·   TIED" : "") + (season.partial ? "   ·   PARTIAL LOGS" : "") + (season.atBest ? "   ·   AT BEST" : ""))
                .font(.system(size:12,design:.monospaced)).foregroundStyle(.white.opacity(0.8))
            Spacer()
            Rectangle().fill(seal.accent.opacity(0.35)).frame(height:1)
            HStack {
                VStack(alignment:.leading,spacing:8) {
                    Text(tr("Where do you rank?")).font(.system(size:23,weight:.semibold))
                    Text(tr("Install AI Usage Dashboard")).font(.system(size:14))
                    Text("npx ai-usage-hub").font(.system(size:13,design:.monospaced)).foregroundStyle(seal.accent)
                }
                Spacer()
                if let installQR {
                    Image(decorative:installQR,scale:1).interpolation(.none).resizable().frame(width:90,height:90)
                }
            }.padding(.top,17)
        }.padding(30).frame(width:480,height:600).foregroundStyle(.white)
            .background(RadialGradient(colors:[Color(red:0.13,green:0.17,blue:0.32),Color(red:0.025,green:0.045,blue:0.09)],center:UnitPoint(x:0.48,y:0.3),startRadius:20,endRadius:330))
            // The saved picture is laid out from left to right in every language,
            // so the preview is too: mirrored, it would read "/ 65 #8".
            .environment(\.layoutDirection,.leftToRight)
    }
}

struct LeagueChallenge: View {
    let season: LeagueSeason
    @State private var history: [String:LeagueSeason.Visit] = [:]
    @State private var error = false
    @State private var preview = false
    var body: some View {
        let badge = LeagueInsignia(medal:season.medal)
        let previous = history[season.period]?.previous
        let best = history.filter { $0.key <= season.period }.values.map(\.best).min() ?? season.rank
        VStack(alignment:.leading,spacing:10) {
            HStack(spacing:14) {
                badge.frame(width:94,height:94)
                VStack(alignment:.leading,spacing:5) {
                    Text((season.global ? tr("Global board") + "  ·  " : "") + (season.day ? tr("Daily season") : tr("Monthly season")))
                        .font(.caption).foregroundStyle(badge.accent)
                    Text(season.medal.map { tr("Top %d%%", $0) } ?? tr("Challenger")).font(.title2.bold())
                    Text((previous.map { ($0 > season.rank ? "↑ " : "↓ ") + String(abs($0-season.rank)) } ?? tr("First result")) +
                         "  ·  " + tr("Best #%d",best)).monospacedDigit()
                }
            }
            DisclosureGroup(tr("Season history")) {
                ForEach(history.keys.sorted(by:>),id:\.self) { key in
                    if let h = history[key] {
                        HStack {
                            Text(key+" UTC")
                            Spacer()
                            if let earned = h.earned {
                                Text(tr("Top %d%%", earned)).font(.caption.bold()).foregroundStyle(LeagueInsignia(medal:earned).accent)
                            }
                            Text("#\(h.rank) / \(h.size)")
                        }.monospacedDigit()
                    }
                }
                Text(tr("History shows the latest place and highest badge observed. Arrows compare the previous distinct place. Local history covers 90 daily or 24 monthly seasons.")).font(.caption)
                Button(tr("Clear this history")) {
                    UserDefaults.standard.removeObject(forKey:season.key)
                    history = [:]
                }
            }
            Button(tr("Preview challenge card")) { preview.toggle() }
            if preview {
                LeagueChallengeCard(season:season).scaleEffect(0.6).frame(width:288,height:360)
                HStack {
                    Button(tr("Save PNG…")) { save() }
                    ShareLink(item:invitation) {
                        Label(tr("Invite"),systemImage:"square.and.arrow.up")
                    }
                }
            }
        }.padding(14).foregroundStyle(.white).tint(badge.accent)
            .background(Color(red:0.05,green:0.075,blue:0.135),in:RoundedRectangle(cornerRadius:14))
            // The card is dark in light mode too, so its controls are drawn for the dark.
            .environment(\.colorScheme,.dark)
            .onChange(of:season,initial:true) { history = season.record() }
            .alert(tr("Export failed"),isPresented:$error) { Button(tr("OK")) {} }
    }
    private var invitation: String {
        let summary = "\(season.source) · \(season.period) UTC · #\(season.rank)/\(season.size)"
        let text = summary + (season.partial ? " · Partial logs" : "") + (season.atBest ? " · At best" : "")
        return [text,tr("Try AI Usage Dashboard"),LeagueSeason.install].joined(separator:"\n")
    }
    private func save() {
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.png]
        panel.nameFieldStringValue = "League-" + (season.global ? "Global-" : "") + "Challenge-" + season.period + ".png"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        let renderer = ImageRenderer(content:LeagueChallengeCard(season:season))
        renderer.scale = 2.5
        do {
            guard let image = renderer.cgImage,
                  let data = NSBitmapImageRep(cgImage:image).representation(using:.png,properties:[:]) else { throw CocoaError(.fileWriteUnknown) }
            try data.write(to:url,options:.atomic)
        } catch { self.error = true }
    }
}
