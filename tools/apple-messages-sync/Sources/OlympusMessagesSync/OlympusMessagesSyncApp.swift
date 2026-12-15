import AppKit
import AppleMessagesSyncCore
import Foundation

struct StatusReport: Codable {
    let installed: Bool
    let launch_agent_loaded: Bool
    let full_disk_access: Bool
    let fda_detail: String?
    let keychain_token_present: Bool
    let url: String?
    let account_id: String?
    let interval_seconds: Int?
    let last_rowid: Int64
    let roster_synced_at: Int64
    let last_sync_at: Int64?
    let last_status: String?
    let last_error: String?
    let plist_path: String
    let log_path: String
}

private let fdaSettingsURL = URL(
    string: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
)!

private func printJSON<T: Encodable>(_ value: T, toErr: Bool = false) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    guard let data = try? encoder.encode(value),
          var text = String(data: data, encoding: .utf8)
    else { return }
    text += "\n"
    if toErr {
        FileHandle.standardError.write(Data(text.utf8))
    } else {
        FileHandle.standardOutput.write(Data(text.utf8))
    }
}

private func parseOptions(_ args: [String]) -> (flags: [String: String], bools: Set<String>) {
    var flags: [String: String] = [:]
    var bools: Set<String> = []
    var i = 0
    while i < args.count {
        let arg = args[i]
        if arg.hasPrefix("--") {
            let key = String(arg.dropFirst(2))
            if let eqIdx = key.firstIndex(of: "=") {
                let k = String(key[..<eqIdx])
                let v = String(key[key.index(after: eqIdx)...])
                flags[k] = v
            } else if i + 1 < args.count && !args[i + 1].hasPrefix("--") {
                flags[key] = args[i + 1]
                i += 1
            } else {
                bools.insert(key)
            }
        }
        i += 1
    }
    return (flags, bools)
}

private func openFullDiskAccessSettings() {
    NSWorkspace.shared.open(fdaSettingsURL)
}

private func detectLegacyPythonState() -> (lastRowid: Int64, rosterSyncedAt: Int64)? {
    let path = SyncStoragePaths.legacyPythonPushStatePath()
    guard let data = try? Data(contentsOf: path),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return nil }
    let rowid = (obj["last_rowid"] as? NSNumber)?.int64Value ?? 0
    let roster = (obj["roster_synced_at"] as? NSNumber)?.int64Value ?? 0
    return rowid > 0 ? (rowid, roster) : nil
}

private func printUsage() {
    let msg = """
    Olympus Messages Sync (read-only macOS Apple Messages helper)

    Usage:
      OlympusMessagesSync sync [--url <url>] [--account-id <id>] [--token <tok>] [--state-dir <dir>]
      OlympusMessagesSync install --url <url> --account-id <id> (--token-stdin | --token <tok>) [--interval 120] [--open-settings]
      OlympusMessagesSync uninstall [--purge-state]
      OlympusMessagesSync status
      OlympusMessagesSync open-fda
    """
    FileHandle.standardOutput.write(Data((msg + "\n").utf8))
}

@MainActor
private func runInteractiveAppGUI(storage: SyncStoragePaths, keychain: MacOSKeychainTokenStore, agent: LaunchAgentManager) async {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.activate(ignoringOtherApps: true)

    let config = storage.loadConfig()
    let fdaErr = AppleMessagesSQLiteReader.probeChatDB()

    if case .fullDiskAccessRequired = fdaErr {
        let alert = NSAlert()
        alert.messageText = "Grant Full Disk Access to Olympus Messages Sync"
        alert.informativeText = """
        macOS protects Apple Messages (chat.db) behind Full Disk Access.

        Olympus Messages Sync is a dedicated, read-only helper signed by Open Coordination Unlimited, Inc. Granting Full Disk Access here isolates permission to this app alone — neither Terminal nor Olympus AI agents receive Full Disk Access.

        Click "Open Settings", then enable "Olympus Messages Sync" in Privacy & Security → Full Disk Access.
        """
        alert.addButton(withTitle: "Open Settings")
        alert.addButton(withTitle: "Close")
        if alert.runModal() == .alertFirstButtonReturn {
            openFullDiskAccessSettings()
        }
        return
    }

    guard let config else {
        let alert = NSAlert()
        alert.messageText = "Olympus Messages Sync is Ready"
        alert.informativeText = """
        Connect Apple Messages in your Olympus Dashboard (Sources → Apple Messages) and run the install command to link this Mac.

        Once linked, your token is stored securely in macOS Keychain and messages sync automatically every 2 minutes.
        """
        alert.addButton(withTitle: "OK")
        _ = alert.runModal()
        return
    }

    guard let token = try? keychain.loadToken(accountId: config.account_id),
          let url = try? validateEngineURL(config.url)
    else {
        let alert = NSAlert()
        alert.messageText = "Olympus Messages Sync Needs Re-linking"
        alert.informativeText = "No ingest token was found in macOS Keychain for account \(config.account_id). Re-run the install command from Olympus Sources → Apple Messages."
        alert.addButton(withTitle: "OK")
        _ = alert.runModal()
        return
    }

    let engine = SyncEngine()
    let res = await engine.runOnce(
        options: SyncRunOptions(url: url, accountId: config.account_id, token: token, storage: storage)
    )

    let alert = NSAlert()
    if res.status == "ok" {
        alert.messageText = "Olympus Messages Sync is Active"
        alert.informativeText = """
        Target: \(config.url)
        Automatic sync: \(agent.isLoaded() ? "On (every \(config.interval_seconds)s)" : "Not scheduled")
        Last sync: \(res.items_pushed) new items pushed (cursor rowid \(res.last_rowid), \(res.chats) chats).
        """
    } else {
        alert.messageText = "Olympus Messages Sync Reported an Issue"
        alert.informativeText = res.message ?? "Status: \(res.status)"
    }
    alert.addButton(withTitle: "OK")
    _ = alert.runModal()
}

@main
struct OlympusMessagesSyncApp {
    static func main() async {
        let rawArgs = Array(CommandLine.arguments.dropFirst())
        // Filter macOS Finder launch `-psn_...` arguments.
        let args = rawArgs.filter { !$0.hasPrefix("-psn_") }

        let keychain = MacOSKeychainTokenStore()
        let agent = LaunchAgentManager()

        if args.isEmpty {
            await runInteractiveAppGUI(storage: SyncStoragePaths(), keychain: keychain, agent: agent)
            exit(0)
        }

        let cmd = args[0]
        let (flags, bools) = parseOptions(Array(args.dropFirst()))

        let storage: SyncStoragePaths
        if let dir = flags["state-dir"], !dir.isEmpty {
            storage = SyncStoragePaths(baseDir: URL(fileURLWithPath: (dir as NSString).expandingTildeInPath, isDirectory: true))
        } else {
            storage = SyncStoragePaths()
        }

        switch cmd {
        case "help", "--help", "-h":
            printUsage()
            exit(0)

        case "open-fda":
            openFullDiskAccessSettings()
            exit(0)

        case "status":
            let config = storage.loadConfig()
            let state = storage.loadState()
            let fdaErr = AppleMessagesSQLiteReader.probeChatDB(
                path: flags["chat-db"] ?? AppleMessagesSQLiteReader.defaultChatDBPath()
            )
            let hasToken: Bool
            if let acct = config?.account_id {
                hasToken = ((try? keychain.loadToken(accountId: acct)) ?? nil) != nil
            } else {
                hasToken = false
            }
            let fdaDetail: String?
            switch fdaErr {
            case .none: fdaDetail = nil
            case .notFound(let m): fdaDetail = m
            case .fullDiskAccessRequired(let m): fdaDetail = m
            case .sqliteError(let m): fdaDetail = m
            }
            let report = StatusReport(
                installed: config != nil && FileManager.default.fileExists(atPath: agent.plistURL.path),
                launch_agent_loaded: agent.isLoaded(),
                full_disk_access: fdaErr == nil,
                fda_detail: fdaDetail,
                keychain_token_present: hasToken,
                url: config?.url,
                account_id: config?.account_id,
                interval_seconds: config?.interval_seconds,
                last_rowid: state.last_rowid,
                roster_synced_at: state.roster_synced_at,
                last_sync_at: state.last_sync_at,
                last_status: state.last_status,
                last_error: state.last_error,
                plist_path: agent.plistURL.path,
                log_path: agent.logURL.path
            )
            printJSON(report)
            exit(0)

        case "install":
            guard let rawURL = flags["url"], !rawURL.isEmpty,
                  let accountId = flags["account-id"], !accountId.isEmpty
            else {
                FileHandle.standardError.write(Data("install requires --url <engine-url> and --account-id <id>\n".utf8))
                exit(2)
            }
            let validURL: URL
            do {
                validURL = try validateEngineURL(rawURL)
            } catch {
                FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8))
                exit(2)
            }

            let token: String
            if bools.contains("token-stdin") {
                let stdinData = FileHandle.standardInput.readDataToEndOfFile()
                token = (String(data: stdinData, encoding: .utf8) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            } else {
                token = (flags["token"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            }
            guard !token.isEmpty else {
                FileHandle.standardError.write(Data("install requires --token-stdin or --token <ingest-token>\n".utf8))
                exit(2)
            }

            let interval = Int(flags["interval"] ?? "120") ?? 120
            do {
                try keychain.saveToken(token, accountId: accountId)
                try storage.saveConfig(SyncConfig(url: validURL.absoluteString, accountId: accountId, intervalSeconds: interval))

                // Preserve cursor cleanly if migrating from earlier one-shot CLI push or explicit --initial-rowid.
                var state = storage.loadState()
                if let explicitRowidStr = flags["initial-rowid"], let explicitRowid = Int64(explicitRowidStr), explicitRowid > state.last_rowid {
                    state.last_rowid = explicitRowid
                    try storage.saveState(state)
                } else if state.last_rowid == 0, let legacy = detectLegacyPythonState() {
                    state.last_rowid = legacy.lastRowid
                    state.roster_synced_at = legacy.rosterSyncedAt
                    try storage.saveState(state)
                }

                let execPath = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath().path
                try agent.writePlist(executablePath: execPath, intervalSeconds: interval)
                let boot = agent.bootstrap()
                if boot.exitCode != 0 {
                    FileHandle.standardError.write(Data("launchctl bootstrap warning: \(boot.output)\n".utf8))
                }
            } catch {
                FileHandle.standardError.write(Data("Install failed: \(error.localizedDescription)\n".utf8))
                exit(1)
            }

            let fdaErr = AppleMessagesSQLiteReader.probeChatDB()
            let hasFDA = (fdaErr == nil)
            if !hasFDA && bools.contains("open-settings") {
                openFullDiskAccessSettings()
            }

            let state = storage.loadState()
            let response: [String: Any] = [
                "status": hasFDA ? "installed" : "needs_permission",
                "url": validURL.absoluteString,
                "account_id": accountId,
                "interval_seconds": interval,
                "keychain_saved": true,
                "launch_agent_loaded": agent.isLoaded(),
                "full_disk_access": hasFDA,
                "last_rowid": state.last_rowid,
                "plist_path": agent.plistURL.path,
                "next_step": hasFDA
                    ? "Automatic sync is active every \(interval)s."
                    : "Enable 'Olympus Messages Sync' in System Settings → Privacy & Security → Full Disk Access.",
            ]
            if let data = try? JSONSerialization.data(withJSONObject: response, options: [.sortedKeys]),
               let text = String(data: data, encoding: .utf8)
            {
                FileHandle.standardOutput.write(Data((text + "\n").utf8))
            }
            exit(0)

        case "uninstall":
            let config = storage.loadConfig()
            _ = agent.bootout()
            try? agent.removePlist()
            if let acct = config?.account_id {
                try? keychain.deleteToken(accountId: acct)
            }
            if bools.contains("purge-state") {
                try? FileManager.default.removeItem(at: storage.baseDir)
            }
            FileHandle.standardOutput.write(Data("{\"status\":\"uninstalled\"}\n".utf8))
            exit(0)

        case "sync":
            let savedConfig = storage.loadConfig()
            let rawURL = flags["url"] ?? savedConfig?.url ?? ""
            let accountId = flags["account-id"] ?? savedConfig?.account_id ?? ""
            guard !rawURL.isEmpty, !accountId.isEmpty else {
                let err = SyncRunResult(
                    status: "error",
                    reason: "not_configured",
                    message: "Not configured. Run 'OlympusMessagesSync install --url <url> --account-id <id> --token-stdin' first."
                )
                printJSON(err, toErr: true)
                exit(2)
            }

            let validURL: URL
            do {
                validURL = try validateEngineURL(rawURL)
            } catch {
                let err = SyncRunResult(status: "error", reason: "invalid_url", message: error.localizedDescription)
                printJSON(err, toErr: true)
                exit(2)
            }

            let token: String
            if let flagToken = flags["token"], !flagToken.isEmpty {
                token = flagToken
            } else if bools.contains("token-stdin") {
                let stdinData = FileHandle.standardInput.readDataToEndOfFile()
                token = (String(data: stdinData, encoding: .utf8) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            } else {
                do {
                    guard let kcToken = try keychain.loadToken(accountId: accountId) else {
                        let err = SyncRunResult(
                            status: "error",
                            reason: "missing_token",
                            message: "No ingest token found in macOS Keychain for account \(accountId)."
                        )
                        printJSON(err, toErr: true)
                        exit(2)
                    }
                    token = kcToken
                } catch {
                    let err = SyncRunResult(status: "error", reason: "keychain_error", message: error.localizedDescription)
                    printJSON(err, toErr: true)
                    exit(1)
                }
            }

            let chatDB = flags["chat-db"] ?? AppleMessagesSQLiteReader.defaultChatDBPath()
            let contactsDirs: [String]
            if let overrideContacts = flags["contacts-dir"], !overrideContacts.isEmpty {
                contactsDirs = [(overrideContacts as NSString).expandingTildeInPath]
            } else {
                contactsDirs = AppleMessagesSQLiteReader.defaultContactsDirs()
            }

            let engine = SyncEngine()
            let res = await engine.runOnce(
                options: SyncRunOptions(
                    url: validURL,
                    accountId: accountId,
                    token: token,
                    chatDBPath: chatDB,
                    contactsDirs: contactsDirs,
                    storage: storage
                )
            )
            printJSON(res, toErr: res.status != "ok" && res.status != "skipped")
            exit(res.status == "ok" || res.status == "skipped" ? 0 : 1)

        default:
            FileHandle.standardError.write(Data("Unknown subcommand: \(cmd)\n".utf8))
            printUsage()
            exit(2)
        }
    }
}
