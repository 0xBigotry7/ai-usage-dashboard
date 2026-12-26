import Foundation

/// The collector sends instants with a zone, or a separate local date for
/// hand-kept readings. Foundation alone can accept a prefix or roll February 30
/// into March. Validate the fields before asking it to convert the time zone.
enum UsageTimestamp {
    private static let digit = UInt8(ascii: "0")...UInt8(ascii: "9")

    private static func pair(_ bytes: [UInt8], at i: Int) -> Int? {
        guard digit.contains(bytes[i]), digit.contains(bytes[i + 1]) else { return nil }
        return Int(bytes[i] - digit.lowerBound) * 10 + Int(bytes[i + 1] - digit.lowerBound)
    }

    private static func dateFields(_ bytes: [UInt8]) -> (year: Int, month: Int, day: Int)? {
        guard bytes[4] == UInt8(ascii: "-"), bytes[7] == UInt8(ascii: "-"),
              let century = pair(bytes, at: 0), let within = pair(bytes, at: 2),
              let month = pair(bytes, at: 5), (1...12).contains(month),
              let day = pair(bytes, at: 8), day > 0 else { return nil }
        let year = century * 100 + within
        let leap = year.isMultiple(of: 4) && (!year.isMultiple(of: 100) || year.isMultiple(of: 400))
        let end = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
        guard year > 0, day <= end else { return nil }
        return (year, month, day)
    }

    static func localDate(_ value: String?, timeZone: TimeZone = .current) -> Date? {
        guard let value, value.utf8.count == 10, let date = dateFields(Array(value.utf8)) else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let fields = DateComponents(year: date.year, month: date.month, day: date.day)
        guard let start = calendar.date(from: fields), calendar.date(start, matchesComponents: fields) else { return nil }
        return start
    }

    static func parse(_ value: String?) -> Date? {
        guard let value, (20...35).contains(value.utf8.count) else { return nil }
        let bytes = Array(value.utf8)
        guard dateFields(bytes) != nil,
              bytes[10] == UInt8(ascii: "T") || bytes[10] == UInt8(ascii: "t"),
              bytes[13] == UInt8(ascii: ":"), bytes[16] == UInt8(ascii: ":"),
              let hour = pair(bytes, at: 11), hour < 24,
              let minute = pair(bytes, at: 14), minute < 60,
              let second = pair(bytes, at: 17), second < 60 else { return nil }

        var zone = 19
        if bytes[zone] == UInt8(ascii: ".") {
            zone += 1
            while zone < bytes.count, digit.contains(bytes[zone]) { zone += 1 }
            guard (1...9).contains(zone - 20), zone < bytes.count else { return nil }
        }
        switch bytes[zone] {
        case UInt8(ascii: "Z"), UInt8(ascii: "z"):
            guard zone + 1 == bytes.count else { return nil }
        case UInt8(ascii: "+"), UInt8(ascii: "-"): // ±hh, ±hhmm, ±hh:mm
            let length = bytes.count - zone
            guard length == 3 || length == 5 || (length == 6 && bytes[zone + 3] == UInt8(ascii: ":")),
                  let hours = pair(bytes, at: zone + 1), hours < 24 else { return nil }
            if length != 3 {
                guard let minutes = pair(bytes, at: bytes.count - 2), minutes < 60 else { return nil }
            }
        default: return nil
        }
        let lowercase = bytes[10] == UInt8(ascii: "t") || bytes[zone] == UInt8(ascii: "z")
        let text = lowercase ? value.uppercased() : value
        return try? Date(text, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: zone > 19))
    }
}
