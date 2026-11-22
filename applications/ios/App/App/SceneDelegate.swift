import UIKit
import GChatCore

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func sceneDidBecomeActive(_ scene: UIScene) {
        (window?.rootViewController as? ShellViewController)?.becameActive()
    }

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
               options connectionOptions: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        if let response = connectionOptions.notificationResponse { ChatNotifications.shared.intent(response.notification.request.content.userInfo) }
        let window = UIWindow(windowScene: scene)
        window.rootViewController = ShellViewController()
        self.window = window
        window.makeKeyAndVisible()
        for context in connectionOptions.urlContexts {
            openNativeLink(context.url, cold: true)
        }
    }

    func scene(_ scene: UIScene, openURLContexts contexts: Set<UIOpenURLContext>) {
        for context in contexts { openNativeLink(context.url, cold: false) }
    }

    private func openNativeLink(_ url: URL, cold: Bool) {
        guard let link = try? NativeLaunchLink(url) else { return }
        (window?.rootViewController as? ShellViewController)?.openNativeLink(link)
        #if DEBUG
        if link.to == nil { showLaunchSpikeReceipt(url, cold: cold) }
        #endif
    }

    #if DEBUG
    private func showLaunchSpikeReceipt(_ url: URL, cold: Bool) {
        guard url.absoluteString == "gchat-launch-spike://open", let window else { return }
        window.viewWithTag(71403)?.removeFromSuperview()
        let receipt = UIButton(type: .system)
        receipt.tag = 71403
        receipt.accessibilityIdentifier = "gchat.launch-spike.received"
        receipt.setTitle(cold ? "Ссылка получена: холодный запуск. Закрыть" : "Ссылка получена: повторный запуск. Закрыть", for: .normal)
        receipt.titleLabel?.numberOfLines = 0
        receipt.titleLabel?.textAlignment = .center
        receipt.backgroundColor = .systemGreen
        receipt.setTitleColor(.black, for: .normal)
        receipt.layer.cornerRadius = 12
        receipt.addAction(UIAction { [weak receipt] _ in receipt?.removeFromSuperview() }, for: .touchUpInside)
        receipt.translatesAutoresizingMaskIntoConstraints = false
        window.addSubview(receipt)
        NSLayoutConstraint.activate([
            receipt.topAnchor.constraint(equalTo: window.safeAreaLayoutGuide.topAnchor, constant: 12),
            receipt.leadingAnchor.constraint(equalTo: window.leadingAnchor, constant: 16),
            receipt.trailingAnchor.constraint(equalTo: window.trailingAnchor, constant: -16),
            receipt.heightAnchor.constraint(greaterThanOrEqualToConstant: 64)
        ])
    }
    #endif
}

/// Owns native configuration and session independently of either WebView.
final class ShellViewController: UIViewController {
    private var child: UIViewController?
    private let serverKey = "gchat.server.v1"
    private var transport: SharedWebSocket?
    private var calls: NativeCallsCoordinator?
    private var pendingLaunchLink: NativeLaunchLink?

    func openNativeLink(_ link: NativeLaunchLink) {
        loadViewIfNeeded()
        guard link.to != nil else { return }
        if let main = child as? MainViewController {
            guard link.server == main.server else { showLaunchServerMismatch(); return }
            main.openNativeLink(link)
        } else {
            pendingLaunchLink = link
        }
    }

    private func showLaunchServerMismatch() {
        guard presentedViewController == nil else { return }
        let alert = UIAlertController(title: "Другой сервер", message: "В приложении выбран другой сервер. Продолжите в PWA или выберите нужный сервер в приложении.", preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Понятно", style: .default))
        present(alert, animated: true)
    }

    override var preferredStatusBarStyle: UIStatusBarStyle { .darkContent }

    func becameActive() { calls?.foreground() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        DeviceController.prepareStorage()
        #if DEBUG
        // Test-only launch configuration; the ordinary app still uses its server picker.
        let arguments = ProcessInfo.processInfo.arguments
        if let bundle = Bundle.main.bundleIdentifier,
           bundle == "com.gchat.bridgeharness" || bundle.hasPrefix("com.gchat.bridgeharness.dev."),
           let index = arguments.firstIndex(of: "--bridge-server"), arguments.indices.contains(index + 1),
           let server = try? ServerOrigin(arguments[index + 1]) {
            open(server)
            return
        }
        #endif
        if let saved = UserDefaults.standard.string(forKey: serverKey),
           let server = try? ServerOrigin(saved) {
            open(server)
        } else {
            selectServer()
        }
    }

    private func open(_ server: ServerOrigin) {
        UserDefaults.standard.set(server.url.absoluteString, forKey: serverKey)
        let bundle = Bundle.main.bundleIdentifier!
        var authService = bundle + ".auth"
        #if DEBUG
        if Bundle.main.object(forInfoDictionaryKey: "GChatTestBuild") as? String == "YES",
           bundle == "com.gchat.bridgeharness" || bundle.hasPrefix("com.gchat.bridgeharness.dev.") {
            // Keychain survives uninstall: a test install must not restore old harness sessions.
            authService = bundle + ".test.auth"
        }
        #endif
        let manager = SessionManager(
            server: server,
            storage: KeychainSessionStorage(service: authService),
            transport: HTTPAuthTransport(),
            onClear: { session in
                guard let account = session.accountID else { return }
                try await MainActor.run { try ChatLocalStorage.forServer(session.server).purge(account: account) }
            }
        )
        let deviceKey = "gchat.device.v1." + server.url.absoluteString
        let transport = SharedWebSocket(
            server: server,
            access: { force in try await manager.restore(force: force)?.tokens.access_token },
            readDevice: { UserDefaults.standard.string(forKey: deviceKey + "." + $0) },
            saveDevice: { sessionID, deviceID in UserDefaults.standard.set(deviceID, forKey: deviceKey + "." + sessionID) }
        )
        self.calls?.bind(nil)
        self.transport?.stop()
        self.transport = transport
        let calls = NativeCallsCoordinator(server: server, transport: transport)
        self.calls = calls
        transport.onInvalidSession = { Task { try? await manager.invalidate() } }
        // Restore native connectivity even when the remote Web cannot load.
        Task { @MainActor [weak self] in
            if let session = try? await manager.restore(), let id = session.sessionID {
                guard self?.transport === transport else { return }
                calls.bind(session)
                transport.start(sessionID: id)
            }
        }
        let main = MainViewController(server: server, sessions: manager, transport: transport, calls: calls)
        main.onThemeColor = { [weak self, weak main] color in
            guard let self, let main, self.child === main else { return }
            self.view.backgroundColor = color
        }
        main.onChangeServer = { [weak self] in
            guard let self else { return }
            self.pendingLaunchLink = nil
            UserDefaults.standard.removeObject(forKey: self.serverKey)
            self.selectServer()
        }
        show(main)
        if let link = pendingLaunchLink {
            pendingLaunchLink = nil
            if link.server == server { main.openNativeLink(link) }
            else { showLaunchServerMismatch() }
        }
    }

    private func selectServer() {
        calls?.bind(nil)
        calls = nil
        transport?.stop()
        transport = nil
        let startup = ServerViewController()
        startup.onSelect = { [weak self] server in self?.open(server) }
        show(startup)
    }

    private func show(_ controller: UIViewController) {
        child?.willMove(toParent: nil)
        child?.view.removeFromSuperview()
        child?.removeFromParent()
        addChild(controller)
        controller.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(controller.view)
        let bottom = controller is MainViewController ? view.bottomAnchor : view.safeAreaLayoutGuide.bottomAnchor
        NSLayoutConstraint.activate([
            controller.view.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            controller.view.bottomAnchor.constraint(equalTo: bottom, constant: controller is MainViewController ? -4 : 0),
            controller.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            controller.view.trailingAnchor.constraint(equalTo: view.trailingAnchor)
        ])
        controller.didMove(toParent: self)
        child = controller
    }
}
