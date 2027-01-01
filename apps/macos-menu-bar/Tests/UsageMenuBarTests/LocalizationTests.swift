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
        let folder = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("macos-widget")
        let words = try ["UsageWidget.swift", "WidgetBoard.swift"].flatMap { file in
            try String(contentsOf: folder.appendingPathComponent(file), encoding: .utf8)
                .matches(of: /\btr\("([^"]+)"/).map { String($0.output.1) }
        }
        XCTAssertGreaterThan(words.count, 10)
        for word in words {
            for (language, table) in tables { XCTAssertNotNil(table[word], "\(language.rawValue): \(word)") }
        }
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
        }
    }

    // A sentence with a value in it is matched against its English format,
    // and a value that is a note of its own is translated too.
    func testACollectorMessageWithAValueInItIsTranslated() {
        speaking("zh-Hans") {
            XCTAssertEqual(trCollectorMessage("Claude usage endpoint answered HTTP 503."), "Claude 用量接口返回了 HTTP 503。")
            // One note in front of another: each keeps its own value.
            XCTAssertEqual(trCollectorMessage("Claude usage endpoint unreachable: timeout. Showing the last status-line reading."),
                           "连不上 Claude 用量接口：超时。显示的是上一次状态行读数。")
            XCTAssertEqual(trCollectorMessage("Subscription allowance reported by Grok Build. No usage reported yet in this period."),
                           tr("Subscription allowance reported by Grok Build.") + "本周期内尚未报告用量。")
            XCTAssertEqual(trCollectorMessage("The cached Codex access token expired 3 hours ago. Open Codex in this profile and refresh usage."),
                           "Codex 缓存的访问令牌已过期（3 小时前）。请用这个配置打开 Codex，再刷新用量。")
            XCTAssertEqual(trCollectorMessage("Credits by model: Demo model 12.5 · Other model 3 · +2 more"),
                           "各模型点数：Demo model 12.5 · Other model 3 · 另有 2 个")
            XCTAssertEqual(trCollectorMessage("Official usage API · 1,234 model requests in the past 7 days"),
                           "官方用量 API · 近 7 天 1,234 次模型请求")
            XCTAssertEqual(trCollectorMessage("Remote snapshot temporarily unavailable; showing last good data. Cloud snapshot returned HTTP 502"),
                           "远端快照暂时不可用，显示的是最近一次有效数据。云端快照返回了 HTTP 502")
            XCTAssertEqual(trCollectorMessage(#""codex.quota" must be true or false in ~/.usage-hub/desktop.json. This source is off until that is corrected."#),
                           "“codex.quota”必须是 true 或 false（见 ~/.usage-hub/desktop.json）。改正之前，这个来源保持关闭。")
            // How a card was read: a product's name stays.
            XCTAssertEqual(trCollectorMessage("Claude usage endpoint and local logs"), "Claude 用量接口，以及本地日志")
            XCTAssertEqual(trCollectorMessage("Codex app-server"), "Codex app-server")
            // Nothing stands where the value should.
            XCTAssertEqual(trCollectorMessage("Credits by model: "), "Credits by model: ")
            XCTAssertEqual(trLimitName("Gemini models · 5 hours"), "Gemini models · 5 小时")
        }
        speaking("fr") {
            XCTAssertEqual(trCollectorMessage("agy usage failed: no answer within 20 seconds"),
                           "Échec d’agy usage\u{00A0}: aucune réponse en 20 secondes")
        }
        speaking("en") {
            let joined = "Claude usage endpoint unreachable: timeout. Showing the last status-line reading."
            XCTAssertEqual(trCollectorMessage(joined), joined)
        }
        for format in collectorMessageFormats {
            XCTAssertTrue(format.contains("%@"), format)
            for (language, table) in tables { XCTAssertNotNil(table[format], "\(language.rawValue): \(format)") }
        }
    }

    // Every text in the collector's sources that a card can show has an
    // entry, and one with a value in it is a format the app knows. A new text
    // fails here until it is translated, or named below as one the app never
    // shows.
    func testWhatTheCollectorWritesOnACardIsTranslated() throws {
        let collector = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("collector")
        // Their texts go to the log, the terminal, the cloud, HTTP routes, or a web form.
        // tool-updates.mjs holds commands, shown as they are typed, and
        // discovery.mjs only looks for files.
        let elsewhere: Set = [
            "server.mjs", "muse-form.mjs", "claude-statusline.mjs", "history.mjs",
            "outbound-snapshot.mjs", "outbound-inspector.mjs", "cloud-channel.mjs",
            "cloud-sync.mjs", "sign-in-page.mjs", "codex-app-server.mjs",
            "burn-rate.mjs", "collector-lock.mjs", "exchange-rates.mjs",
            "exporter.mjs", "fleet-merge.mjs", "pricing.mjs", "subscriptions.mjs",
            "log-cache.mjs", "codex-log-cache.mjs", "tool-updates.mjs", "discovery.mjs",
        ]
        // How a count was made (`assumption`), which the app does not show.
        let assumptions = ["Counts ", "Estimated as ", "Past-7-day "]
        let notShown: Set = [
            // Names of a balance, an allowance or a row of models; the app has its own or keeps them.
            "Available credits", "Available balance (%@)", "Available balance (USD)",
            "Cash balance (%@)", "Remaining balance (%@)", "Remaining credit (USD)", "Token credit remaining (USD)",
            "AI credits this month", "Prepaid credits",
            "Referral token balance", "Key credit remaining", "Gemini models", "Claude and GPT models",
            "Unattributed model", "Codex subscription (combined)", "Kimi Code subscription (combined)",
            // Replaced by the source's sign-in message, or kept in the collector.
            "Missing GITHUB_COPILOT_TOKEN or GITHUB_COPILOT_USERNAME",
            "not a plain HTTPS address", "no reading", "Zstandard unavailable", "Rollout exceeds 2 GiB",
            "Expected a regular log file", "Expected a regular WAL file", "Reading the hosted dashboard",
            "Unsupported extra CLI source: %@",
            // A command, for Claude Code's settings.
            "if [ -r ~/.usage-hub/%@ ]; then sh ~/.usage-hub/%@; else cat; fi 2>/dev/null",
            // Answers to the Muse form on the web.
            "Free weekly remaining must be a percentage from 0 to 100.",
            "The weekly reset must be between now and 8 days from now.",
            "Referral token balance must be a whole number, without separators.",
            // Only for an app from before this sentence, which shows it in English.
            "This app is older than the local collector. Update the app, then try again.",
        ]
        var texts: Set<String> = []
        for folder in [collector, collector.appendingPathComponent("providers")] {
            for file in try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
            where file.pathExtension == "mjs" && !elsewhere.contains(file.lastPathComponent) {
                let source = try String(contentsOf: file, encoding: .utf8).replacing(#/"\s*\+\s*"/#, with: "")
                texts.formUnion(quotedTexts(in: Array(source)).flatMap { $0.components(separatedBy: " · ") })
            }
        }
        // Words in a row, not all of them capitalised as a name is.
        let sentences = texts.filter { text in
            text.contains(#/[a-z] [A-Za-z]/#) && text.replacing("%@", with: "").contains(#/(^|[ "(])[a-z]/#)
                && !notShown.contains(text) && !assumptions.contains { text.hasPrefix($0) }
        }
        XCTAssertGreaterThan(sentences.count, 100)
        for sentence in sentences {
            for (language, table) in tables { XCTAssertNotNil(table[sentence], "\(language.rawValue): \(sentence)") }
            if sentence.contains("%@") { XCTAssertTrue(collectorMessageFormats.contains(sentence), sentence) }
        }
    }

    // The text of every string in JavaScript `source`, with %@ where a
    // template has ${…}; what stands inside the braces is searched as well.
    // Comments and what is written to the console are passed over.
    private func quotedTexts(in source: [Character]) -> [String] {
        var texts: [String] = []
        var index = 0
        // The index after the bracket that closes the one at `start`.
        func closing(_ start: Int, _ open: Character, _ close: Character) -> Int {
            var depth = 0
            var index = start
            repeat {
                if source[index] == open { depth += 1 }
                if source[index] == close { depth -= 1 }
                index += 1
            } while depth > 0 && index < source.count
            return index
        }
        func starts(_ word: String) -> Bool { source[index...].starts(with: word) }
        func opensRegex(_ at: Int) -> Bool {
            var cursor = at - 1
            while cursor >= 0, source[cursor].isWhitespace { cursor -= 1 }
            guard cursor >= 0 else { return true }
            if "=(,[!:?&|;{}~+-*%^<>".contains(source[cursor]) { return true }
            let wordEnd = cursor + 1
            while cursor >= 0, source[cursor].isLetter || source[cursor].isNumber || source[cursor] == "_" || source[cursor] == "$" {
                cursor -= 1
            }
            let word = String(source[(cursor + 1)..<wordEnd])
            return ["return", "throw", "case", "typeof", "void", "delete", "in", "of", "await", "yield"].contains(word)
        }
        while index < source.count {
            let quote = source[index]
            if starts("//") {
                index = source[index...].firstIndex(of: "\n") ?? source.count
            } else if starts("/*") {
                index += 2
                while index < source.count, !starts("*/") { index += 1 }
            } else if starts("console."), let bracket = source[index...].firstIndex(of: "(") {
                index = closing(bracket, "(", ")")
            } else if quote == "/", opensRegex(index) {
                var end = index + 1
                var inCharacterClass = false
                while end < source.count, source[end] != "\n" {
                    if source[end] == "\\", end + 1 < source.count {
                        end += 2
                        continue
                    }
                    if source[end] == "[" {
                        inCharacterClass = true
                    } else if source[end] == "]" {
                        inCharacterClass = false
                    } else if source[end] == "/", !inCharacterClass {
                        break
                    }
                    end += 1
                }
                if end < source.count, source[end] == "/" {
                    end += 1
                    while end < source.count, source[end].isLetter { end += 1 }
                    index = end
                } else {
                    index += 1
                }
            } else if quote == "\"" || quote == "'" || quote == "`" {
                var text = ""
                var end = index + 1
                // Only a template runs over a line: a quote in a regular
                // expression must not open a string that never ends.
                while end < source.count, source[end] != quote, quote == "`" || source[end] != "\n" {
                    if source[end] == "\\", end + 1 < source.count {
                        text.append(source[end + 1])
                        end += 2
                    } else if quote == "`", source[end] == "$", end + 1 < source.count, source[end + 1] == "{" {
                        let after = closing(end + 1, "{", "}")
                        texts += quotedTexts(in: Array(source[(end + 2)..<(after - 1)]))
                        text += "%@"
                        end = after
                    } else {
                        text.append(source[end])
                        end += 1
                    }
                }
                guard end < source.count, source[end] == quote else {
                    index += 1
                    continue
                }
                // Only skip literals supplied directly to the database or
                // embedded reader. The same words in a card still count.
                let before = String(source[max(0, index - 48)..<index])
                let sql = text.trimmingCharacters(in: .whitespacesAndNewlines)
                let statement = (before.hasSuffix("database.exec(") && sql.hasPrefix("CREATE TABLE IF NOT EXISTS "))
                    || (before.hasSuffix("database.prepare(") && (sql.hasPrefix("SELECT ")
                        || sql.hasPrefix("DELETE FROM monthly_cycles ") || sql.hasPrefix("INSERT OR REPLACE INTO ")))
                    || (quote == "`" && sql.hasPrefix("SELECT\n") && sql.contains("\n  FROM "))
                let reader = before.hasSuffix("const remoteRead = ") && text.hasPrefix("import subprocess\ncode = '''import sqlite3,json\n")
                let logHint = before.hasSuffix(".test(raw) ? raw : ") && text == "invalid value"
                let assumption = before.trimmingCharacters(in: .whitespacesAndNewlines).hasSuffix("assumption:")
                    && text == "Estimated from weekly quota used-percent × subscription capacity. The capacity comes from user calibration. Separate model quotas are excluded from the total."
                if !statement && !reader && !logHint && !assumption { texts.append(text) }
                index = end + 1
            } else {
                index += 1
            }
        }
        return texts
    }

    func testInternalQueriesDoNotHideNearbyCardMessages() {
        let source = """
        database.prepare("SELECT captured_at FROM usage_history")
        database.exec("CREATE TABLE IF NOT EXISTS readings (id INTEGER)")
        const hint = check.test(raw) ? raw : "invalid value"
        const message = "SELECT captured_at FROM usage_history"
        const error = "invalid value"
        const other = "This is a card message."
        """
        XCTAssertEqual(quotedTexts(in: Array(source)),
                       ["SELECT captured_at FROM usage_history", "invalid value", "This is a card message."])
    }

    func testRegexLiteralsWithQuotesAndBackticksDoNotCorruptCollectorExtraction() {
        let source = #"""
        const LOCAL_PATH = /\/Users\/[^\s"'`,;:)]*|\b[A-Za-z]:\\[^\s"'`,;)]*/g;
        const division = total / 2;
        const first = `Unexpected redirect from service (HTTP ${status}); credentials were not forwarded.`;
        // Comment with `backtick` inside
        const second = "Service response exceeded size limit.";
        """#
        XCTAssertEqual(
            quotedTexts(in: Array(source)),
            [
                "Unexpected redirect from service (HTTP %@); credentials were not forwarded.",
                "Service response exceeded size limit.",
            ]
        )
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

    // A percentage after Arabic words is held together, or the sign lands on
    // the wrong side of its number. One that opens the line needs no help.
    func testArabicKeepsAPercentageTogetherInsideASentence() {
        for (english, arabic) in arabicWords {
            let outside = arabic.replacingOccurrences(of: "\u{2066}[^\u{2069}]*\u{2069}", with: "", options: .regularExpression)
            XCTAssertNil(outside.dropFirst(4).range(of: "%%"), english)
            let opens = arabic.unicodeScalars.filter { $0.value == 0x2066 || $0.value == 0x2067 || $0.value == 0x2068 }.count
            let closes = arabic.unicodeScalars.filter { $0.value == 0x2069 }.count
            XCTAssertEqual(opens, closes, "Unbalanced bidi isolates in Arabic: \(english)")
        }
    }

    // "Fable this week · Back in 4d": the Latin name must not turn the line
    // around and send the days to the other end.
    func testPhrasesInARowKeepTheirOrderInArabic() {
        XCTAssertEqual(phrases(["This week", "", "5h 72%"], in: .english), "This week · 5h 72%")
        XCTAssertEqual(phrases(["Fable \u{647}\u{630}\u{627}", "4"], in: .arabic),
                       "\u{200F}\u{2067}Fable \u{647}\u{630}\u{627}\u{2069} · \u{2067}4\u{2069}")
        for language in [AppLanguage.english, .arabic] { XCTAssertEqual(phrases(["", ""], in: language), "") }
    }

    // Every direct and ternary `tr("…")` / `say("…")` wording across the app's
    // Swift sources must exist in all seven non-English translation tables.
    func testEveryAppWordPassedToTrIsTranslatedInAllSevenLanguages() throws {
        let sourcesFolder = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/UsageMenuBar")
        let files = try FileManager.default.contentsOfDirectory(at: sourcesFolder, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "swift" && $0.lastPathComponent != "Translations.swift" && $0.lastPathComponent != "DemoDriver.swift" }
        var literals: Set<String> = []
        for file in files {
            let text = try String(contentsOf: file, encoding: .utf8)
            for match in text.matches(of: #/\b(?:tr|say)\(\s*"((?:[^"\\]|\\.)*)"/#) {
                let raw = String(match.output.1)
                guard !raw.contains(#"\("#) else { continue }
                literals.insert(unescapeSwiftLiteral(raw))
            }
            for match in text.matches(of: #/\b(?:tr|say)\([^,\n?)]*\?\s*"((?:[^"\\]|\\.)*)"\s*:\s*"((?:[^"\\]|\\.)*)"/#) {
                for raw in [String(match.output.1), String(match.output.2)] where !raw.contains(#"\("#) {
                    literals.insert(unescapeSwiftLiteral(raw))
                }
            }
        }
        XCTAssertGreaterThan(literals.count, 550)
        for literal in literals {
            for (language, table) in tables {
                XCTAssertNotNil(table[literal], "\(language.rawValue) missing app literal: \(literal)")
            }
        }
    }

    private func unescapeSwiftLiteral(_ raw: String) -> String {
        raw.replacingOccurrences(of: #"\\""#, with: "\"")
            .replacingOccurrences(of: #"\\n"#, with: "\n")
            .replacingOccurrences(of: #"\\t"#, with: "\t")
            .replacingOccurrences(of: #"\\\\"#, with: "\\")
    }

    // French sets a space that cannot break before : ; ? ! and %.
    func testFrenchNeverBreaksBeforeItsDoublePunctuation() {
        for (english, french) in frenchWords {
            XCTAssertNil(french.range(of: " [:;?!]", options: .regularExpression), "\(english) → \(french)")
            XCTAssertNil(french.range(of: "[^\u{202F}]%%", options: .regularExpression), "\(english) → \(french)")
        }
        speaking("fr") { XCTAssertEqual(formatPercent(64), "64\u{202F}%") }
        speaking("en") { XCTAssertEqual(formatPercent(64), "64%") }
    }

    func testOneOfAThingIsNotWrittenAsSeveral() {
        speaking("en") {
            XCTAssertEqual(tr("1 session"), "1 session")
            XCTAssertEqual(tr("1 source · round done at %@", "4:47 AM"), "1 source · round done at 4:47 AM")
        }
    }
}
