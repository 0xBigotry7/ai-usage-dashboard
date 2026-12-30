import CoreGraphics
import XCTest
@testable import UsageMenuBar

final class LeagueMedalAtlasTests: XCTestCase {
    func testBundledArtworkCoversTheNativeCatalog() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let atlas = try XCTUnwrap(LeagueMedalAtlas(in: root.appendingPathComponent("collector/league")))
        for badge in LeagueAwards(rows: []).badges {
            let image = try XCTUnwrap(atlas[badge.id], badge.id)
            XCTAssertEqual(image.width, image.height)
        }
        XCTAssertNil(atlas["unknown"])
    }

    func testTilesFollowTheManifestAcrossRowBoundaries() throws {
        let gray = CGColorSpaceCreateDeviceGray()
        let pixels = Data((1...48).map(UInt8.init))
        let provider = try XCTUnwrap(CGDataProvider(data: pixels as CFData))
        let sheet = try XCTUnwrap(CGImage(width: 8, height: 6, bitsPerComponent: 8, bitsPerPixel: 8,
                                          bytesPerRow: 8, space: gray, bitmapInfo: [], provider: provider,
                                          decode: nil, shouldInterpolate: false, intent: .defaultIntent))
        let ids = (1...48).map { "id-\($0)" }
        let atlas = try XCTUnwrap(LeagueMedalAtlas(ids: ids, sheet: sheet))
        let pixel = try XCTUnwrap(CGContext(data: nil, width: 1, height: 1, bitsPerComponent: 8,
                                             bytesPerRow: 1, space: gray, bitmapInfo: 0))
        for n in [48, 9, 8, 1] {
            let tile = try XCTUnwrap(atlas["id-\(n)"])
            pixel.draw(tile, in: CGRect(x: 0, y: 0, width: 1, height: 1))
            XCTAssertEqual(pixel.data?.load(as: UInt8.self), UInt8(n))
        }
        XCTAssertNil(LeagueMedalAtlas(ids: ["orbit", "orbit"], sheet: sheet))
        XCTAssertNil(LeagueMedalAtlas(ids: ids + ["out-of-bounds"], sheet: sheet))
        let cropped = try XCTUnwrap(atlas["id-1"])
        XCTAssertNil(LeagueMedalAtlas(ids: ids, sheet: cropped))
    }
}
