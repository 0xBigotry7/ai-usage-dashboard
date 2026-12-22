import Foundation
import XCTest
@testable import UsageMenuBar

// Answers the history reads in place of a collector: each range after a wait of
// its own, with one reading that says which range it was asked for.
private final class SlowHistory: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var waits: [String: TimeInterval] = [:]
    nonisolated(unsafe) static var failing = false

    override class func canInit(with request: URLRequest) -> Bool { request.url?.path == "/api/history" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let hours = request.url?.query?.replacingOccurrences(of: "hours=", with: "") ?? ""
        let status = Self.failing ? 500 : 200
        DispatchQueue.global().asyncAfter(deadline: .now() + (Self.waits[hours] ?? 0)) { [self] in
            let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
            let body = #"{"points":[{"providerId":"p","windowId":"\#(hours)","usedPercent":10,"capturedAt":"2030-01-01T00:00:00Z"}]}"#
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(body.utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
    }
}

@MainActor
final class UsageHistoryTests: XCTestCase {
    override func setUp() async throws {
        SlowHistory.waits = [:]
        SlowHistory.failing = false
        URLProtocol.registerClass(SlowHistory.self)
    }

    override func tearDown() async throws { URLProtocol.unregisterClass(SlowHistory.self) }

    func testASlowAnswerForAnEarlierRangeDoesNotReplaceTheOneAskedForLast() async {
        SlowHistory.waits = ["168": 0.3]
        let history = UsageHistory()
        let earlier = Task { await history.load(.week, demo: []) }
        try? await Task.sleep(for: .milliseconds(50))
        await history.load(.day, demo: [])
        await earlier.value
        XCTAssertEqual(history.range, .day)
        XCTAssertEqual(history.points("p", "24").count, 1)
        XCTAssertTrue(history.points("p", "168").isEmpty)
    }

    // Back to a range that is still fresh: nothing is sent for it, and the
    // answer to the other range is on its way.
    func testGoingBackToARangeStillHeldIsAlsoTheLastOneAskedFor() async {
        SlowHistory.waits = ["168": 0.3]
        let history = UsageHistory()
        await history.load(.day, demo: [])
        let other = Task { await history.load(.week, demo: []) }
        try? await Task.sleep(for: .milliseconds(50))
        await history.load(.day, demo: [])
        await other.value
        XCTAssertEqual(history.range, .day)
        XCTAssertEqual(history.points("p", "24").count, 1)
        XCTAssertTrue(history.points("p", "168").isEmpty)
    }

    func testAReadGivenUpIsNotAFailedRead() async {
        SlowHistory.waits = ["168": 0.3]
        let history = UsageHistory()
        await history.load(.day, demo: [])
        let given = Task { await history.load(.week, demo: []) }
        try? await Task.sleep(for: .milliseconds(50))
        given.cancel()
        await given.value
        XCTAssertFalse(history.failed)
        XCTAssertEqual(history.points("p", "24").count, 1)

        SlowHistory.failing = true
        await history.load(.week, demo: [])
        XCTAssertTrue(history.failed)
    }
}
