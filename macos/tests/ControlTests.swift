import Foundation

@main
enum ControlTests {
    static func require(_ condition: @autoclosure () -> Bool, _ message: String) throws {
        if !condition() { throw ControlFailure.message(message) }
    }

    static func main() async throws {
        let linkData = Data(#"{"installed":true,"running":true,"allowWrites":false,"state":"bridge-unavailable"}"#.utf8)
        let link = try JSONDecoder().decode(ServerLinkStatus.self, from: linkData)
        try require(!link.allowWrites && link.label == "Waiting for local bridge",
                    "A loaded server link cannot imply write access or a healthy local bridge")
        let unknownLink = ServerLinkStatus(state: "future", installed: true, running: true, allowWrites: true)
        try require(unknownLink.label == "Status unavailable", "An unknown link state cannot imply readiness")
        let ready = BridgeSnapshot.preview
        try require(ready.isReady, "Preview ready state should be available")
        let formatting = TextFormatting.original
        try require(formatting.showTimestamps && formatting.showProgressUpdates && formatting.paragraphSpacing == "original", "The original rendering must remain the default")
        let formattingRoundTrip = try JSONDecoder().decode(TextFormatting.self, from: JSONEncoder().encode(formatting))
        try require(formattingRoundTrip == formatting, "Saved formatting must follow the controller JSON contract")
        let fixture = """
        {"installed":true,"running":true,"launchAtLogin":true,"bridgeVersion":"0.2.7","previousVersion":null,"state":"starting","message":"Starting","action":"Wait","desktopCompatible":true,"desktopAvailable":true,"networkAvailable":true,"safeToChange":false,"canRollback":false,"supportPath":"","checkedAt":"2026-09-21T12:00:00Z"}
        """
        let starting = try JSONDecoder().decode(BridgeSnapshot.self, from: Data(fixture.utf8))
        try require(!starting.isReady, "A loaded service must not be shown as ready while starting")
        try require(starting.services == nil && starting.desktopVersion == nil && starting.reviewedDesktop == nil,
            "Older controller responses must decode without service or version metadata")
        try require(starting.desktopVersionLabel == "Version not reported", "Missing version metadata must be described honestly")

        func status(_ changes: [String: Any]) throws -> BridgeSnapshot {
            var fields = try JSONSerialization.jsonObject(with: Data(fixture.utf8)) as! [String: Any]
            fields.merge(changes) { _, value in value }
            return try JSONDecoder().decode(BridgeSnapshot.self, from: JSONSerialization.data(withJSONObject: fields))
        }
        let future = try status(["state": "ready", "desktopCompatible": false, "reviewedDesktop": false,
            "desktopVersion": "99.1000.12345", "desktopBuild": "99999"])
        try require(future.isReady && future.title == "Bridge is ready", "A new Mac App version alone must not make a ready connection unavailable")
        try require(future.desktopVersionLabel == "99.1000.12345 · build 99999", "Display the actual reported version and build")
        let unavailable = try status(["state": "ready", "desktopAvailable": false, "reviewedDesktop": false])
        try require(!unavailable.isReady, "Version independence must not hide an unavailable desktop connection")
        let queued = try status(["state": "native_queue_mode", "desktopAvailable": false])
        try require(queued.title == "Queued dictation enabled" && !queued.isReady,
                    "Queue mode has a separate status from a complete live connection")
        let disconnected = try status(["state": "waiting_for_desktop", "desktopAvailable": false,
            "desktopVersion": "99.1000.12345", "reviewedDesktop": false])
        try require(disconnected.desktopBuildNote == "Check Desktop protocol in Service checks",
            "A different build cannot establish that desktop functions are available")
        let blocked = try status(["state": "desktop_update_required", "reviewedDesktop": false])
        try require(!blocked.isReady, "A controller that reports a blocked state must not be presented as ready")

        let checkedAt = "2026-09-24T12:00:00.250Z"
        func row(_ id: String, _ state: String, _ timestamp: Any = NSNull()) -> [String: Any] {
            ["id": id, "label": id, "state": state, "detail": "Synthetic service detail", "checkedAt": timestamp]
        }
        let mixed = try status(["services": [row("runtime", "healthy", checkedAt), row("network", "error"),
            row("glasses", "unknown"), row("version", "info"), row("future", "new-state")]])
        try require(mixed.services?.map(\.state.label) == ["Working", "Needs attention", "Not checked", "Information", "Not checked"],
            "Mixed service states and future states must remain distinct and readable")
        try require(mixed.services?.first?.checkedDate != nil && mixed.services?[2].checkedDate == nil,
            "Decode fractional timestamps while keeping unverified device checks undated")
        let observedFailure = try status(["state": "ready", "safeToChange": true,
            "services": [row("ipc", "error", checkedAt)]])
        try require(!observedFailure.isReady && observedFailure.title == "Some services need attention" && observedFailure.safeToChange,
            "A real service failure must be visible without introducing a feature or maintenance gate")
        try require(blocked.desktopBuildNote?.contains("version lock") == true,
            "Legacy runtime version locks must not claim that all functions remain available")

        var cache = DiagnosticServiceCache()
        let checkedDate = mixed.services!.first!.checkedDate!
        cache.record(mixed, now: checkedDate)
        let poll = try status(["services": [row("runtime", "unknown"), row("glasses", "unknown")]])
        try require(cache.services(for: poll, now: checkedDate.addingTimeInterval(30))?.first?.state == .healthy,
            "Polling must preserve a recent completed integrity check")
        try require(cache.services(for: poll, now: checkedDate.addingTimeInterval(30))?[1].state == .unknown,
            "A cached integrity check must never imply phone or glasses validation")
        let currentError = try status(["services": [row("runtime", "error")]])
        try require(cache.services(for: currentError, now: checkedDate.addingTimeInterval(30))?.first?.state == .error,
            "A current runtime error must override prior successful diagnostics")
        try require(cache.services(for: poll, now: checkedDate.addingTimeInterval(301))?.first?.state == .unknown,
            "Integrity results must expire after five minutes")
        let upgraded = try status(["bridgeVersion": "0.9.0", "services": [row("runtime", "unknown")]])
        try require(cache.services(for: upgraded, now: checkedDate.addingTimeInterval(30))?.first?.state == .unknown,
            "Integrity results must not carry over to a different bridge release")
        cache.clear()
        try require(cache.services(for: poll, now: checkedDate.addingTimeInterval(30))?.first?.state == .unknown,
            "Lifecycle actions must invalidate prior integrity results")
        let stopped = fixture.replacingOccurrences(of: "\"running\":true", with: "\"running\":false").replacingOccurrences(of: "\"state\":\"starting\"", with: "\"state\":\"stopped\"")
        let stoppedState = try JSONDecoder().decode(BridgeSnapshot.self, from: Data(stopped.utf8))
        try require(stoppedState.title == "Bridge is stopped", "Stopped label must not claim a ready bridge")
        let pendingStopped = stopped.replacingOccurrences(of: "\"state\":\"stopped\"", with: "\"state\":\"delivery_pending\",\"canStart\":true")
        let pendingState = try JSONDecoder().decode(BridgeSnapshot.self, from: Data(pendingStopped.utf8))
        try require(pendingState.canStart == true && !pendingState.safeToChange, "Starting the same stopped release must stay distinct from unsafe lifecycle changes")

        do {
            _ = try CommandResult(stdout: Data("{\"ok\":false,\"error\":\"An interaction is active.\"}".utf8), stderr: "", exitCode: 1).snapshot()
            throw ControlFailure.message("Expected a rejected controller action")
        } catch {
            try require(error.localizedDescription == "An interaction is active.", "Preserve the controller's safe error message")
        }
        do {
            _ = try CommandResult(stdout: Data(), stderr: "PRIVATE-STDERR", exitCode: 2).snapshot()
            throw ControlFailure.message("Expected subprocess failure")
        } catch {
            try require(error.localizedDescription.contains("code 2") && !error.localizedDescription.contains("PRIVATE-STDERR"), "Do not display raw stderr in user alerts")
        }

        let python = URL(fileURLWithPath: "/usr/bin/python3")
        let result = try await CommandRunner.run(executable: python,
            arguments: ["-c", "import json,sys; data=json.load(sys.stdin); print(json.dumps(data))"],
            input: Data(fixture.utf8), timeout: 5)
        let roundTrip = try result.snapshot()
        try require(roundTrip.state == "starting", "JSON stdin must round-trip without shell escaping")
        let large = try await CommandRunner.run(executable: python, arguments: ["-c", "print('x'*200000)"], timeout: 5)
        try require(large.stdout.count == 200001 && large.exitCode == 0, "Large diagnostics must not deadlock")
        let before = Date()
        do {
            _ = try await CommandRunner.run(executable: python, arguments: ["-c", "import time; time.sleep(10)"], timeout: 0.2)
            throw ControlFailure.message("Expected a bounded process timeout")
        } catch {
            try require(error.localizedDescription.contains("uncertain"), "Timeout must describe the uncertain outcome")
            try require(Date().timeIntervalSince(before) < 4, "Timeout must terminate the request promptly")
        }
        print("Passed: readiness, future Mac App versions, service states, diagnostic freshness, older responses, stopped state, safe errors, JSON input, large output, bounded timeout.")
    }
}
