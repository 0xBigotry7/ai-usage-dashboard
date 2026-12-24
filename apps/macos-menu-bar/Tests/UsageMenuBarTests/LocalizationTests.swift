import XCTest
@testable import UsageMenuBar

final class LocalizationTests: XCTestCase {
    private let tables: [AppLanguage: [String: String]] = [
        .simplifiedChinese: simplifiedChineseWords, .traditionalChinese: traditionalChineseWords,
        .japanese: japaneseWords, .korean: koreanWords, .arabic: arabicWords,
        .spanish: spanishWords, .french: frenchWords,
    ]

    func testTheChosenLanguageWinsAndOtherwiseTheSystemsFirstKnownOne() {
        XCTAssertEqual(AppLanguage.resolve("fr", preferred: ["ja-JP"]), .french)
        XCTAssertEqual(AppLanguage.resolve("system", preferred: ["de-DE", "ja-JP"]), .japanese)
        XCTAssertEqual(AppLanguage.resolve(nil, preferred: ["zh-Hant-TW"]), .traditionalChinese)
        XCTAssertEqual(AppLanguage.resolve(nil, preferred: ["zh-HK"]), .traditionalChinese)
        XCTAssertEqual(AppLanguage.resolve(nil, preferred: ["zh-Hans-US"]), .simplifiedChinese)
        XCTAssertEqual(AppLanguage.resolve(nil, preferred: ["zh-Hans-HK"]), .simplifiedChinese)
        XCTAssertEqual(AppLanguage.resolve(nil, preferred: ["de-DE"]), .english)
        XCTAssertEqual(AppLanguage.resolve("nonsense", preferred: []), .english)
        XCTAssertEqual(AppLanguage.arabic.layoutDirection, .rightToLeft)
        XCTAssertEqual(AppLanguage.french.layoutDirection, .leftToRight)
    }

    func testEveryLanguageHasTheSameWords() {
        let keys = Set(simplifiedChineseWords.keys)
        for (language, table) in tables {
            XCTAssertEqual(Set(table.keys), keys, language.rawValue)
            for (english, translated) in table {
                XCTAssertFalse(translated.trimmingCharacters(in: .whitespaces).isEmpty, "\(language.rawValue): \(english)")
            }
        }
    }

    // A translation that drops or adds a value would print the wrong thing,
    // or crash.
    func testTranslationsKeepTheirValues() {
        func values(_ text: String) -> [String] {
            let pattern = try! NSRegularExpression(pattern: "%(@|d|%)")
            return pattern.matches(in: text, range: NSRange(text.startIndex..., in: text)).map {
                String(text[Range($0.range, in: text)!])
            }
        }
        for (language, table) in tables {
            for (english, translated) in table {
                XCTAssertEqual(values(translated), values(english), "\(language.rawValue): \(english)")
            }
        }
    }

    // The widget is built by a script, outside this package, so nothing else
    // here would notice a wording of its own that nobody translated.
    func testTheWidgetsWordsAreTranslated() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("macos-widget/UsageWidget.swift")
        let text = try String(contentsOf: source, encoding: .utf8)
        let words = text.matches(of: /tr\("([^"]+)"/).map { String($0.output.1) }
        XCTAssertGreaterThan(words.count, 5)
        for word in words { XCTAssertNotNil(simplifiedChineseWords[word], word) }
    }

    // These texts come from a file the collector shares, so no `tr("…")` in the
    // app names them. A new source needs an entry for its help and for each label.
    func testTheSourceCatalogIsTranslated() throws {
        let file = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("collector/desktop-sources.json")
        let catalog = try JSONDecoder().decode([SourceSetup].self, from: Data(contentsOf: file))
        XCTAssertGreaterThan(catalog.count, 5)
        for source in catalog {
            for text in [source.help] + source.fields.map(\.label) {
                for (language, table) in tables {
                    XCTAssertNotNil(table[text], "\(language.rawValue), \(source.id): \(text)")
                }
            }
        }
        // The one name that isn't a brand.
        XCTAssertTrue(catalog.contains { $0.name == "Muse allowance" })
        XCTAssertEqual(simplifiedChineseWords["Muse allowance"], "Muse 额度")
    }

    func testTheWidgetIsToldOnlyAChosenLanguage() throws {
        func choices(_ json: String) throws -> DesktopChoices {
            try JSONDecoder().decode(DesktopChoices.self, from: Data(json.utf8))
        }
        XCTAssertEqual(try choices(#"{"version":1,"language":"ar"}"#).language, "ar")
        XCTAssertNil(try choices(#"{"version":1}"#).language)
        // A value it can't read must not lock the app out of its settings.
        XCTAssertNil(try choices(#"{"version":1,"language":7}"#).language)
        XCTAssertFalse(String(decoding: try JSONEncoder().encode(DesktopChoices()), as: UTF8.self).contains("language"))

        let defaults = UserDefaults.standard
        let before = defaults.string(forKey: AppLanguage.preferenceKey)
        defer { defaults.set(before, forKey: AppLanguage.preferenceKey) }
        defaults.set("system", forKey: AppLanguage.preferenceKey)
        XCTAssertNil(AppLanguage.chosen)
        defaults.set("ar", forKey: AppLanguage.preferenceKey)
        XCTAssertEqual(AppLanguage.chosen, .arabic)
    }

    func testDatesFollowTheMacWhenItSpeaksTheSameLanguage() {
        let britain = Locale(identifier: "en_GB"), germany = Locale(identifier: "de_DE")
        XCTAssertEqual(AppLanguage.english.locale(mac: britain).identifier, "en_GB")
        XCTAssertEqual(AppLanguage.japanese.locale(mac: britain).identifier, "ja")
        // The app speaks no German and falls back to English: so do its dates.
        XCTAssertEqual(AppLanguage.english.locale(mac: germany).identifier, "en")
        XCTAssertEqual(AppLanguage.traditionalChinese.locale(mac: Locale(identifier: "zh_TW")).identifier, "zh_TW")
        XCTAssertEqual(AppLanguage.traditionalChinese.locale(mac: Locale(identifier: "zh-Hans_CN")).identifier, "zh-Hant")

        let defaults = UserDefaults.standard
        let before = defaults.string(forKey: AppLanguage.preferenceKey)
        defer { defaults.set(before, forKey: AppLanguage.preferenceKey) }
        defaults.set("zh-Hans", forKey: AppLanguage.preferenceKey)
        let christmas = Date(timeIntervalSince1970: 1_798_200_000)
        XCTAssertTrue(localDateTime(christmas).contains("12月"), localDateTime(christmas))
        XCTAssertTrue(shortDateTime(christmas).contains("12月"), shortDateTime(christmas))
    }

    func testALimitKeepsTheNameOfItsAllowance() {
        let defaults = UserDefaults.standard
        let before = defaults.string(forKey: AppLanguage.preferenceKey)
        defer { defaults.set(before, forKey: AppLanguage.preferenceKey) }
        defaults.set("en", forKey: AppLanguage.preferenceKey)
        XCTAssertEqual(trLimitName("Fable this week"), "Fable this week")
        XCTAssertEqual(trLimitName("Something else"), "Something else")
        defaults.set("zh-Hans", forKey: AppLanguage.preferenceKey)
        if let week = simplifiedChineseWords["this week"] ?? simplifiedChineseWords["This week"] {
            XCTAssertEqual(trLimitName("Fable this week"), "Fable " + week.lowercased())
        }
        XCTAssertEqual(tr("Wording nobody translated"), "Wording nobody translated")
    }

    private func speaking<Result>(_ language: String, _ body: () throws -> Result) rethrows -> Result {
        let defaults = UserDefaults.standard
        let before = defaults.string(forKey: AppLanguage.preferenceKey)
        defer { defaults.set(before, forKey: AppLanguage.preferenceKey) }
        defaults.set(language, forKey: AppLanguage.preferenceKey)
        return try body()
    }

    func testALimitNamedBySpanOrAfterItsAllowanceIsTranslated() {
        speaking("zh-Hans") {
            XCTAssertEqual(trLimitName("Weekly"), "每周")
            XCTAssertEqual(trLimitName("Gemini models · Weekly"), "Gemini models · 每周")
            XCTAssertEqual(trLimitName("3-day"), "3 天")
            XCTAssertEqual(trLimitName("7.5-hour"), "7.5 小时")
        }
        speaking("en") { XCTAssertEqual(trLimitName("3-day"), "3-day") }
    }

    // The collector joins notes, counts retries and appends the system's
    // error code, so no table entry can match the whole text.
    func testAComposedCollectorMessageIsTranslatedPartByPart() {
        let stale = "No newer account reading. Showing the last local snapshot. · Stale data · retrying (1/3): Connection refused (ECONNREFUSED)"
        speaking("en") { XCTAssertEqual(trCollectorMessage(stale), stale) }
        speaking("zh-Hans") {
            XCTAssertEqual(trCollectorMessage(stale),
                           "账户没有更新的读数，显示的是本机最近一次快照。 · 数据已过时 · 正在重试（1/3）：连接被拒绝 (ECONNREFUSED)")
            XCTAssertEqual(trCollectorMessage("Something nobody translated (E_ODD)"), "Something nobody translated (E_ODD)")
            // What the collector answers a refresh with while its settings file is broken.
            XCTAssertEqual(trCollectorMessage("Cannot read desktop connection settings"), "无法读取桌面连接设置")
        }
    }

    // What a card says when a key is wrong. A new source needs an entry.
    func testTheCollectorsSignInMessagesAreTranslated() throws {
        let collector = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("collector")
        let providers = try FileManager.default.contentsOfDirectory(at: collector.appendingPathComponent("providers"), includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "mjs" }
        var messages: [String] = []
        for file in providers {
            let text = try String(contentsOf: file, encoding: .utf8)
            messages += text.matches(of: #/authMessage:\s*"([^"]+)"/#).map { String($0.output.1) }
        }
        let method = try String(contentsOf: collector.appendingPathComponent("collection-method.mjs"), encoding: .utf8)
        messages += method.matches(of: #/message: "([^"]+)"/#).map { String($0.output.1) }
        XCTAssertGreaterThan(messages.count, 8)
        for message in messages {
            for (language, table) in tables { XCTAssertNotNil(table[message], "\(language.rawValue): \(message)") }
        }
    }

    func testNumbersFollowTheAppsLanguage() {
        speaking("fr") { XCTAssertEqual(formatTokens(8_200_000), "8,2M") }
        speaking("en") { XCTAssertEqual(formatTokens(8_200_000), "8.2M") }
        // Arabic wording carries Western digits, so its numbers and dates do too.
        speaking("ar") {
            let written = formatTokens(8_200_000) + shortDateTime(Date(timeIntervalSince1970: 1_798_200_000))
            XCTAssertTrue(written.contains("8"), written)
            XCTAssertFalse(written.unicodeScalars.contains { (0x0660...0x0669).contains($0.value) }, written)
        }
        XCTAssertEqual(AppLanguage.arabic.locale(mac: Locale(identifier: "ar_EG")).numberingSystem.identifier, "latn")
        XCTAssertEqual(AppLanguage.arabic.locale(mac: Locale(identifier: "ar_EG")).region?.identifier, "EG")
    }
}
