import Foundation
import SwiftUI

// This file and Translations.swift are also compiled into the desktop widget
// (see scripts/build-menu-bar.mjs), so they can't use the rest of the app.

// The languages the panel speaks. The product's name, the sources' names and
// their plan names stay as they are in every language; the rings turn the
// same way in every language too, and only the layout around them is
// mirrored for Arabic.
enum AppLanguage: String, CaseIterable, Identifiable {
    case system
    case english = "en"
    case simplifiedChinese = "zh-Hans"
    case traditionalChinese = "zh-Hant"
    case japanese = "ja"
    case korean = "ko"
    case arabic = "ar"
    case spanish = "es"
    case french = "fr"

    static let preferenceKey = "appLanguage"

    var id: String { rawValue }

    // Each language is listed under its own name, so that it can be found
    // by someone who reads only that language.
    var nativeName: String {
        switch self {
        case .system: tr("Same as the system")
        case .english: "English"
        case .simplifiedChinese: "简体中文"
        case .traditionalChinese: "繁體中文"
        case .japanese: "日本語"
        case .korean: "한국어"
        case .arabic: "العربية"
        case .spanish: "Español"
        case .french: "Français"
        }
    }

    // The language picked in the settings; nil while it follows the system.
    static var chosen: AppLanguage? {
        let stored = UserDefaults.standard.string(forKey: preferenceKey).flatMap(AppLanguage.init(rawValue:))
        return stored == .system ? nil : stored
    }

    // The language in use: the one chosen, or the first of the system's
    // preferred languages that the panel speaks, or English.
    static var current: AppLanguage {
        resolve(UserDefaults.standard.string(forKey: preferenceKey), preferred: Locale.preferredLanguages)
    }

    // Split out from `current` so the tests can feed in any system language
    // list without touching UserDefaults.
    static func resolve(_ stored: String?, preferred: [String]) -> AppLanguage {
        if let stored, let chosen = AppLanguage(rawValue: stored), chosen != .system { return chosen }
        for identifier in preferred {
            let language = Locale(identifier: identifier).language
            switch language.languageCode?.identifier {
            case "en": return .english
            // The script is worked out from the region when the tag has none:
            // "zh-HK" is Traditional, "zh-Hans-HK" is not.
            case "zh": return language.script?.identifier == "Hant" ? .traditionalChinese : .simplifiedChinese
            case "ja": return .japanese
            case "ko": return .korean
            case "ar": return .arabic
            case "es": return .spanish
            case "fr": return .french
            default: continue
            }
        }
        return .english
    }

    // How dates and numbers are written in this language. If the Mac speaks it
    // too, the Mac's own settings win, such as a 24-hour clock or the day
    // before the month. A language picked only for the app has none to follow.
    var locale: Locale { locale(mac: .current) }

    func locale(mac: Locale) -> Locale {
        let language = self == .system ? AppLanguage.current : self
        let own = Locale(identifier: language.rawValue)
        // `resolve` answers English for a language the app doesn't speak, so
        // the language codes have to match as well.
        let shared = mac.language.languageCode == own.language.languageCode
            && AppLanguage.resolve(nil, preferred: [mac.identifier]) == language
        guard language == .arabic else { return shared ? mac : own }
        // The Arabic wording has its figures in Western digits (%, 7, 365), so
        // the dates and numbers beside it are written with the same ones.
        var components = Locale.Components(locale: shared ? mac : own)
        components.numberingSystem = .init("latn")
        return Locale(components: components)
    }

    var layoutDirection: LayoutDirection { self == .arabic ? .rightToLeft : .leftToRight }
}

// The words of the panel in the language in use. The English wording is the
// key; wording with no translation, such as a note a collector sends in
// English, is shown as it is.
func tr(_ english: String) -> String {
    translation(english, in: AppLanguage.current) ?? english
}

// Wording with values in it: `%@` for text, `%d` for whole numbers.
func tr(_ english: String, _ values: CVarArg...) -> String {
    let language = AppLanguage.current
    return String(format: translation(english, in: language) ?? english, locale: language.locale, arguments: values)
}

// nil means "no entry", which `tr` treats as "show the English". The tables
// live in Translations.swift.
func translation(_ english: String, in language: AppLanguage) -> String? {
    switch language {
    case .system, .english: english
    case .simplifiedChinese: simplifiedChineseWords[english]
    case .traditionalChinese: traditionalChineseWords[english]
    case .japanese: japaneseWords[english]
    case .korean: koreanWords[english]
    case .arabic: arabicWords[english]
    case .spanish: spanishWords[english]
    case .french: frenchWords[english]
    }
}

// Short phrases in a row: "This week · Resets in 3d". Read right to left each
// is set apart from the next. Otherwise a Latin name at the front turns the
// whole line around, and a number ends up beside the wrong word.
func phrases(_ parts: [String], in language: AppLanguage = .current) -> String {
    let parts = parts.filter { !$0.isEmpty }
    guard !parts.isEmpty, language.layoutDirection == .rightToLeft else { return parts.joined(separator: " · ") }
    return "\u{200F}" + parts.map { "\u{2067}" + $0 + "\u{2069}" }.joined(separator: " · ")
}

// "4d 6h" / "3h 12m" / "12d" / "9m": two units at most and never one of zero,
// as the system writes it in the other languages.
func shortDuration(_ seconds: Double) -> String {
    let minutes = Int((seconds / 60).rounded())
    func pair(_ large: Int, _ unit: String, _ small: Int, _ minor: String) -> String {
        "\(large)\(unit)" + (small > 0 ? " \(small)\(minor)" : "")
    }
    if minutes >= 1440 { return pair(minutes / 1440, "d", minutes % 1440 / 60, "h") }
    if minutes >= 60 { return pair(minutes / 60, "h", minutes % 60, "m") }
    return "\(max(1, minutes))m"
}

// The same in the language in use.
func localizedShortDuration(_ seconds: Double) -> String {
    let language = AppLanguage.current
    guard language != .english else { return shortDuration(seconds) }
    let formatter = DateComponentsFormatter()
    var calendar = Calendar.current
    calendar.locale = language.locale
    formatter.calendar = calendar
    formatter.unitsStyle = .abbreviated
    formatter.maximumUnitCount = 2
    let minutes = max(1, (seconds / 60).rounded())
    formatter.allowedUnits = minutes >= 1440 ? [.day, .hour] : minutes >= 60 ? [.hour, .minute] : [.minute]
    return formatter.string(from: minutes * 60) ?? shortDuration(seconds)
}

// Applied once at the top of every window and panel: the language's own
// direction of reading, its way of writing dates and numbers, and a fresh
// drawing of everything when the language changes.
struct SpeaksChosenLanguage: ViewModifier {
    // A view that keeps state of its own across a change of language (the
    // dashboard remembers which page is open) passes false and rebuilds
    // only what lies under that state.
    var rebuilds = true
    @AppStorage(AppLanguage.preferenceKey) private var stored = AppLanguage.system.rawValue

    func body(content: Content) -> some View {
        let language = AppLanguage.current
        let spoken = content
            .environment(\.locale, language.locale)
            .environment(\.layoutDirection, language.layoutDirection)
        if rebuilds { spoken.id(stored) } else { spoken }
    }
}

// The name of a limit as the collector sends it: "This week", or with the
// name of an allowance in front, as in "Fable this week". The allowance's
// name stays; the rest is translated.
func trLimitName(_ name: String) -> String {
    if translation(name, in: AppLanguage.current) != nil { return tr(name) }
    // "Gemini models · Weekly": an allowance, then its limit.
    let parts = name.components(separatedBy: " · ")
    if parts.count > 1 { return parts.map(trLimitName).joined(separator: " · ") }
    // A span the collector has no name for: "3-day", "8-hour".
    if let span = name.wholeMatch(of: #/(\d+(?:\.\d+)?)-(day|hour)/#) {
        return tr(span.2 == "day" ? "%@-day" : "%@-hour", String(span.1))
    }
    for base in ["This week", "This month", "This session", "Weekly", "Monthly", "5-hour", "Daily", "Wk", "Mo", "5h"] {
        let suffix = " " + base.lowercased()
        guard name.hasSuffix(suffix), name.count > suffix.count else { continue }
        return String(name.dropLast(suffix.count)) + " " + tr(base).lowercased()
    }
    return name
}

// A note or an error as the collector sends it, in English. Most are whole
// sentences with an entry of their own. The collector also joins notes with
// " · ", puts a value or another note inside a sentence and ends a network
// error with the system's code; those are put together again from translated
// parts. What nobody translated is shown as it is.
func trCollectorMessage(_ message: String) -> String {
    let language = AppLanguage.current
    if let whole = translation(message, in: language) { return whole }
    return message.components(separatedBy: " · ").map { collectorNote($0, in: language) ?? $0 }.joined(separator: " · ")
}

// The sentences the collector fills in, with %@ where the value goes. Each is
// an entry of the tables as well. Those that take a whole note in front of
// their own words come first: a sentence with a value in it would otherwise
// take the rest of the note for its value.
let collectorMessageFormats = [
    "%@ Showing the last status-line reading.",
    "%@ No usage reported yet in this period.",
    "%@ Could not read the Claude Code session logs on this machine.",
    "%@ Some log records were skipped, for a line over 4 MB or an impossible token count, so this total is approximate.",
    "%@ Some log records were skipped, for a line over 4 MB or an impossible token count, so this is marked as approximate.",
    "Remote snapshot temporarily unavailable; showing last good data.%@",
    "retrying (%@/%@): %@",
    "Claude Code exited before answering: %@",
    "Claude Code is not signed in for usage. Run %@ in a terminal and use /login.",
    "Claude Code could not return usage: %@",
    "Claude usage endpoint answered HTTP %@.",
    "Claude usage endpoint unreachable: %@.",
    "The log reader stopped before it finished, so these are the counts it read at %@.",
    "The log reader did not finish within %@ seconds.",
    "The log reader ended before it answered (%@).",
    "The log reader could not be started: %@",
    "The log reader could not be reached: %@",
    "Cannot read the connection settings in ~/%@: %@. No source is read until this is fixed.",
    "This source entry must be an object in ~/%@. This source is off until that is corrected.",
    "\"%@\" must be %@ or %@ in ~/%@. This source is off until that is corrected.",
    "Unexpected redirect from service (HTTP %@); credentials were not forwarded.",
    "%@ hours ago",
    "%@ days ago",
    "%@ does not point to a program that can be run.",
    "agy usage failed: %@",
    "no answer within %@ seconds",
    "ended by %@",
    "exit code %@",
    "The cached Codex access token expired %@. Open Codex in this profile and refresh usage.",
    "The account also holds %@.",
    "Credits by model: %@",
    "+%@ more",
    "%@ model %@ in the past 7 days",
    "Limit reached: %@. One shared allowance covers every paid Go model.",
    "This key has no spending limit. Spent this month: $%@.",
    "Cloud view-code verification returned HTTP %@",
    "Cloud snapshot returned HTTP %@",
    "Local %@ session logs",
    "%@ and local logs",
    "%@ contains invalid characters. Re-copy the value without spaces or line breaks.",
    "%@ contains invalid characters.",
    "%@ session logs not found on this machine. Run %@ once to create them, or set %@ if its data directory is elsewhere.",
    "Agent Plan quota check failed (%@); showing Coding Plan usage.",
    "Coding Plan quota check failed (%@); showing Agent Plan usage.",
    "Aggregated across %@ active team seats with staggered billing cycles.",
    "Aggregated across %@ active team %@.",
    "Alibaba Bailian CLI failed: %@",
    "Alibaba Bailian returned an invalid ratio for %@.",
    "Unlimited quota. All-time spend: $%@.",
    "All-time spend: $%@.",
    "Available balance: $%@.",
    "Could not read the %@ session logs on this machine.",
    "MiniMax API wallet balance (%@). Cumulative cash spend: %@ %@.",
    "MiniMax API wallet balance (%@).",
    "MiniMax error code %@",
    "Month spend: $%@.",
    "No %@ token usage recorded on this machine in the last 7 days.",
    "Remaining balance: %@ %@.",
    "Sub2API error code %@",
    "Token credit remaining: $%@.",
    "Unlimited relay token.%@",
    "Unsafe or invalid dot-path segment: \"%@\".",
    "Z.AI error code %@",
    "arkcli usage failed: %@",
]

// One note in `language`, or nil if no entry and no format fits it.
private func collectorNote(_ note: String, in language: AppLanguage) -> String? {
    if let whole = translation(note, in: language) { return whole }
    // "Connection refused (ECONNREFUSED)": the code stays.
    if let coded = note.wholeMatch(of: #/(.+) \(([A-Z_]+)\)/#), let label = translation(String(coded.1), in: language) {
        return label + " (\(coded.2))"
    }
    for format in collectorMessageFormats {
        guard let values = filledIn(note, format: format), let translated = translation(format, in: language) else { continue }
        // A value may be a note itself: the error a retry ended with.
        return String(format: translated, arguments: values.map { collectorNote($0, in: language) ?? $0 })
    }
    return nil
}

// What stands in `text` where `format` has %@, or nil if the text is not of
// that shape. Each value is as short as it can be and never empty.
private func filledIn(_ text: String, format: String) -> [String]? {
    let fixed = format.components(separatedBy: "%@")
    guard text.hasPrefix(fixed[0]), text.hasSuffix(fixed[fixed.count - 1]),
          text.count > fixed[0].count + fixed[fixed.count - 1].count else { return nil }
    var rest = text.dropFirst(fixed[0].count).dropLast(fixed[fixed.count - 1].count)
    var values: [String] = []
    for words in fixed.dropFirst().dropLast() {
        guard let found = rest.dropFirst().range(of: words) else { return nil }
        values.append(String(rest[..<found.lowerBound]))
        rest = rest[found.upperBound...]
    }
    guard !rest.isEmpty else { return nil }
    return (values + [String(rest)]).map { $0.trimmingCharacters(in: .whitespaces) }
}
