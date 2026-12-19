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
}
