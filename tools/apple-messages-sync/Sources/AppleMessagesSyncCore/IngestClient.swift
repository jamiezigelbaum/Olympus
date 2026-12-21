import Darwin
import Foundation
import SQLite3

public protocol IngestTransport: Sendable {
    func postIngest(url: URL, token: String, payload: IngestRequestBody) async throws -> IngestResponseBody
}

public enum IngestError: Error, LocalizedError {
    case httpError(statusCode: Int, body: String)
    case rejected(String)
    case locked

    public var errorDescription: String? {
        switch self {
        case .httpError(let status, let body):
            return "HTTP \(status) from Olympus /v1/ingest: \(body)"
        case .rejected(let detail):
            return "Olympus /v1/ingest rejected batch: \(detail)"
        case .locked:
            return "Another Olympus Messages Sync run is already in progress."
        }
    }
}

public final class URLSessionIngestTransport: IngestTransport, @unchecked Sendable {
    private let session: URLSession

    public init(timeoutSeconds: TimeInterval = 60) {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = timeoutSeconds
        cfg.timeoutIntervalForResource = timeoutSeconds
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.httpCookieStorage = nil
        cfg.urlCredentialStorage = nil
        self.session = URLSession(configuration: cfg)
    }

    public func postIngest(url: URL, token: String, payload: IngestRequestBody) async throws -> IngestResponseBody {
        let endpoint = url.appendingPathComponent("v1").appendingPathComponent("ingest")
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONEncoder().encode(payload)

        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw IngestError.httpError(statusCode: 0, body: "Non-HTTP response")
        }
        guard (200 ..< 300).contains(http.statusCode) else {
            let bodyText = String(data: data, encoding: .utf8) ?? ""
            throw IngestError.httpError(statusCode: http.statusCode, body: String(bodyText.prefix(500)))
        }
        if data.isEmpty {
            return IngestResponseBody(accepted: nil, rejected: 0, error: nil)
        }
        return try JSONDecoder().decode(IngestResponseBody.self, from: data)
    }
}

/// Manages `~/Library/Application Support/OlympusMessages/` with owner-only permissions (0700 dir, 0600 files).
public struct SyncStoragePaths: Sendable {
    public let baseDir: URL
    public var configFile: URL { baseDir.appendingPathComponent("config.json") }
    public var stateFile: URL { baseDir.appendingPathComponent("state.json") }
    public var lockFile: URL { baseDir.appendingPathComponent("sync.lock") }

    public init(baseDir: URL = SyncStoragePaths.defaultBaseDir()) {
        self.baseDir = baseDir
    }

    public static func defaultBaseDir() -> URL {
        let home = FileManager.default.homeDirectoryForCurrentUser
        return home
            .appendingPathComponent("Library", isDirectory: true)
            .appendingPathComponent("Application Support", isDirectory: true)
            .appendingPathComponent("OlympusMessages", isDirectory: true)
    }

    public static func legacyPythonPushStatePath() -> URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".local", isDirectory: true)
            .appendingPathComponent("state", isDirectory: true)
            .appendingPathComponent("olympus-apple-messages", isDirectory: true)
            .appendingPathComponent("push-state.json")
    }

    public func ensurePrivateDirectory() throws {
        try FileManager.default.createDirectory(at: baseDir, withIntermediateDirectories: true)
        _ = chmod(baseDir.path, 0o700)
    }

    public func loadConfig() -> SyncConfig? {
        guard let data = try? Data(contentsOf: configFile) else { return nil }
        return try? JSONDecoder().decode(SyncConfig.self, from: data)
    }

    public func saveConfig(_ config: SyncConfig) throws {
        try ensurePrivateDirectory()
        try writeAtomicPrivateJSON(config, to: configFile)
    }

    public func loadState() -> SyncState {
        if let data = try? Data(contentsOf: stateFile),
           let state = try? JSONDecoder().decode(SyncState.self, from: data)
        {
            return state
        }
        return SyncState()
    }

    public func saveState(_ state: SyncState) throws {
        try ensurePrivateDirectory()
        try writeAtomicPrivateJSON(state, to: stateFile)
    }

    private func writeAtomicPrivateJSON<T: Encodable>(_ value: T, to dest: URL) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        var data = try encoder.encode(value)
        data.append(0x0A)
        let tmp = dest.appendingPathExtension("tmp.\(getpid())")
        FileManager.default.createFile(
            atPath: tmp.path,
            contents: data,
            attributes: [.posixPermissions: 0o600]
        )
        _ = chmod(tmp.path, 0o600)
        if rename(tmp.path, dest.path) != 0 {
            let err = errno
            try? FileManager.default.removeItem(at: tmp)
            throw POSIXError(POSIXErrorCode(rawValue: err) ?? .EIO)
        }
    }
}

/// Non-blocking POSIX `flock` guard so scheduled LaunchAgent runs never overlap during large backfills.
public final class AdvisoryFileLock {
    private var fd: Int32

    public init?(lockFile: URL) {
        let opened = open(lockFile.path, O_CREAT | O_RDWR, 0o600)
        guard opened >= 0 else { return nil }
        if flock(opened, LOCK_EX | LOCK_NB) != 0 {
            close(opened)
            return nil
        }
        self.fd = opened
    }

    public func unlock() {
        if fd >= 0 {
            _ = flock(fd, LOCK_UN)
            close(fd)
            fd = -1
        }
    }

    deinit {
        unlock()
    }
}

public struct SyncRunOptions: Sendable {
    public let url: URL
    public let accountId: String
    public let token: String
    public let chatDBPath: String
    public let contactsDirs: [String]
    public let storage: SyncStoragePaths
    public let batchSize: Int
    public let heartbeatIntervalMs: Int64
    public let nowMs: @Sendable () -> Int64

    public init(
        url: URL,
        accountId: String,
        token: String,
        chatDBPath: String = AppleMessagesSQLiteReader.defaultChatDBPath(),
        contactsDirs: [String] = AppleMessagesSQLiteReader.defaultContactsDirs(),
        storage: SyncStoragePaths = SyncStoragePaths(),
        batchSize: Int = NormalizationConstants.batchSize,
        heartbeatIntervalMs: Int64 = NormalizationConstants.heartbeatIntervalMs,
        nowMs: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000.0) }
    ) {
        self.url = url
        self.accountId = accountId
        self.token = token
        self.chatDBPath = chatDBPath
        self.contactsDirs = contactsDirs
        self.storage = storage
        self.batchSize = batchSize
        self.heartbeatIntervalMs = heartbeatIntervalMs
        self.nowMs = nowMs
    }
}

public final class SyncEngine {
    private let transport: IngestTransport

    public init(transport: IngestTransport = URLSessionIngestTransport()) {
        self.transport = transport
    }

    public func runOnce(options: SyncRunOptions) async -> SyncRunResult {
        do {
            try options.storage.ensurePrivateDirectory()
        } catch {
            return SyncRunResult(status: "error", reason: "storage_error", message: error.localizedDescription)
        }

        guard let lock = AdvisoryFileLock(lockFile: options.storage.lockFile) else {
            return SyncRunResult(
                status: "skipped",
                reason: "already_running",
                message: IngestError.locked.localizedDescription,
                lastRowid: options.storage.loadState().last_rowid
            )
        }
        defer { lock.unlock() }

        let nowMs = options.nowMs()
        var state = options.storage.loadState()

        let db: OpaquePointer
        do {
            db = try AppleMessagesSQLiteReader.openReadOnlyChatDB(path: options.chatDBPath)
        } catch ChatDBOpenError.notFound(let msg) {
            state.last_sync_at = nowMs
            state.last_status = "unavailable"
            state.last_error = msg
            try? options.storage.saveState(state)
            return SyncRunResult(status: "unavailable", reason: "chat_db_not_found", message: msg, lastRowid: state.last_rowid)
        } catch ChatDBOpenError.fullDiskAccessRequired(let msg) {
            state.last_sync_at = nowMs
            state.last_status = "needs_permission"
            state.last_error = msg
            try? options.storage.saveState(state)
            return SyncRunResult(status: "needs_permission", reason: "full_disk_access_required", message: msg, lastRowid: state.last_rowid)
        } catch {
            state.last_sync_at = nowMs
            state.last_status = "error"
            state.last_error = error.localizedDescription
            try? options.storage.saveState(state)
            return SyncRunResult(status: "error", reason: "sqlite_error", message: error.localizedDescription, lastRowid: state.last_rowid)
        }
        defer { sqlite3_close(db) }

        let contacts = AppleMessagesSQLiteReader.readContacts(dirs: options.contactsDirs)
        let contactsByHandle = buildContactsMap(contacts)
        let allChats = AppleMessagesSQLiteReader.readChats(db)
        var chatByGuid: [String: AppleChatRow] = [:]
        chatByGuid.reserveCapacity(allChats.count)
        for chat in allChats {
            chatByGuid[chat.chatGuid] = chat
        }

        let includeAllRosters = (nowMs - state.roster_synced_at) >= NormalizationConstants.rosterRefreshIntervalMs
        var pushedBatches = 0
        var pushedItems = 0
        var lastRowid = state.last_rowid

        do {
            if includeAllRosters && !allChats.isEmpty {
                var idx = 0
                while idx < allChats.count {
                    let end = min(idx + options.batchSize, allChats.count)
                    let chunk = Array(allChats[idx ..< end])
                    let batch = buildNormalizedBatch(
                        chats: chunk,
                        messages: [],
                        contactsByHandle: contactsByHandle,
                        done: false,
                        syncedAtMs: nowMs
                    )
                    let resp = try await transport.postIngest(
                        url: options.url,
                        token: options.token,
                        payload: IngestRequestBody(
                            account_id: options.accountId,
                            source: "apple-messages",
                            part: "messages",
                            batch: batch
                        )
                    )
                    if (resp.rejected ?? 0) > 0 {
                        throw IngestError.rejected(resp.error ?? "rejected=\(resp.rejected ?? 0)")
                    }
                    pushedBatches += 1
                    idx = end
                }
                state.roster_synced_at = nowMs
                try options.storage.saveState(state)
            }

            while true {
                let msgs = AppleMessagesSQLiteReader.readMessagesAfter(db, lastRowid: lastRowid, limit: options.batchSize)
                if msgs.isEmpty {
                    break
                }
                let done = msgs.count < options.batchSize
                let batchMaxRowid = msgs.map(\.rowid).max() ?? lastRowid
                var neededGuids: Set<String> = []
                for msg in msgs {
                    neededGuids.insert(msg.chatGuid)
                }
                let batchChats = neededGuids.sorted().compactMap { chatByGuid[$0] }
                let batch = buildNormalizedBatch(
                    chats: batchChats,
                    messages: msgs,
                    contactsByHandle: contactsByHandle,
                    done: done,
                    syncedAtMs: nowMs
                )

                if !batch.items.isEmpty || !batch.conversations.isEmpty {
                    let resp = try await transport.postIngest(
                        url: options.url,
                        token: options.token,
                        payload: IngestRequestBody(
                            account_id: options.accountId,
                            source: "apple-messages",
                            part: "messages",
                            batch: batch
                        )
                    )
                    if (resp.rejected ?? 0) > 0 {
                        throw IngestError.rejected(resp.error ?? "rejected=\(resp.rejected ?? 0)")
                    }
                    pushedBatches += 1
                    pushedItems += batch.items.count
                }

                lastRowid = batchMaxRowid
                state.last_rowid = lastRowid
                state.items_pushed_total = (state.items_pushed_total ?? 0) + Int64(batch.items.count)
                try options.storage.saveState(state)

                if done {
                    break
                }
            }

            var heartbeatSent = false
            if pushedBatches > 0 {
                state.last_heartbeat_at = nowMs
            } else if options.heartbeatIntervalMs > 0,
                      (nowMs - (state.last_heartbeat_at ?? 0)) >= options.heartbeatIntervalMs {
                let heartbeatBatch = NormalizedBatch(
                    conversations: [],
                    items: [],
                    cursor: lastRowid > 0 ? ["last_rowid": lastRowid] : [:],
                    done: true
                )
                let resp = try await transport.postIngest(
                    url: options.url,
                    token: options.token,
                    payload: IngestRequestBody(
                        account_id: options.accountId,
                        source: "apple-messages",
                        part: "messages",
                        batch: heartbeatBatch
                    )
                )
                if (resp.rejected ?? 0) > 0 {
                    throw IngestError.rejected(resp.error ?? "rejected=\(resp.rejected ?? 0)")
                }
                state.last_heartbeat_at = nowMs
                heartbeatSent = true
            }

            state.last_sync_at = nowMs
            state.last_status = "ok"
            state.last_error = nil
            try options.storage.saveState(state)

            return SyncRunResult(
                status: "ok",
                batches: pushedBatches,
                itemsPushed: pushedItems,
                chats: allChats.count,
                lastRowid: lastRowid,
                heartbeatSent: heartbeatSent ? true : nil
            )
        } catch {
            state.last_sync_at = nowMs
            state.last_status = "error"
            state.last_error = error.localizedDescription
            try? options.storage.saveState(state)
            return SyncRunResult(
                status: "error",
                reason: "ingest_error",
                message: error.localizedDescription,
                batches: pushedBatches,
                itemsPushed: pushedItems,
                chats: allChats.count,
                lastRowid: lastRowid
            )
        }
    }
}
