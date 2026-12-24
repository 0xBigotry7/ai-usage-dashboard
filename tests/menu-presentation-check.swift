import Foundation

@main
struct MenuPresentationCheck {
    static func main() {
        assert(menuTokenCaption(basis: "quota_percentage", period: "today") == "Cycle estimate ≈")
        assert(menuTokenCaption(basis: "session_logs", period: "today") == "Today · ")
        assert(menuTokenCaption(basis: "api_usage", period: "weekly_cycle") == "Cycle · ")
        let json = try! JSONSerialization.jsonObject(with: menuBarDemoData()) as! [String: Any]
        let providers = json["providers"] as! [[String: Any]]
        assert(providers.count == 8)
        assert(Set(providers.compactMap { $0["id"] as? String }).count == 8)
        // Two accounts of one source, so the demo shows a stack.
        assert(providers.compactMap { $0["accountNumber"] as? Int } == [1, 2])
        // One card for each shape a gauge takes: a single limit, limits on one
        // allowance, and two allowances in one plan.
        let gauges = providers.compactMap { $0["gauge"] as? [String: Any] }
        let shapes = gauges.map { gauge in (gauge["pools"] as! [[String: Any]]).map { ($0["rings"] as! [[String: Any]]).count } }
        assert(shapes.contains([1]) && shapes.contains([2]) && shapes.contains([3]) && shapes.contains([2, 2]))
        assert(gauges.allSatisfy { ($0["views"] as! [String]).contains($0["defaultView"] as! String) })
        assert(providers.allSatisfy { $0["plan"] as? String == "Demo data" })
        let prepaid = providers.filter { $0["billing"] as? String == "prepaid" }
        assert(prepaid.compactMap { $0["id"] as? String } == ["deepseek"], "The demo shows one pay-as-you-go source")
        assert((prepaid[0]["spend"] as? [String: Any])?["runwayDays"] as? Double == 12)
        assert(menuPrepaidCaption(runwayDays: 12.4, spend: "$4.9", periodSeconds: 604_800) == "7-day spend $4.9 · ≈ 12 days left")
        assert(menuPrepaidCaption(runwayDays: 1.2, spend: "$4.9", periodSeconds: 604_800) == "7-day spend $4.9 · ≈ 1 day left")
        assert(menuPrepaidCaption(runwayDays: 0.3, spend: "$4.9", periodSeconds: 604_800) == "7-day spend $4.9 · ≈ under 1 day left")
        assert(menuPrepaidCaption(runwayDays: 9_000, spend: "$4.9", periodSeconds: 604_800) == "7-day spend $4.9 · ≈ 365+ days left")
        assert(menuPrepaidCaption(runwayDays: nil, spend: "$4.9", periodSeconds: 604_800) == "7-day spend $4.9")
        // A key added two hours ago has not spent "7 days" of anything.
        assert(menuPrepaidCaption(runwayDays: nil, spend: "$0.13", periodSeconds: 7_200, since: "Dec 24") == "Spent $0.13 since Dec 24")
        assert(menuPrepaidCaption(runwayDays: 3, spend: "$0.13", periodSeconds: 6 * 86_400, since: "Dec 19") == "Spent $0.13 since Dec 19 · ≈ 3 days left")
        assert(menuPrepaidCaption(runwayDays: nil, spend: "$0.13", periodSeconds: 6.6 * 86_400, since: "Dec 19") == "7-day spend $0.13")
        assert(menuPrepaidCaption(runwayDays: nil, spend: "$0.13") == "Spent $0.13")
        assert(menuPrepaidCaption(runwayDays: 12.4, spend: nil) == "≈ 12 days left")
        assert(menuPrepaidCaption(runwayDays: .nan, spend: nil) == "Tracking spend")
        assert(menuPrepaidCaption(runwayDays: nil, spend: nil) == "Tracking spend")
        print("Menu presentation checks passed (token basis, prepaid caption, synthetic fixture).")
    }
}
