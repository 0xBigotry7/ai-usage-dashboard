import AppKit
import XCTest
@testable import UsageMenuBar

final class AppIconTests: XCTestCase {
    // The tile sits on Apple's grid: clear around it, solid within, and
    // every size of the icon set comes out at its own pixel size.
    @MainActor
    func testIconIsDrawnOnTheGridAtEverySize() throws {
        let master = try AppIcon.drawn()
        XCTAssertEqual(master.width, 1024)
        XCTAssertEqual(master.height, 1024)
        let bitmap = NSBitmapImageRep(cgImage: master)
        XCTAssertEqual(bitmap.colorAt(x: 20, y: 20)?.alphaComponent ?? 1, 0, accuracy: 0.01)
        XCTAssertEqual(bitmap.colorAt(x: 512, y: 860)?.alphaComponent ?? 0, 1, accuracy: 0.01)

        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("AppIcon-\(UUID().uuidString).iconset")
        defer { try? FileManager.default.removeItem(at: folder) }
        try AppIcon.export(to: folder)
        let files = try FileManager.default.contentsOfDirectory(atPath: folder.path).sorted()
        XCTAssertEqual(files.count, 10)
        let small = try XCTUnwrap(NSBitmapImageRep(data: Data(contentsOf: folder.appendingPathComponent("icon_16x16.png"))))
        XCTAssertEqual(small.pixelsWide, 16)
        let large = try XCTUnwrap(NSBitmapImageRep(data: Data(contentsOf: folder.appendingPathComponent("icon_512x512@2x.png"))))
        XCTAssertEqual(large.pixelsWide, 1024)
    }
}
