import Foundation
import Darwin

struct TextFormatting: Codable, Sendable, Equatable {
    var showTimestamps = true
    var showProgressUpdates = true
    var paragraphSpacing = "original"
    static let original = TextFormatting()

    var sampleText: String {
        let prefix = showTimestamps ? "10:30 · " : ""
        let gap = paragraphSpacing == "compact" ? "\n" : paragraphSpacing == "comfortable" ? "\n\n\n" : "\n\n"
        return prefix + "Your conversation is ready." + gap + "You can continue from your glasses."
    }
}

struct PairingDetails: Decodable, Sendable {
    let url: String
    let serverURL: String
}

struct PendingUpdate: Decodable, Sendable {
    let state: String
    let targetVersion: String?
}

enum ServiceCheckState: String, Decodable, Sendable {
    case healthy, error, unknown, info

    init(from decoder: Decoder) throws {
        self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }

    var label: String {
        switch self {
        case .healthy: "Working"
        case .error: "Needs attention"
        case .unknown: "Not checked"
        case .info: "Information"
        }
    }

    var icon: String {
        switch self {
        case .healthy: "checkmark.circle.fill"
        case .error: "exclamationmark.circle.fill"
        case .unknown: "questionmark.circle"
        case .info: "info.circle"
        }
    }
}

struct ServiceCheck: Decodable, Sendable, Identifiable {
    let id: String
    let label: String
    let state: ServiceCheckState
    let detail: String
    let checkedAt: String?

    var checkedDate: Date? {
        guard let checkedAt else { return nil }
        let formatter = ISO8601DateFormatter()
        if let date = formatter.date(from: checkedAt) { return date }
        formatter.formatOptions.insert(.withFractionalSeconds)
        return formatter.date(from: checkedAt)
    }
}

struct BridgeSnapshot: Decodable, Sendable {
    let installed: Bool
    let running: Bool
    let launchAtLogin: Bool
    let bridgeVersion: String?
    let previousVersion: String?
    let state: String
    let message: String
    let action: String
    let desktopCompatible: Bool
    let desktopAvailable: Bool
    let desktopVersion: String?
    let desktopBuild: String?
    let reviewedDesktop: Bool?
    let services: [ServiceCheck]?
    let networkAvailable: Bool
    let networkMode: String?
    let networkVerified: Bool?
    let safeToChange: Bool
    let canStart: Bool?
    let canChangePreferences: Bool?
    let canChangeFormatting: Bool?
    let formattingSupported: Bool?
    let textFormatting: TextFormatting?
    let pendingUpdate: PendingUpdate?
    let canRollback: Bool
    let supportPath: String
    let checkedAt: String
    let ok: Bool?
    let error: String?

    var isReady: Bool {
        installed && running && desktopAvailable && networkAvailable
            && state == "ready" && !hasServiceErrors
    }

    var hasServiceErrors: Bool { services?.contains(where: { $0.state == .error }) == true }

    var desktopBuildNote: String? {
        if state == "desktop_update_required" { return "The installed bridge still uses a version lock" }
        if reviewedDesktop == false {
            return desktopVersion == nil ? "Build information unavailable" : "Check Desktop protocol in Service checks"
        }
        return nil
    }

    var desktopVersionLabel: String {
        let version = desktopVersion.flatMap { $0.isEmpty ? nil : $0 }
        let build = desktopBuild.flatMap { $0.isEmpty ? nil : $0 }
        switch (version, build) {
        case let (version?, build?): return "\(version) · build \(build)"
        case let (version?, nil): return version
        case let (nil, build?): return "Build \(build)"
        case (nil, nil): return "Version not reported"
        }
    }

    var title: String {
        if !installed { return "Let’s set up your bridge" }
        switch state {
        case "busy": return "Bridge is in use"
        case "delivery_pending": return "Finishing an interaction"
        case "starting": return "Bridge is starting"
        case "reconnecting", "reconnect_pending": return "Reconnecting to your Mac"
        case "restart_pending": return "Waiting to restart"
        case "invalid_installation": return "Installation needs attention"
        case "unreachable": return "Bridge is not responding"
        case "unmanaged_service", "unexpected_service", "port_in_use": return "Service needs attention"
        case "update_required": return "Installation needs attention"
        case "desktop_update_required": return "Connection needs attention"
        case "native_queue_mode": return "Queued dictation enabled"
        case "waiting_for_desktop": return "Live Mac App connection unavailable"
        default: break
        }
        if !running { return "Bridge is stopped" }
        if state == "ready" && hasServiceErrors { return "Some services need attention" }
        if isReady { return "Bridge is ready" }
        if !desktopAvailable { return "Waiting for the Mac App" }
        if !networkAvailable { return "Waiting for the network" }
        return "Bridge needs attention"
    }

    var serviceLabel: String { running ? "Running" : "Stopped" }

    static var preview: BridgeSnapshot {
        try! JSONDecoder().decode(BridgeSnapshot.self, from: Data("""
        {"installed":true,"running":true,"launchAtLogin":true,"bridgeVersion":"0.4.0","previousVersion":"0.3.2","state":"ready","message":"Your Mac App connection is available. Open Even Terminal on your phone or glasses to continue.","action":"No action needed.","desktopCompatible":true,"desktopAvailable":true,"desktopVersion":"26.999.10000","desktopBuild":"12000","reviewedDesktop":false,"networkAvailable":true,"networkMode":"tailscale","networkVerified":true,"safeToChange":true,"canChangePreferences":true,"canRollback":true,"supportPath":"","checkedAt":"2026-09-24T12:00:00Z","services":[
          {"id":"runtime","label":"Bridge installation","state":"healthy","detail":"Installed files and runtime passed integrity checks.","checkedAt":"2026-09-24T12:00:00Z"},
          {"id":"network","label":"Network connection","state":"healthy","detail":"The configured Mac connection is available.","checkedAt":"2026-09-24T12:00:00Z"},
          {"id":"desktop","label":"Codex Mac App connection","state":"healthy","detail":"The local connection is available.","checkedAt":"2026-09-24T12:00:00Z"},
          {"id":"history","label":"Conversations and history","state":"healthy","detail":"The local protocol supports reading shared conversations.","checkedAt":"2026-09-24T12:00:00Z"},
          {"id":"prompts","label":"Prompts, Steer and Queue","state":"unknown","detail":"Sending a prompt is not part of this read-only check.","checkedAt":null},
          {"id":"questions","label":"Questions and approvals","state":"unknown","detail":"Waiting for a supported interaction to verify delivery.","checkedAt":null},
          {"id":"glasses","label":"Phone and glasses","state":"unknown","detail":"Confirm a response on your connected phone and glasses.","checkedAt":null}
        ]}
        """.utf8))
    }
}

/// Retain only a recent, explicitly checked runtime result across status polls.
/// A current failure always takes precedence over this short-lived result.
struct DiagnosticServiceCache {
    private var runtime: ServiceCheck?
    private var bridgeVersion: String?
    private let lifetime: TimeInterval = 5 * 60

    mutating func clear() {
        runtime = nil
        bridgeVersion = nil
    }

    mutating func record(_ snapshot: BridgeSnapshot, now: Date = Date()) {
        clear()
        guard let version = snapshot.bridgeVersion,
              let row = snapshot.services?.first(where: { $0.id == "runtime" }),
              row.state == .healthy, let date = row.checkedDate,
              (0...lifetime).contains(now.timeIntervalSince(date)) else { return }
        runtime = row
        bridgeVersion = version
    }

    func services(for snapshot: BridgeSnapshot, now: Date = Date()) -> [ServiceCheck]? {
        guard let runtime, let date = runtime.checkedDate,
              bridgeVersion == snapshot.bridgeVersion,
              (0...lifetime).contains(now.timeIntervalSince(date)) else { return snapshot.services }
        return snapshot.services?.map { row in
            row.id == "runtime" && row.state == .unknown ? runtime : row
        }
    }
}

struct CommandResult: Sendable {
    let stdout: Data
    let stderr: String
    let exitCode: Int32

    func snapshot() throws -> BridgeSnapshot {
        // An error response may only contain {ok:false,error:...}, so inspect it
        // before decoding a complete snapshot.
        if let object = try? JSONSerialization.jsonObject(with: stdout) as? [String: Any],
           let message = object["error"] as? String,
           exitCode != 0 || object["ok"] as? Bool == false {
            throw ControlFailure.message(message)
        }
        guard exitCode == 0 else {
            // Raw process output can contain private paths. Keep it out of alerts.
            throw ControlFailure.message("The bridge could not complete this request (code \(exitCode)). Check the installation, then try again.")
        }
        do { return try JSONDecoder().decode(BridgeSnapshot.self, from: stdout) }
        catch { throw ControlFailure.message("The bridge returned an unreadable status. Check that this app and its control files belong to the same version.") }
    }

    var diagnosticDetails: String? {
        guard let object = try? JSONSerialization.jsonObject(with: stdout) as? [String: Any],
              let diagnostics = object["diagnostics"],
              JSONSerialization.isValidJSONObject(diagnostics),
              let data = try? JSONSerialization.data(withJSONObject: diagnostics, options: [.prettyPrinted, .sortedKeys]),
              let value = String(data: data, encoding: .utf8) else { return nil }
        return value
    }
}

struct ServerLinkStatus: Decodable {
    let state: String
    let installed: Bool
    let running: Bool
    let allowWrites: Bool

    var label: String {
        switch state {
        case "online": "Connected"
        case "stopped": "Stopped"
        case "reconnecting": "Reconnecting…"
        case "bridge-unavailable": "Waiting for local bridge"
        case "account-unavailable": "No verified owner"
        case "account-conflict": "Multiple owners"
        case "account-changed": "Owner changed"
        case "offline": "Offline"
        case "unpaired": "Not paired"
        default: "Status unavailable"
        }
    }
}

enum ControlFailure: LocalizedError {
    case message(String)
    var errorDescription: String? {
        switch self { case .message(let value): return value }
    }
}

enum CommandRunner {
    /// Runs outside the main actor. Files prevent a verbose diagnostic response
    /// from filling a pipe and deadlocking the subprocess.
    static func run(executable: URL, arguments: [String], input: Data? = nil, timeout: TimeInterval) async throws -> CommandResult {
        try await Task.detached(priority: .utility) {
            try runBlocking(executable: executable, arguments: arguments, input: input, timeout: timeout)
        }.value
    }

    private static func runBlocking(executable: URL, arguments: [String], input: Data?, timeout: TimeInterval) throws -> CommandResult {
            let manager = FileManager.default
            let directory = manager.temporaryDirectory.appendingPathComponent("g2-bridge-control-" + UUID().uuidString, isDirectory: true)
            try manager.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
            defer { try? manager.removeItem(at: directory) }
            let outputURL = directory.appendingPathComponent("stdout")
            let errorURL = directory.appendingPathComponent("stderr")
            manager.createFile(atPath: outputURL.path, contents: nil, attributes: [.posixPermissions: 0o600])
            manager.createFile(atPath: errorURL.path, contents: nil, attributes: [.posixPermissions: 0o600])
            let output = try FileHandle(forWritingTo: outputURL)
            let errors = try FileHandle(forWritingTo: errorURL)
            defer { try? output.close(); try? errors.close() }
            let process = Process()
            process.executableURL = executable
            process.arguments = arguments
            process.standardOutput = output
            process.standardError = errors
            let inherited = ProcessInfo.processInfo.environment
            var environment = inherited.filter { ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE"].contains($0.key) }
            environment["PYTHONDONTWRITEBYTECODE"] = "1"
            environment["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
            process.environment = environment
            let inputPipe = Pipe()
            process.standardInput = inputPipe
            do { try process.run() }
            catch { throw ControlFailure.message("The local bridge controller could not be opened. Reinstall Even Terminal for Codex Mac App and verify that Python 3 is available.") }
            if let input { try? inputPipe.fileHandleForWriting.write(contentsOf: input) }
            try? inputPipe.fileHandleForWriting.close()
            let deadline = Date().addingTimeInterval(timeout)
            while process.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.08) }
            if process.isRunning {
                process.terminate()
                let terminateDeadline = Date().addingTimeInterval(2)
                while process.isRunning && Date() < terminateDeadline { Thread.sleep(forTimeInterval: 0.05) }
                if process.isRunning { Darwin.kill(process.processIdentifier, SIGKILL) }
                process.waitUntilExit()
                throw ControlFailure.message("This request took too long. Its result is uncertain; refresh the status before trying again.")
            }
            process.waitUntilExit()
            return CommandResult(stdout: try Data(contentsOf: outputURL),
                                 stderr: (try? String(contentsOf: errorURL, encoding: .utf8)) ?? "",
                                 exitCode: process.terminationStatus)
    }
}
