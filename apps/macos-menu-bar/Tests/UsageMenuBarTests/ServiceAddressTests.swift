import XCTest
@testable import UsageMenuBar

final class ServiceAddressTests: XCTestCase {
    // v1.5.1 and earlier look for the key of this Mac's BurnBoard entries under
    // this name. Under another one the Mac would count twice.
    func testTheMacKeepsItsIdentityOnBurnBoard() {
        XCTAssertEqual(ServiceAddress.communityKey, "League.credential.v1.league-api.sailinglabs.ai")
    }

    func testTheNoteOnResetNewsNamesTheHostThatIsAsked() {
        let host = ServiceAddress.host(ServiceAddress.resets)
        XCTAssertEqual(host, URL(string: ServiceAddress.resets)?.host)
        XCTAssertEqual(ServiceAddress.host(ServiceAddress.api), URL(string: ServiceAddress.api)?.host)
        let english = "Every 5 minutes, %@ receives a request from your IP. No accounts, usage or credentials are sent."
        for language in AppLanguage.allCases {
            let words = translation(english, in: language)
            XCTAssertNotNil(words, language.rawValue)
            XCTAssertTrue(String(format: words ?? "", host).contains(host), language.rawValue)
        }
    }
}
