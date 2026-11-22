import XCTest
@testable import GChatCore

@MainActor final class NativeLaunchLinkTests: XCTestCase {
    private let server = try! ServerOrigin("https://gchat.test")
    private func link(_ to: String, origin: String = "https://gchat.test") throws -> NativeLaunchLink {
        var url = URLComponents(string: "gchat-launch-spike://open")!
        url.queryItems = [URLQueryItem(name: "server", value: origin), URLQueryItem(name: "to", value: to)]
        return try NativeLaunchLink(url.url!)
    }
    func testBareAndValidatedRoutes() throws {
        let bare = try NativeLaunchLink(URL(string: "gchat-launch-spike://open")!)
        XCTAssertNil(bare.server); XCTAssertNil(bare.to)
        XCTAssertEqual(try link("/settings/general/audio").to, "/settings/general/audio")
        XCTAssertEqual(try link("/admin/users?status=all&offset=25").to, "/admin/users?offset=25")
        XCTAssertEqual(try link("/dialogs/00000000-0000-4000-8000-000000000001").server, server)
    }
    func testRejectsUntrustedEnvelopeAndTargets() throws {
        for raw in ["https://open", "gchat-launch-spike://open/", "gchat-launch-spike://other", "gchat-launch-spike://user@open", "gchat-launch-spike://open:80", "gchat-launch-spike://open#fragment", "gchat-launch-spike://open?to=%2Fcalls", "gchat-launch-spike://open?server=https%3A%2F%2Fgchat.test&server=https%3A%2F%2Fgchat.test", "gchat-launch-spike://open?server=https%3A%2F%2Fgchat.test&to=%2Fcalls&token=secret"] {
            XCTAssertThrowsError(try NativeLaunchLink(URL(string: raw)!), raw)
        }
        for route in ["https://evil.test/calls", "//evil.test/calls", "/calls?token=secret", "/calls#fragment", "/unknown", "/settings/../calls", "/login?serverUrl=https://evil.test"] {
            XCTAssertThrowsError(try link(route))
        }
        XCTAssertThrowsError(try link("/calls", origin: "http://gchat.test"))
    }
    func testRejectsHTTPSLinks() throws {
        XCTAssertThrowsError(try NativeLaunchLink(URL(string: "https://launch.gchat.test/open?server=https%3A%2F%2Fgchat.test&to=%2Fcalls")!))
    }
    func testLatestTargetWaitsForLoginAndCurrentRouterAndIsConsumedOnce() throws {
        let intent = NativeLaunchIntent()
        intent.receive(try link("/calls"))
        XCTAssertNil(try intent.delivery(server: server, authenticated: false, ready: true))
        intent.receive(try link("/settings/general/audio"))
        XCTAssertNil(try intent.delivery(server: server, authenticated: true, ready: false))
        let delivered = try XCTUnwrap(intent.delivery(server: server, authenticated: true, ready: true))
        XCTAssertEqual(delivered.to, "/settings/general/audio")
        XCTAssertEqual(try intent.delivery(server: server, authenticated: true, ready: true)?.to, delivered.to)
        intent.complete(delivered)
        XCTAssertNil(try intent.delivery(server: server, authenticated: true, ready: true))
    }
    func testMismatchAndCancellationDoNotReplayLater() throws {
        let intent = NativeLaunchIntent()
        intent.receive(try link("/calls", origin: "https://other.test"))
        XCTAssertThrowsError(try intent.delivery(server: server, authenticated: true, ready: true))
        XCTAssertNil(try intent.delivery(server: try ServerOrigin("https://other.test"), authenticated: true, ready: true))
        intent.receive(try link("/calls")); intent.cancel()
        XCTAssertNil(try intent.delivery(server: server, authenticated: true, ready: true))
    }
    func testStaleCompletionCannotConsumeANewerLinkAndAnUnacknowledgedTargetSurvivesResync() throws {
        let intent = NativeLaunchIntent()
        intent.receive(try link("/calls"))
        let old = try XCTUnwrap(intent.delivery(server: server, authenticated: true, ready: true))
        XCTAssertNil(try intent.delivery(server: server, authenticated: true, ready: false))
        XCTAssertEqual(try intent.delivery(server: server, authenticated: true, ready: true)?.to, "/calls")
        intent.receive(try link("/settings"))
        intent.complete(old)
        XCTAssertEqual(try intent.delivery(server: server, authenticated: true, ready: true)?.to, "/settings")
    }
    func testLoginNeverReplacesAnAuthenticatedNativeSession() throws {
        let intent = NativeLaunchIntent()
        intent.receive(try link("/login"))
        XCTAssertNil(try intent.delivery(server: server, authenticated: true, ready: true))
        intent.receive(try link("/login?returnTo=%2Fsettings"))
        XCTAssertEqual(try intent.delivery(server: server, authenticated: true, ready: true)?.to, "/settings")
    }
}
