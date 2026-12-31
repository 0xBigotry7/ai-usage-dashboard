import AppKit
import Foundation
import SwiftUI

// In-app Outbound Data Transparency Inspector talking strictly to the local
// collector's loopback `GET http://127.0.0.1:4317/api/outbound-inspector`.
// Lets skeptical developers inspect the exact sanitized dry-run JSON payload
// and recent outbound uploads without leaving the macOS app.

struct OutboundCloudSyncInfo: Equatable, Sendable {
    let connected: Bool
    let origin: String?
    let handle: String?
    var cloudAllowed = true

    var displayHandle: String? {
        guard let handle = handle?.trimmingCharacters(in: .whitespacesAndNewlines), !handle.isEmpty else { return nil }
        return handle.hasPrefix("@") ? handle : "@\(handle)"
    }
}

struct OutboundPrivacyAudit: Equatable, Sendable {
    let passed: Bool
    let prompts: Int
    let apiKeys: Int
    let filePaths: Int
    let hostnames: Int
    let rawSessionIds: Int
    let checkedBytes: Int

    var totalFlagged: Int {
        prompts + apiKeys + filePaths + hostnames + rawSessionIds
    }
}

struct OutboundDryRunPayload: Equatable, Sendable {
    let destination: String?
    let bytes: Int
    let dailyUsageCount: Int
    let quotaHourlyCount: Int
    let prettyBodyJSON: String
    var truncated = false
    var previewRowCount = 0
}

struct OutboundUploadRecord: Identifiable, Equatable, Sendable {
    let id: String
    let at: String?
    let destination: String?
    let kind: String?
    let bytes: Int
    let status: Int?
    let summary: String?
    let prettyPayloadJSON: String

    var date: Date? { UsageTimestamp.parse(at) }
}

struct OutboundInspectorSnapshot: Equatable, Sendable {
    let generatedAt: String?
    let cliCommand: String
    let cloudSync: OutboundCloudSyncInfo
    let audit: OutboundPrivacyAudit
    let dryRunPayload: OutboundDryRunPayload
    let recentUploads: [OutboundUploadRecord]

    static let defaultCliCommand = "npx burnrings inspect-outbound"

    var generatedDate: Date? { UsageTimestamp.parse(generatedAt) }

    static func decode(from data: Data) throws -> OutboundInspectorSnapshot {
        guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "Expected JSON object"))
        }

        let generatedAt = stringValue(root["generatedAt"] ?? root["generated_at"])
        let cliCommand = stringValue(root["cliCommand"] ?? root["cli_command"]) ?? defaultCliCommand

        let syncObj = root["cloudSync"] as? [String: Any] ?? root["cloud_sync"] as? [String: Any] ?? [:]
        let cloudSync = OutboundCloudSyncInfo(
            connected: boolValue(syncObj["connected"]) ?? false,
            origin: stringValue(syncObj["origin"]),
            handle: stringValue(syncObj["handle"]),
            cloudAllowed: boolValue(syncObj["cloudAllowed"] ?? syncObj["cloud_allowed"]) ?? true
        )

        let auditObj = root["audit"] as? [String: Any] ?? [:]
        let prompts = intValue(auditObj["prompts"]) ?? 0
        let apiKeys = intValue(auditObj["apiKeys"] ?? auditObj["api_keys"]) ?? 0
        let filePaths = intValue(auditObj["filePaths"] ?? auditObj["file_paths"]) ?? 0
        let hostnames = intValue(auditObj["hostnames"]) ?? 0
        let rawSessionIds = intValue(auditObj["rawSessionIds"] ?? auditObj["raw_session_ids"]) ?? 0
        let checkedBytes = intValue(auditObj["checkedBytes"] ?? auditObj["checked_bytes"]) ?? 0
        let passed = boolValue(auditObj["passed"]) ?? (prompts + apiKeys + filePaths + hostnames + rawSessionIds == 0)
        let audit = OutboundPrivacyAudit(
            passed: passed,
            prompts: prompts,
            apiKeys: apiKeys,
            filePaths: filePaths,
            hostnames: hostnames,
            rawSessionIds: rawSessionIds,
            checkedBytes: checkedBytes
        )

        let dryObj = root["dryRunPayload"] as? [String: Any] ?? root["dry_run_payload"] as? [String: Any] ?? [:]
        let bodyObject = dryObj["body"] ?? [String: Any]()
        let prettyBody = prettyJSON(bodyObject)
        let body = bodyObject as? [String: Any]
        let previewRowCount = ["dailyUsage", "quotaHourly"].reduce(0) {
            $0 + ((body?[$1] as? [Any])?.count ?? 0)
        }
        let dryRunPayload = OutboundDryRunPayload(
            destination: stringValue(dryObj["destination"]),
            bytes: intValue(dryObj["bytes"]) ?? prettyBody.utf8.count,
            dailyUsageCount: intValue(dryObj["dailyUsageCount"] ?? dryObj["daily_usage_count"]) ?? 0,
            quotaHourlyCount: intValue(dryObj["quotaHourlyCount"] ?? dryObj["quota_hourly_count"]) ?? 0,
            prettyBodyJSON: prettyBody,
            truncated: boolValue(dryObj["truncated"]) ?? false,
            previewRowCount: previewRowCount
        )

        let rawUploads = root["recentUploads"] as? [[String: Any]] ?? root["recent_uploads"] as? [[String: Any]] ?? []
        let recentUploads: [OutboundUploadRecord] = rawUploads.enumerated().map { index, item in
            let at = stringValue(item["at"])
            let destination = stringValue(item["destination"])
            let kind = stringValue(item["kind"])
            let payloadObject = item["payload"] ?? [String: Any]()
            let prettyPayload = prettyJSON(payloadObject)
            let bytes = intValue(item["bytes"]) ?? prettyPayload.utf8.count
            return OutboundUploadRecord(
                id: "\(at ?? "upload")-\(kind ?? "sync")-\(index)",
                at: at,
                destination: destination,
                kind: kind,
                bytes: bytes,
                status: intValue(item["status"]),
                summary: stringValue(item["summary"]),
                prettyPayloadJSON: prettyPayload
            )
        }

        return OutboundInspectorSnapshot(
            generatedAt: generatedAt,
            cliCommand: cliCommand,
            cloudSync: cloudSync,
            audit: audit,
            dryRunPayload: dryRunPayload,
            recentUploads: recentUploads
        )
    }

    static var demo: OutboundInspectorSnapshot {
        let body: [String: Any] = [
            "deviceLabel": "MacBook Pro",
            "dailyUsage": [
                [
                    "utcDate": "2026-12-27",
                    "source": "claude",
                    "model": "claude-opus-4-6",
                    "sessionHash": "9e4a7c2b18f04d6e8c31a5f9b27d04a1",
                    "totalTokens": 8_200_000,
                    "inputTokens": 972_000,
                    "cachedTokens": 6_900_000,
                    "outputTokens": 328_000,
                ],
                [
                    "utcDate": "2026-12-27",
                    "source": "codex",
                    "model": "gpt-5.4",
                    "sessionHash": "3c81d4f20a6b9e7152c8d04a9f13e6b2",
                    "totalTokens": 4_120_000,
                    "inputTokens": 540_000,
                    "cachedTokens": 3_310_000,
                    "outputTokens": 270_000,
                ],
            ],
            "quotaHourly": [
                [
                    "hourBucket": 499_536,
                    "providerId": "claude",
                    "windowId": "weekly",
                    "usedPercent": 64,
                ],
                [
                    "hourBucket": 499_536,
                    "providerId": "codex",
                    "windowId": "5h",
                    "usedPercent": 28,
                ],
            ],
        ]
        let pretty = prettyJSON(body)
        let bytes = pretty.utf8.count
        return OutboundInspectorSnapshot(
            generatedAt: "2026-12-27T08:30:00Z",
            cliCommand: defaultCliCommand,
            cloudSync: OutboundCloudSyncInfo(
                connected: false,
                origin: "https://league-api.sailinglabs.ai",
                handle: nil
            ),
            audit: OutboundPrivacyAudit(
                passed: true,
                prompts: 0,
                apiKeys: 0,
                filePaths: 0,
                hostnames: 0,
                rawSessionIds: 0,
                checkedBytes: bytes
            ),
            dryRunPayload: OutboundDryRunPayload(
                destination: "https://league-api.sailinglabs.ai/v1/sync/push",
                bytes: bytes,
                dailyUsageCount: 2,
                quotaHourlyCount: 2,
                prettyBodyJSON: pretty
            ),
            recentUploads: []
        )
    }

    private static func stringValue(_ raw: Any?) -> String? {
        guard let str = raw as? String else { return nil }
        let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private static func boolValue(_ raw: Any?) -> Bool? {
        if let bool = raw as? Bool { return bool }
        if let num = raw as? NSNumber { return num.boolValue }
        return nil
    }

    private static func intValue(_ raw: Any?) -> Int? {
        if let int = raw as? Int { return int }
        if let num = raw as? NSNumber { return num.intValue }
        return nil
    }

    private static func prettyJSON(_ object: Any) -> String {
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]),
              let text = String(data: data, encoding: .utf8)
        else {
            return "{}"
        }
        return text
    }
}

@MainActor
final class OutboundInspectorClient: ObservableObject {
    typealias Fetch = @Sendable (URLRequest) async throws -> (Data, URLResponse)

    private let baseURL: URL
    private let fetch: Fetch
    private let isDemo: Bool
    // The name signing in would give this Mac. A linked one has its own.
    private let deviceName: String

    @Published private(set) var snapshot: OutboundInspectorSnapshot?
    @Published private(set) var isLoading = false
    @Published private(set) var serviceUnavailable = false
    @Published private(set) var errorMessage: String?

    init(
        baseURL: URL = URL(string: "http://127.0.0.1:4317")!,
        isDemo: Bool = ProcessInfo.processInfo.arguments.contains("--demo"),
        deviceName: String = "",
        fetch: @escaping Fetch = { try await URLSession.shared.data(for: $0) }
    ) {
        self.baseURL = baseURL
        self.isDemo = isDemo
        let name = deviceName.trimmingCharacters(in: .whitespacesAndNewlines)
        self.deviceName = name.isEmpty ? CloudSyncClient.defaultDeviceName : name
        self.fetch = fetch
    }

    func load() async {
        if isDemo {
            snapshot = .demo
            serviceUnavailable = false
            errorMessage = nil
            return
        }
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do {
            let url = baseURL.appendingPathComponent("api/outbound-inspector")
                .appending(queryItems: [URLQueryItem(name: "deviceLabel", value: deviceName)])
            var request = URLRequest(url: url)
            request.httpMethod = "GET"
            request.cachePolicy = .reloadIgnoringLocalCacheData
            request.timeoutInterval = 12
            request.setValue("sync", forHTTPHeaderField: "X-Usage-Hub-Local")
            let (data, response) = try await fetch(request)
            guard let http = response as? HTTPURLResponse else {
                throw URLError(.badServerResponse)
            }
            if http.statusCode == 404 || http.statusCode == 501 {
                serviceUnavailable = true
                snapshot = nil
                errorMessage = nil
                return
            }
            guard (200..<300).contains(http.statusCode) else {
                serviceUnavailable = false
                errorMessage = CloudSyncClient.decodeErrorMessage(from: data) ?? tr("Could not reach the local collector.")
                return
            }
            snapshot = try OutboundInspectorSnapshot.decode(from: data)
            serviceUnavailable = false
            errorMessage = nil
        } catch {
            serviceUnavailable = true
            snapshot = nil
            errorMessage = nil
        }
    }
}

struct OutboundInspectorView: View {
    private enum InspectorTab: String, CaseIterable, Identifiable {
        case dryRun, recentUploads
        var id: String { rawValue }
    }

    @StateObject private var client: OutboundInspectorClient
    @AppStorage(GlassTint.preferenceKey) private var glassTint = GlassTint.standard
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dismiss) private var dismiss

    private let onClose: (() -> Void)?

    @State private var selectedTab: InspectorTab = .dryRun
    @State private var selectedUploadID: String?
    @State private var copiedJSON = false
    @State private var copiedCLI = false

    init(
        isDemo: Bool = ProcessInfo.processInfo.arguments.contains("--demo"),
        deviceName: String = "",
        client: OutboundInspectorClient? = nil,
        onClose: (() -> Void)? = nil
    ) {
        _client = StateObject(wrappedValue: client ?? OutboundInspectorClient(isDemo: isDemo, deviceName: deviceName))
        self.onClose = onClose
    }

    var body: some View {
        let dark = colorScheme == .dark
        VStack(alignment: .leading, spacing: 14) {
            header(dark: dark)

            if client.isLoading && client.snapshot == nil {
                loadingState(dark: dark)
            } else if client.serviceUnavailable {
                unavailableState(dark: dark)
            } else if let error = client.errorMessage {
                errorState(error, dark: dark)
            } else if let snapshot = client.snapshot {
                auditStrip(snapshot.audit, dark: dark)
                tabBar(snapshot: snapshot)

                switch selectedTab {
                case .dryRun:
                    dryRunPanel(snapshot.dryRunPayload, dark: dark)
                case .recentUploads:
                    recentUploadsPanel(snapshot.recentUploads, dark: dark)
                }
            } else {
                loadingState(dark: dark)
            }

            cliVerificationStrip(command: client.snapshot?.cliCommand ?? OutboundInspectorSnapshot.defaultCliCommand, dark: dark)
        }
        .padding(18)
        .frame(minWidth: 640, idealWidth: 720, maxWidth: .infinity, minHeight: 520, idealHeight: 580, maxHeight: .infinity, alignment: .topLeading)
        .task {
            await client.load()
            if selectedUploadID == nil {
                selectedUploadID = client.snapshot?.recentUploads.first?.id
            }
        }
    }

    private func header(dark: Bool) -> some View {
        HStack(alignment: .center, spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(PageTint.history.opacity(dark ? 0.18 : 0.12))
                Image(systemName: "doc.text.magnifyingglass")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(PageTint.history)
            }
            .frame(width: 34, height: 34)

            VStack(alignment: .leading, spacing: 2) {
                Text(tr("Outbound Data Inspector"))
                    .font(.system(size: 15, weight: .semibold))
                HStack(spacing: 6) {
                    if let sync = client.snapshot?.cloudSync {
                        if !sync.connected {
                            Text(tr("Not connected, so nothing is sent. This is what signing in would send."))
                                .font(.system(size: 11))
                                .foregroundStyle(.secondary)
                        } else if !sync.cloudAllowed {
                            Label(tr("Cloud Sync") + " · " + tr("Paused"), systemImage: "pause.circle")
                                .font(.system(size: 11))
                                .foregroundStyle(.secondary)
                        } else {
                            Circle()
                                .fill(Color.green)
                                .frame(width: 6, height: 6)
                                .accessibilityHidden(true)
                            Text(tr("Cloud Sync connected as %@", sync.displayHandle ?? "@—"))
                                .font(.system(size: 11))
                                .foregroundStyle(.secondary)
                        }
                    } else {
                        Text(tr("Inspect the exact sanitized JSON payload before anything leaves this Mac."))
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                    }
                }
            }

            Spacer(minLength: 12)

            Button {
                Task { await client.load() }
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 12, weight: .medium))
                    .frame(width: 26, height: 26)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(client.isLoading)
            .help(tr("Refresh"))
            .accessibilityLabel(tr("Refresh"))

            Button(tr("Done")) {
                if let onClose { onClose() } else { dismiss() }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .keyboardShortcut(.cancelAction)
        }
    }

    private func auditStrip(_ audit: OutboundPrivacyAudit, dark: Bool) -> some View {
        let accent: Color = audit.passed ? PageTint.payAsYouGo : .orange
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: audit.passed ? "checkmark.seal.fill" : "exclamationmark.triangle.fill")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(accent)
                Text(audit.passed ? tr("Privacy audit passed") : tr("Privacy audit flagged items"))
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(.primary)
                Spacer(minLength: 8)
                Text(tr("%@ checked", formatByteCount(audit.checkedBytes)))
                    .font(.system(size: 11, weight: .medium))
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
            }

            HStack(spacing: 6) {
                auditPill(tr("%d Prompts", audit.prompts), flagged: audit.prompts > 0, dark: dark)
                auditPill(tr("%d API Keys", audit.apiKeys), flagged: audit.apiKeys > 0, dark: dark)
                auditPill(tr("%d File Paths", audit.filePaths), flagged: audit.filePaths > 0, dark: dark)
                auditPill(tr("%d Hostnames", audit.hostnames), flagged: audit.hostnames > 0, dark: dark)
                auditPill(tr("%d Session IDs", audit.rawSessionIds), flagged: audit.rawSessionIds > 0, dark: dark)
                Spacer(minLength: 0)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(accent.opacity(dark ? 0.13 : 0.09)))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(accent.opacity(dark ? 0.34 : 0.24), lineWidth: 1))
    }

    private func auditPill(_ label: String, flagged: Bool, dark: Bool) -> some View {
        let tint: Color = flagged ? .orange : PageTint.payAsYouGo
        return HStack(spacing: 4) {
            Image(systemName: flagged ? "exclamationmark.circle.fill" : "checkmark")
                .font(.system(size: 9, weight: .bold))
                .foregroundStyle(tint)
            Text(label)
                .font(.system(size: 10.5, weight: .medium))
                .monospacedDigit()
                .foregroundStyle(flagged ? Color.orange : Color.primary.opacity(0.85))
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3.5)
        .background(Capsule().fill(Color.primary.opacity(dark ? 0.08 : 0.055)))
    }

    private func tabBar(snapshot: OutboundInspectorSnapshot) -> some View {
        HStack(spacing: 10) {
            ChoiceStrip(
                options: InspectorTab.allCases,
                selected: selectedTab,
                title: { tab in
                    switch tab {
                    case .dryRun:
                        return tr("Dry-run preview")
                    case .recentUploads:
                        return snapshot.recentUploads.isEmpty
                            ? tr("Recent uploads")
                            : tr("Recent uploads (%d)", snapshot.recentUploads.count)
                    }
                },
                help: { tab in
                    tab == .dryRun ? tr("Dry-run preview") : tr("Recent uploads")
                },
                choose: { selectedTab = $0 }
            )
            .font(.system(size: 11.5))

            Spacer()

            if let date = snapshot.generatedDate {
                Text(tr("Captured %@", shortDateTime(date)))
                    .font(.system(size: 10.5))
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func dryRunPanel(_ payload: OutboundDryRunPayload, dark: Bool) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    if let destination = payload.destination {
                        Text(destination)
                            .font(.system(size: 11, weight: .medium, design: .monospaced))
                            .foregroundStyle(.primary)
                            .textSelection(.enabled)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    HStack(spacing: 8) {
                        Text(formatByteCount(payload.bytes))
                        Text("·")
                        Text(tr("%d daily rows", payload.dailyUsageCount))
                        Text("·")
                        Text(tr("%d hourly quota rows", payload.quotaHourlyCount))
                    }
                    .font(.system(size: 10.5))
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
                }

                Spacer(minLength: 8)

                copyButton(
                    copied: copiedJSON,
                    label: tr("Copy JSON"),
                    action: { copyToPasteboard(payload.prettyBodyJSON, flag: $copiedJSON) }
                )
            }

            if payload.truncated {
                Label(
                    tr("Preview shows %d of %d rows. Copy JSON copies only these rows.",
                       payload.previewRowCount, payload.dailyUsageCount + payload.quotaHourlyCount),
                    systemImage: "info.circle"
                )
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
                .monospacedDigit()
                .fixedSize(horizontal: false, vertical: true)
            }

            jsonViewer(payload.prettyBodyJSON, dark: dark)
        }
        .padding(12)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(GlassCardBackground(cornerRadius: 14, tint: glassTint))
        .overlay(GlassSheen(cornerRadius: 14))
    }

    private func recentUploadsPanel(_ uploads: [OutboundUploadRecord], dark: Bool) -> some View {
        Group {
            if uploads.isEmpty {
                VStack(spacing: 10) {
                    Image(systemName: "checkmark.shield")
                        .font(.system(size: 28, weight: .light))
                        .foregroundStyle(PageTint.payAsYouGo)
                    Text(tr("No data has been uploaded from this Mac"))
                        .font(.system(size: 13.5, weight: .semibold))
                    Text(tr("Until you enable and connect Cloud Sync, zero personal usage leaves this Mac."))
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: 420)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(24)
            } else {
                let current = uploads.first(where: { $0.id == selectedUploadID }) ?? uploads[0]
                VStack(alignment: .leading, spacing: 10) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(uploads) { record in
                                let selected = record.id == current.id
                                Button {
                                    selectedUploadID = record.id
                                } label: {
                                    HStack(spacing: 6) {
                                        if let status = record.status {
                                            Text("\(status)")
                                                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                                .foregroundStyle((200..<300).contains(status) ? PageTint.payAsYouGo : .orange)
                                        }
                                        Text(record.kind ?? tr("Sync"))
                                            .font(.system(size: 11, weight: selected ? .semibold : .regular))
                                        Text(formatByteCount(record.bytes))
                                            .font(.system(size: 10))
                                            .monospacedDigit()
                                            .foregroundStyle(.secondary)
                                    }
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 5)
                                    .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(selected ? 0.14 : 0.05)))
                                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(selected ? Color.accentColor.opacity(0.45) : Color.clear, lineWidth: 1))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }

                    HStack(spacing: 8) {
                        VStack(alignment: .leading, spacing: 2) {
                            if let destination = current.destination {
                                Text(destination)
                                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                                    .textSelection(.enabled)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                            HStack(spacing: 6) {
                                if let date = current.date {
                                    Text(localDateTime(date))
                                }
                                if let summary = current.summary {
                                    if current.date != nil { Text("·") }
                                    Text(summary)
                                }
                            }
                            .font(.system(size: 10.5))
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 8)
                        copyButton(
                            copied: copiedJSON,
                            label: tr("Copy JSON"),
                            action: { copyToPasteboard(current.prettyPayloadJSON, flag: $copiedJSON) }
                        )
                    }

                    jsonViewer(current.prettyPayloadJSON, dark: dark)
                }
                .padding(12)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(GlassCardBackground(cornerRadius: 14, tint: glassTint))
        .overlay(GlassSheen(cornerRadius: 14))
    }

    private func jsonViewer(_ text: String, dark: Bool) -> some View {
        GeometryReader { geo in
            ScrollView([.vertical, .horizontal]) {
                Text(text)
                    .font(.system(size: 11.5, weight: .regular, design: .monospaced))
                    .foregroundStyle(.primary.opacity(0.92))
                    .textSelection(.enabled)
                    .padding(12)
                    .frame(minWidth: geo.size.width, minHeight: geo.size.height, alignment: .topLeading)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(dark ? Color.black.opacity(0.32) : Color.black.opacity(0.045))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(Color.primary.opacity(dark ? 0.1 : 0.08), lineWidth: 1)
        )
    }

    private func loadingState(dark: Bool) -> some View {
        VStack(spacing: 10) {
            ProgressView().controlSize(.regular)
            Text(tr("Inspecting outbound payload…"))
                .font(.system(size: 12))
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(GlassCardBackground(cornerRadius: 14, tint: glassTint))
        .overlay(GlassSheen(cornerRadius: 14))
    }

    private func unavailableState(dark: Bool) -> some View {
        VStack(spacing: 10) {
            Image(systemName: "network.slash")
                .font(.system(size: 26, weight: .light))
                .foregroundStyle(.secondary)
            Text(tr("Outbound inspector is not available on this collector yet"))
                .font(.system(size: 13.5, weight: .semibold))
                .multilineTextAlignment(.center)
            Text(tr("Start or update the local collector on 127.0.0.1:4317, or run the CLI verification command below in your terminal."))
                .font(.system(size: 11.5))
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 440)
            Button(tr("Retry")) {
                Task { await client.load() }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .padding(.top, 2)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
        .background(GlassCardBackground(cornerRadius: 14, tint: glassTint))
        .overlay(GlassSheen(cornerRadius: 14))
    }

    private func errorState(_ message: String, dark: Bool) -> some View {
        VStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 24))
                .foregroundStyle(.orange)
            Text(message)
                .font(.system(size: 12))
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Button(tr("Retry")) {
                Task { await client.load() }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
        .background(GlassCardBackground(cornerRadius: 14, tint: glassTint))
        .overlay(GlassSheen(cornerRadius: 14))
    }

    private func cliVerificationStrip(command: String, dark: Bool) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "terminal")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(.secondary)
            Text(tr("Verify from your terminal"))
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(.secondary)
                .lineLimit(1)
            Text(command)
                .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                .foregroundStyle(.primary)
                .textSelection(.enabled)
                .lineLimit(1)
                .truncationMode(.middle)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color.primary.opacity(dark ? 0.09 : 0.06)))
            Spacer(minLength: 8)
            copyButton(
                copied: copiedCLI,
                label: tr("Copy command"),
                action: { copyToPasteboard(command, flag: $copiedCLI) }
            )
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.primary.opacity(dark ? 0.05 : 0.035)))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color.primary.opacity(dark ? 0.09 : 0.07), lineWidth: 1))
    }

    private func copyButton(copied: Bool, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(copied ? tr("Copied") : label, systemImage: copied ? "checkmark" : "doc.on.doc")
                .font(.system(size: 11, weight: .medium))
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
    }

    private func copyToPasteboard(_ text: String, flag: Binding<Bool>) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        flag.wrappedValue = true
        Task {
            try? await Task.sleep(for: .seconds(2))
            flag.wrappedValue = false
        }
    }

    private func formatByteCount(_ bytes: Int) -> String {
        let clamped = max(0, bytes)
        if clamped < 1024 {
            return "\(clamped) B"
        }
        let kb = Double(clamped) / 1024.0
        if kb < 1024 {
            return String(format: "%.1f KB", kb)
        }
        return String(format: "%.2f MB", kb / 1024.0)
    }
}
