import SwiftUI
import UserNotifications

// What is known about each account's sign-in, by card.
struct SignInLog: Codable, Equatable {
    // Its last reading while it was signed in. Without one the account was
    // never set up, and there is nothing to have run out.
    private(set) var lastRead: [String: Date] = [:]
    // When it was first refused. A tool can say so by mistake, so the next
    // answer has to say the same.
    private var refused: [String: Date] = [:]
    private var told = Set<String>()

    // Takes in one answer; true when the user should hear that the sign-in ended.
    mutating func isDue(_ id: String, state: String, answered: Date) -> Bool {
        switch state {
        case "ready":
            // A reading kept from before the refusal is not a new sign-in.
            if let first = refused[id], answered <= first { return false }
            lastRead[id] = answered
            refused[id] = nil
            told.remove(id)
            return false
        case "auth_error":
            guard lastRead[id] != nil, !told.contains(id) else { return false }
            guard let first = refused[id] else {
                refused[id] = answered
                return false
            }
            return answered > first
        default:
            // Not reached, or not read: that says nothing about the sign-in.
            return false
        }
    }

    mutating func noteTold(_ id: String) { told.insert(id) }
}

// One notification when a command line that was signed in no longer is. A click
// opens Sources at that account's own command; signing in stays with the tool.
@MainActor
final class SignInNotices: ObservableObject {
    static let shared = SignInNotices()
    nonisolated static let idPrefix = "usage-menu.sign-in."

    private enum Keys {
        static let enabled = "usage-menu.sign-in-notices"
        static let log = "usage-menu.sign-in-log"
    }

    private let defaults: UserDefaults
    private var log: SignInLog
    private var sending = Set<String>()

    @Published var enabled: Bool {
        didSet { defaults.set(enabled, forKey: Keys.enabled) }
    }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        enabled = defaults.object(forKey: Keys.enabled) as? Bool ?? true
        log = defaults.data(forKey: Keys.log).flatMap { try? JSONDecoder().decode(SignInLog.self, from: $0) } ?? SignInLog()
    }

    // The cards to tell about, from the collector's latest round.
    func due(_ providers: [UsageProvider], choices: DesktopChoices) -> [UsageProvider] {
        let before = log
        let due = providers.filter { provider in
            guard let answered = provider.updatedDate, provider.sourceKind != "remote_snapshot",
                  signInCommand(card: provider.id, status: nil, choices: choices) != nil else { return false }
            return log.isDue(provider.id, state: provider.state, answered: answered)
        }
        if log != before { keep() }
        return enabled ? due : []
    }

    func words(for provider: UsageProvider) -> (title: String, body: String) {
        let title = tr("%@ needs you to sign in again", provider.name)
        let read = log.lastRead[provider.id] ?? Date()
        let time = Calendar.current.isDateInToday(read)
            ? read.formatted(.dateTime.hour().minute().locale(AppLanguage.current.locale)) : shortDateTime(read)
        return (title, tr("Its limits stopped at %@. Click for the sign-in command.", time))
    }

    func noteTold(_ id: String) {
        log.noteTold(id)
        keep()
    }

    func look(at providers: [UsageProvider], choices: DesktopChoices) {
        for provider in due(providers, choices: choices) where sending.insert(provider.id).inserted {
            let words = words(for: provider)
            let content = UNMutableNotificationContent()
            content.title = words.title
            content.body = words.body
            content.sound = .default
            let request = UNNotificationRequest(identifier: Self.idPrefix + provider.id, content: content, trigger: nil)
            Task {
                defer { sending.remove(provider.id) }
                guard await Self.mayNotify() else { return }
                do {
                    try await UNUserNotificationCenter.current().add(request)
                    noteTold(provider.id)
                } catch {
                    NSLog("Sign-in notification failed: %@", String(describing: error))
                }
            }
        }
    }

    // Asks the first time, as the other notifications do.
    static func mayNotify() async -> Bool {
        let center = UNUserNotificationCenter.current()
        switch await center.notificationSettings().authorizationStatus {
        case .authorized, .provisional, .ephemeral: return true
        case .notDetermined: return (try? await center.requestAuthorization(options: [.alert, .sound])) ?? false
        default: return false
        }
    }

    private func keep() {
        if let data = try? JSONEncoder().encode(log) { defaults.set(data, forKey: Keys.log) }
    }
}
