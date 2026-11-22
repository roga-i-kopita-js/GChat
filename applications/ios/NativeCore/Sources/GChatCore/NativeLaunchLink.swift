import Foundation

/// An external launch request never carries authentication or changes the selected server.
public struct NativeLaunchLink: Sendable {
    public let server: ServerOrigin?
    public let to: String?

    public init(_ url: URL) throws {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme == "gchat-launch-spike", parts.host == "open", parts.path.isEmpty,
              parts.user == nil, parts.password == nil, parts.port == nil, parts.fragment == nil else {
            throw DeviceCommandError("INVALID_ARGUMENT")
        }
        if parts.query == nil && parts.scheme == "gchat-launch-spike" {
            server = nil; to = nil
            return
        }
        let items = parts.queryItems ?? []
        guard items.count == 2, Set(items.map(\.name)) == ["server", "to"],
              let origin = items.first(where: { $0.name == "server" })?.value,
              let route = items.first(where: { $0.name == "to" })?.value else {
            throw DeviceCommandError("INVALID_ARGUMENT")
        }
        let source = try ServerOrigin(origin)
        let target = try NativeNavigationTarget(route, server: source)
        server = source; to = target.value
    }
}

/// The latest URL waits for the current authenticated router, never for an old Web cycle.
@MainActor public final class NativeLaunchIntent {
    public struct Delivery {
        public let revision: Int
        public let to: String
    }
    private var pending: NativeLaunchLink?
    private var revision = 0
    public init() {}
    public func receive(_ link: NativeLaunchLink) { revision += 1; pending = link }
    public func cancel() { revision += 1; pending = nil }

    public func delivery(server: ServerOrigin, authenticated: Bool, ready: Bool) throws -> Delivery? {
        guard let request = pending else { return nil }
        guard let origin = request.server, let route = request.to else { pending = nil; return nil }
        guard origin == server else { pending = nil; throw DeviceCommandError("INVALID_ARGUMENT") }
        guard authenticated, ready else { return nil }
        let target = try NativeNavigationTarget(route, server: server)
        // A browser login page cannot log out an independently authenticated native session.
        if target.path == "/login" {
            guard let to = URLComponents(string: target.value)?.queryItems?.first(where: { $0.name == "returnTo" })?.value else { pending = nil; return nil }
            return Delivery(revision: revision, to: to)
        }
        return Delivery(revision: revision, to: target.value)
    }

    public func complete(_ delivery: Delivery) {
        if revision == delivery.revision { pending = nil }
    }
}
