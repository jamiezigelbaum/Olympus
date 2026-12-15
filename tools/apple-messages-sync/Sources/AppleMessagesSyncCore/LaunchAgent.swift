import Darwin
import Foundation

public struct LaunchAgentManager: Sendable {
    public static let label = "ai.olympusplugin.messages-sync"

    public let plistURL: URL
    public let logURL: URL

    public init(
        plistURL: URL = LaunchAgentManager.defaultPlistURL(),
        logURL: URL = LaunchAgentManager.defaultLogURL()
    ) {
        self.plistURL = plistURL
        self.logURL = logURL
    }

    public static func defaultPlistURL() -> URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library", isDirectory: true)
            .appendingPathComponent("LaunchAgents", isDirectory: true)
            .appendingPathComponent("\(label).plist")
    }

    public static func defaultLogURL() -> URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library", isDirectory: true)
            .appendingPathComponent("Logs", isDirectory: true)
            .appendingPathComponent("OlympusMessagesSync.log")
    }

    /// Generates a minimal, secret-free LaunchAgent plist pointing directly at the signed `.app` binary.
    public func renderPlist(executablePath: String, intervalSeconds: Int) throws -> Data {
        let clampedInterval = max(30, min(intervalSeconds, 86_400))
        let dict: [String: Any] = [
            "Label": LaunchAgentManager.label,
            "ProgramArguments": [executablePath, "sync"],
            "StartInterval": clampedInterval,
            "RunAtLoad": true,
            "ProcessType": "Background",
            "LowPriorityIO": true,
            "StandardOutPath": logURL.path,
            "StandardErrorPath": logURL.path,
        ]
        return try PropertyListSerialization.data(fromPropertyList: dict, format: .xml, options: 0)
    }

    public func writePlist(executablePath: String, intervalSeconds: Int) throws {
        let dir = plistURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: logURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let data = try renderPlist(executablePath: executablePath, intervalSeconds: intervalSeconds)
        try data.write(to: plistURL, options: .atomic)
        _ = chmod(plistURL.path, 0o600)
    }

    public func bootstrap() -> (exitCode: Int32, output: String) {
        let domain = "gui/\(getuid())"
        // Cleanly unload any existing instance first so updated interval/path takes effect immediately.
        _ = runLaunchctl(["bootout", "\(domain)/\(LaunchAgentManager.label)"])
        return runLaunchctl(["bootstrap", domain, plistURL.path])
    }

    public func bootout() -> (exitCode: Int32, output: String) {
        let domain = "gui/\(getuid())"
        return runLaunchctl(["bootout", "\(domain)/\(LaunchAgentManager.label)"])
    }

    public func kickstart() -> (exitCode: Int32, output: String) {
        let domain = "gui/\(getuid())"
        return runLaunchctl(["kickstart", "-k", "\(domain)/\(LaunchAgentManager.label)"])
    }

    public func isLoaded() -> Bool {
        let domain = "gui/\(getuid())"
        let res = runLaunchctl(["print", "\(domain)/\(LaunchAgentManager.label)"])
        return res.exitCode == 0
    }

    public func removePlist() throws {
        if FileManager.default.fileExists(atPath: plistURL.path) {
            try FileManager.default.removeItem(at: plistURL)
        }
    }

    private func runLaunchctl(_ args: [String]) -> (exitCode: Int32, output: String) {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        proc.arguments = args
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = pipe
        do {
            try proc.run()
            proc.waitUntilExit()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            let text = String(data: data, encoding: .utf8) ?? ""
            return (proc.terminationStatus, text.trimmingCharacters(in: .whitespacesAndNewlines))
        } catch {
            return (1, error.localizedDescription)
        }
    }
}
