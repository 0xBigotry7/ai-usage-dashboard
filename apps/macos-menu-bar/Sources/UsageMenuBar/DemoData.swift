import Foundation

// What `--demo` shows. Entirely synthetic: demo mode must never open the
// collector or local sessions. The screenshots in docs/images are made from
// it, so it has one card for each shape a card can take.
func menuBarDemoData() -> Data {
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
            "state": "ready", "plan": "Demo data", "updatedAt": iso.string(from: now),
            "windows": windows,
            "gauge": ["pools": pools, "views": views, "defaultView": defaultView],
            "message": demoNote,
        ]
    }
    func tokens(_ basis: String, _ total: Double) -> [String: Any] {
        [
            "basis": basis, "periodId": "today", "estimated": false,
            "totalTokens": total, "inputTokens": total * 0.96, "outputTokens": total * 0.04,
            "models": [["id": "demo-model", "label": "Demo coding model", "estimatedTokens": total]],
        ]
    }

    // One limit.
    var codex = plan("codex", "OpenAI Codex", "CX", "#7864ff",
        windows: [window("weekly", "Weekly demo allowance", 7 * day, 91, 5)],
        pools: [["id": "main", "rings": [week("codex", 91, 5)]]], views: ["concentric"], defaultView: "concentric")
    codex["tokenUsage"] = tokens("session_logs", 3_100_000)
    // A plan limit and a limit for one model inside it, on two accounts: the
    // cards share a stack.
    func claude(_ number: Int, suffix: String, _ used: Double, fable: Double, resetDays: Double, today: Double) -> [String: Any] {
        var card = plan("claude" + suffix, "Claude Code #\(number)", "CL", "#d97757",
            windows: [window("weekly", "Weekly demo allowance", 7 * day, used, resetDays)],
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
        windows: [window("weekly", "Weekly demo allowance", 7 * day, 18, 3)],
        pools: [["id": "main", "rings": [week("kimi", 18)]]], views: ["concentric"], defaultView: "concentric")
    // No limit to draw: a token count stands in for the rings.
    let openAI: [String: Any] = [
        "id": "openai-api", "name": "OpenAI API", "shortName": "OA", "accent": "#10a37f",
        "state": "ready", "plan": "Demo data", "updatedAt": iso.string(from: now),
        "windows": [[String: Any]](), "tokenUsage": tokens("api_usage", 12_600_000),
        "message": demoNote,
    ]
    let deepSeek: [String: Any] = [
        "id": "deepseek", "name": "DeepSeek", "shortName": "DS", "accent": "#4d6bfe",
        "state": "ready", "plan": "Demo data", "updatedAt": iso.string(from: now),
        "windows": [[String: Any]](), "billing": "prepaid",
        "balance": ["label": "Available balance", "value": 8.4, "unit": "USD"],
        "spend": [
            "amount": 4.9, "unit": "USD", "since": iso.string(from: now.addingTimeInterval(-7 * day)),
            "periodSeconds": 604800, "perDay": 0.7, "runwayDays": 12, "estimated": true,
        ],
        "message": demoNote,
    ]
    return (try? JSONSerialization.data(withJSONObject: [
        "generatedAt": iso.string(from: now),
        "providers": [
            claude(1, suffix: "", 36, fable: 12, resetDays: 2, today: 8_200_000),
            claude(2, suffix: "--demo", 71, fable: 44, resetDays: 4, today: 1_900_000),
            openCode, antigravity, codex, kimi, openAI, deepSeek,
        ],
    ])) ?? Data()
}
