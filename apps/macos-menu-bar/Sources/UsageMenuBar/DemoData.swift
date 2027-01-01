import Foundation

// What `--demo` shows. Entirely synthetic: demo mode must never open the
// collector or local sessions. The screenshots in docs/images are made from
// it, so it has one card for each shape a card can take.
//
// `state` picks another set, for the layouts the usual one cannot show:
// "empty" is a first run with no source; "first" is the first seconds of one;
// "unopened" has tools that only have to be opened once and "old" what they
// said a while ago; "trouble" has a stale reading, a rejected sign-in, a source
// awaiting setup and a limit used up; "full" has three accounts, long names,
// every token layer and three balances; "devices" has accounts synced from two
// other devices, and a stack too tall to show whole.
//
// `linked` adds the cards another Mac sends through Cloud Sync.
//
// `say` puts the demo's own words into the language in use, so a screenshot
// in another language has no English left in it; plain English without it.
func menuBarDemoData(state: String? = nil, linked: Bool = false, say: (String) -> String = { $0 }) -> Data {
    let now = Date()
    let iso = ISO8601DateFormatter()
    let day = 86_400.0
    let demoNote = "Synthetic example, not a real limit."
    func reset(_ days: Double) -> String { iso.string(from: now.addingTimeInterval(days * day)) }
    func window(_ id: String, _ label: String, _ seconds: Double, _ used: Double, _ resetDays: Double) -> [String: Any] {
        ["id": id, "label": label, "durationSeconds": seconds, "usedPercent": used, "resetsAt": reset(resetDays)]
    }
    func ring(_ source: String, _ id: String, _ caption: String, _ tag: String, _ long: String,
              _ seconds: Double, _ used: Double, _ resetDays: Double?, scope: String? = nil) -> [String: Any] {
        var ring: [String: Any] = [
            "id": scope == nil ? id : "\(source):\(id)", "source": source, "windowId": id,
            "caption": caption, "tag": tag, "long": long, "durationSeconds": seconds, "usedPercent": used,
        ]
        if let scope { ring["scope"] = scope }
        if let resetDays { ring["resetsAt"] = reset(resetDays) }
        return ring
    }
    // `group` keeps the windows of two allowances in one plan apart, the way
    // the collector names them: the history is looked up by window id.
    func week(_ source: String, _ used: Double, _ resetDays: Double? = 3, group: String = "") -> [String: Any] {
        ring(source, group + "weekly", "This week", "Wk", "Weekly", 7 * day, used, resetDays)
    }
    func fiveHour(_ source: String, _ used: Double, _ resetDays: Double? = 0.1, group: String = "") -> [String: Any] {
        ring(source, group + "five_hour", "This session", "5h", "5-hour", 18_000, used, resetDays)
    }
    func plan(_ id: String, _ name: String, _ shortName: String, _ accent: String, windows: [[String: Any]],
              pools: [[String: Any]], views: [String], defaultView: String) -> [String: Any] {
        [
            "id": id, "name": name, "shortName": shortName, "accent": accent,
            "state": "ready", "plan": say("Demo data"), "updatedAt": iso.string(from: now),
            "windows": windows,
            "gauge": ["pools": pools, "views": views, "defaultView": defaultView],
            "message": demoNote,
        ]
    }
    func tokens(_ basis: String, _ total: Double) -> [String: Any] {
        [
            "basis": basis, "periodId": "today", "estimated": false,
            "totalTokens": total, "inputTokens": total * 0.96, "outputTokens": total * 0.04,
            "models": [["id": "demo-model", "label": say("Demo coding model"), "estimatedTokens": total]],
        ]
    }

    // One limit.
    var codex = plan("codex", "OpenAI Codex", "CX", "#7864ff",
        windows: [window("weekly", say("Weekly demo allowance"), 7 * day, 91, 5)],
        pools: [["id": "main", "rings": [week("codex", 91, 5)]]], views: ["concentric"], defaultView: "concentric")
    codex["tokenUsage"] = tokens("session_logs", 3_100_000)
    // A plan limit and a limit for one model inside it, on two accounts: the
    // cards share a stack.
    func claude(_ number: Int, suffix: String, _ used: Double, fable: Double, resetDays: Double, today: Double) -> [String: Any] {
        var card = plan("claude" + suffix, "Claude Code #\(number)", "CL", "#d97757",
            windows: [window("weekly", say("Weekly demo allowance"), 7 * day, used, resetDays)],
            pools: [["id": "main", "rings": [
                week("claude" + suffix, used, resetDays),
                ring("claude-fable" + suffix, "weekly", "Fable this week", "Fable", "Fable weekly", 7 * day, fable, resetDays, scope: "Fable"),
            ]]], views: ["concentric", "inside"], defaultView: "concentric")
        card["sourceName"] = "Claude Code"
        card["accountNumber"] = number
        card["tokenUsage"] = tokens("session_logs", today)
        return card
    }
    // Three windows on one allowance.
    let openCode = plan("opencode-go", "OpenCode Go", "OC", "#d2d2d2",
        windows: [
            window("five_hour", "5-hour", 18_000, 0, 0.1), window("weekly", "Weekly", 7 * day, 1, 5),
            window("monthly", "Monthly", 30 * day, 82, 5),
        ],
        pools: [["id": "main", "rings": [
            ring("opencode-go", "monthly", "This month", "Mo", "Monthly", 30 * day, 82, 5),
            week("opencode-go", 1, 5), fiveHour("opencode-go", 0),
        ]]], views: ["concentric", "inside"], defaultView: "inside")
    // Two separate allowances in one plan.
    let antigravity = plan("antigravity", "Antigravity", "AG", "#94b9ff",
        windows: [window("gemini_weekly", "Gemini models · Weekly", 7 * day, 0, 6)],
        pools: [
            ["id": "gemini", "name": "Gemini", "rings": [week("antigravity", 0, 6, group: "gemini_"), fiveHour("antigravity", 1, group: "gemini_")]],
            ["id": "claude", "name": "Claude", "brand": "claude",
             "rings": [week("antigravity", 0, nil, group: "claude_"), fiveHour("antigravity", 0, nil, group: "claude_")]],
        ], views: ["inside", "beside"], defaultView: "beside")
    let kimi = plan("kimi", "Kimi Code", "KM", "#1796ff",
        windows: [window("weekly", say("Weekly demo allowance"), 7 * day, 18, 3)],
        pools: [["id": "main", "rings": [week("kimi", 18)]]], views: ["concentric"], defaultView: "concentric")
    // No limit to draw: a token count stands in for the rings.
    let openAI: [String: Any] = [
        "id": "openai-api", "name": "OpenAI API", "shortName": "OA", "accent": "#10a37f",
        "state": "ready", "plan": say("Demo data"), "updatedAt": iso.string(from: now),
        "windows": [[String: Any]](), "tokenUsage": tokens("api_usage", 12_600_000),
        "message": demoNote,
    ]
    let deepSeek: [String: Any] = [
        "id": "deepseek", "name": "DeepSeek", "shortName": "DS", "accent": "#4d6bfe",
        "state": "ready", "plan": say("Demo data"), "updatedAt": iso.string(from: now),
        "windows": [[String: Any]](), "billing": "prepaid",
        "balance": ["label": "Available balance", "value": 8.4, "unit": "USD"],
        "spend": [
            "amount": 4.9, "unit": "USD", "since": iso.string(from: now.addingTimeInterval(-7 * day)),
            "periodSeconds": 604800, "perDay": 0.7, "runwayDays": 12, "estimated": true,
        ],
        "message": demoNote,
    ]
    var providers = [
        claude(1, suffix: "", 36, fable: 12, resetDays: 2, today: 8_200_000),
        claude(2, suffix: "--demo", 71, fable: 44, resetDays: 4, today: 1_900_000),
        openCode, antigravity, codex, kimi, openAI, deepSeek,
    ]
    // A mix of imminent, coincident and distant deadlines in the reset demo.
    if ProcessInfo.processInfo.arguments.contains("--demo-reset-feed") {
        let month = window("monthly", "Monthly", day * 30, 26, 19)
        let hour = window("five_hour", "5-hour", 18_000, 29, 0.17)
        let sample = plan("kimi", "Kimi Code", "KM", "#1796ff", windows: [hour, month],
                          pools: [["id": "main", "rings": [
                            ring("kimi", "monthly", "This month", "Mo", "Monthly", day * 30, 26, 19),
                            fiveHour("kimi", 29, 0.17)
                          ]]], views: ["concentric", "inside"], defaultView: "concentric")
        if let index = providers.firstIndex(where: { $0["id"] as? String == "kimi" }) { providers[index] = sample }
        providers[0] = claude(1, suffix: "", 36, fable: 12, resetDays: 0.62, today: 8_200_000)
        providers[1] = claude(2, suffix: "--demo", 71, fable: 44, resetDays: 3.45, today: 1_900_000)
    }
    switch state {
    case "empty":
        providers = []
    case "first":
        // The first seconds after the first start: two tools still being read.
        providers = providers.map { provider in
            guard ["antigravity", "codex"].contains(provider["id"] as? String) else { return provider }
            var provider = provider
            for key in ["gauge", "balance", "tokenUsage", "tokenEstimates", "plan", "updatedAt"] { provider[key] = nil }
            provider["state"] = "waiting"
            provider["sourceKind"] = "first_reading"
            provider["windows"] = [Any]()
            provider["message"] = "Taking the first reading…"
            return provider
        }
    case "unopened", "old":
        providers.removeAll { $0["id"] as? String == "claude--demo" }
        providers = providers.map { provider in
            var provider = provider
            // Tokens are counted from the logs, whoever is signed in.
            func withoutLimits(_ message: String) {
                let counted = provider["tokenUsage"] != nil
                for key in ["gauge", "plan"] { provider[key] = nil }
                provider["windows"] = [Any]()
                provider["state"] = counted ? "ready" : "needs_configuration"
                provider["sourceKind"] = counted ? "session_logs" : "local_cache"
                provider["message"] = message
            }
            func lastRead(hoursAgo hours: Double, _ message: String) {
                provider["sourceKind"] = "local_cache"
                provider["passive"] = true
                provider["updatedAt"] = iso.string(from: now.addingTimeInterval(-hours * 3_600))
                provider["message"] = message
            }
            switch provider["id"] as? String {
            case "claude":
                provider["name"] = "Claude Code"
                provider["accountNumber"] = nil
                if state == "old" {
                    lastRead(hoursAgo: 76, "Open /usage in Claude Code to update.")
                } else {
                    withoutLimits("Open /usage once in Claude Code and the remaining quota appears here. BurnRings never asks Claude by itself.")
                }
            case "kimi" where state == "old":
                lastRead(hoursAgo: 5, "Open Kimi Code again to update.")
            case "kimi":
                withoutLimits("Open Kimi Code once and the remaining quota appears here.")
            case "antigravity" where state == "unopened":
                provider["tokenUsage"] = tokens("session_logs", 640_000)
                withoutLimits("Open agy once and sign in, and the remaining quota appears here.")
            default:
                break
            }
            return provider
        }
    case "trouble":
        providers = providers.map { provider in
            var provider = provider
            switch provider["id"] as? String {
            case "codex":
                provider["updatedAt"] = iso.string(from: now.addingTimeInterval(-3 * 3_600))
                provider["message"] = "No newer account reading. Showing the last local snapshot."
            case "kimi":
                provider["state"] = "auth_error"
                provider["message"] = "Kimi did not accept the saved sign-in. Open Kimi Code once to renew it."
            case "claude--demo":
                provider["state"] = "needs_configuration"
                provider["message"] = "Waiting for a local quota reading. Active queries are off."
            case "opencode-go":
                provider["windows"] = [window("monthly", "Monthly", 30 * day, 100, 5)]
                provider["gauge"] = ["pools": [["id": "main", "rings": [ring("opencode-go", "monthly", "This month", "Mo", "Monthly", 30 * day, 100, 5)]]],
                                     "views": ["concentric"], "defaultView": "concentric"]
            case "deepseek":
                provider["state"] = "error"
                provider["message"] = "Connection refused (ECONNREFUSED) · Stale data · retrying (1/3): Connection refused (ECONNREFUSED)"
            default:
                break
            }
            return provider
        }
    case "full":
        func layer(_ basis: String, _ period: String, _ total: Double, cached: Double?, sessions: Double? = nil) -> [String: Any] {
            var layer = tokens(basis, total)
            layer["periodId"] = period
            layer["cachedInputTokens"] = cached
            layer["sessionCount"] = sessions
            layer["reasoningOutputTokens"] = total * 0.01
            if period == "weekly_cycle" { layer["periodStartAt"] = reset(-4) }
            layer["models"] = [
                ["id": "a", "label": say("Demo coding model with a long name"), "estimatedTokens": total * 0.7],
                ["id": "b", "label": say("Demo small model"), "estimatedTokens": total * 0.3],
            ]
            return layer
        }
        var third = claude(3, suffix: "--work", 99, fable: 100, resetDays: 6, today: 420_000)
        let workAlias = say("Work laptop of the platform team")
        third["name"] = "Claude Code · " + workAlias
        third["accountAlias"] = workAlias
        providers.insert(third, at: 2)
        providers = providers.map { provider in
            var provider = provider
            switch provider["id"] as? String {
            case "claude":
                provider["tokenEstimates"] = [layer("session_logs", "today", 8_200_000, cached: 6_900_000, sessions: 14),
                                              layer("session_logs", "rolling_7d", 61_400_000, cached: 52_000_000, sessions: 96)]
                provider["tokenUsage"] = nil
            case "codex":
                // A count that could not be read whole says why it is approximate.
                var week = layer("session_logs", "weekly_cycle", 25_800_000, cached: 19_000_000, sessions: 41)
                week["estimated"] = true
                week["coverageNote"] = "Some logs or ancestor rollouts could not be fully read, so this is marked as approximate."
                provider["tokenEstimates"] = [layer("session_logs", "today", 3_100_000, cached: 2_000_000, sessions: 5), week,
                                              ["basis": "quota_percentage", "estimated": true, "totalTokens": 31_000_000, "capacityTokens": 34_000_000]]
                provider["tokenUsage"] = nil
            case "openai-api":
                provider["tokenEstimates"] = [layer("api_usage", "today", 12_600_000, cached: nil),
                                              layer("api_usage", "rolling_7d", 129_500_000, cached: nil)]
                provider["tokenUsage"] = nil
            default:
                break
            }
            return provider
        }
        // A key added two hours ago, and a balance in another currency.
        providers.append([
            "id": "openrouter", "name": "OpenRouter", "shortName": "OR", "accent": "#6467f2",
            "state": "ready", "plan": say("Demo data"), "updatedAt": iso.string(from: now),
            "windows": [[String: Any]](), "billing": "prepaid",
            "balance": ["label": "Prepaid credits", "value": 24.07, "unit": "USD"],
            "spend": ["amount": 0.004, "unit": "USD", "since": iso.string(from: now.addingTimeInterval(-7_200)), "periodSeconds": 7_200],
            "message": demoNote,
        ])
        providers.append([
            "id": "kimi-api", "name": "Kimi API", "shortName": "KA", "accent": "#1796ff",
            "state": "ready", "plan": say("Demo data"), "updatedAt": iso.string(from: now),
            "windows": [[String: Any]](), "billing": "prepaid",
            "balance": ["label": "Available balance (CNY)", "value": 312.5, "unit": "CNY", "approximate": true],
            "message": demoNote,
        ])
    case "devices":
        func synced(_ card: [String: Any], _ source: String, _ name: String, _ device: String, _ label: String, hours: Double) -> [String: Any] {
            var card = card
            card["id"] = source + "--cloud" + device
            card["name"] = name + " · " + label
            card["sourceName"] = name
            card["accountAlias"] = label
            card["accountNumber"] = nil
            card["plan"] = nil
            card["sourceKind"] = "remote_snapshot"
            card["attentionAfterSeconds"] = 7_200
            card["updatedAt"] = iso.string(from: now.addingTimeInterval(-hours * 3_600))
            return card
        }
        let (mini, rack) = ("b55ba9155369", "0c41d2e7f680")
        providers.insert(synced(providers[0], "claude", "Claude Code", mini, "macOS Device · b55b", hours: 1), at: 2)
        providers.append(synced(antigravity, "antigravity", "Antigravity", mini, "macOS Device · b55b", hours: 1))
        providers.append(synced(codex, "codex", "OpenAI Codex", rack, "Linux Device · 0c41", hours: 5))
        codex["sourceName"] = "OpenAI Codex"
        codex["accountNumber"] = 1
        providers.removeAll { $0["id"] as? String == "codex" }
        for number in 1...6 {
            codex["id"] = number == 1 ? "codex" : "codex--n\(number)"
            codex["name"] = "OpenAI Codex #\(number)"
            codex["accountNumber"] = number
            providers.insert(codex, at: 4 + number)
        }
    default:
        break
    }
    // A plan used on both Macs is one card. These are read on the other alone.
    if linked {
        for (source, name, shortName, used, resetDays, today) in [
            ("grok", "Grok Build", "GR", 44.0, 2.4, 5_600_000.0), ("zai", "Z.AI / GLM", "ZA", 63.0, 5.2, 2_800_000.0),
        ] {
            let id = source + "--cloud9142ab34cd56"
            var card = plan(id, name + " · Mac mini · 9142", shortName, "#5999C6",
                            windows: [window("weekly", "Weekly", 7 * day, used, resetDays)],
                            pools: [["id": "main", "rings": [week(id, used, resetDays)]]], views: ["concentric"], defaultView: "concentric")
            card["sourceName"] = name
            card["accountAlias"] = "Mac mini · 9142"
            card["sourceKind"] = "remote_snapshot"
            card["plan"] = nil
            card["message"] = nil
            card["tokenUsage"] = tokens("synced_logs", today)
            providers.append(card)
        }
    }
    return (try? JSONSerialization.data(withJSONObject: [
        "generatedAt": iso.string(from: now),
        "providers": providers,
    ])) ?? Data()
}
