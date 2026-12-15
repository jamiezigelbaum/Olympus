import Foundation
import SQLite3

public enum ChatDBOpenError: Error, Equatable, Sendable {
    case notFound(String)
    case fullDiskAccessRequired(String)
    case sqliteError(String)
}

/// Strictly read-only SQLite3 reader for macOS Apple Messages (`chat.db`) and Contacts (`AddressBook-v22.abcddb`).
/// Never opens any Apple database for writing.
public final class AppleMessagesSQLiteReader {
    public static func defaultChatDBPath() -> String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        return "\(home)/Library/Messages/chat.db"
    }

    public static func defaultContactsDirs() -> [String] {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let base = "\(home)/Library/Application Support/AddressBook"
        var dirs = [base]
        let sourcesDir = "\(base)/Sources"
        if let children = try? FileManager.default.contentsOfDirectory(atPath: sourcesDir).sorted() {
            for child in children {
                let full = "\(sourcesDir)/\(child)"
                var isDir: ObjCBool = false
                if FileManager.default.fileExists(atPath: full, isDirectory: &isDir), isDir.boolValue {
                    dirs.append(full)
                }
            }
        }
        return dirs
    }

    /// Probes whether `chat.db` can be opened and read. Returns nil if readable, or the classified error.
    public static func probeChatDB(path: String = defaultChatDBPath()) -> ChatDBOpenError? {
        do {
            let db = try openReadOnlyChatDB(path: path)
            sqlite3_close(db)
            return nil
        } catch let err as ChatDBOpenError {
            return err
        } catch {
            return .sqliteError(error.localizedDescription)
        }
    }

    public static func openReadOnlyChatDB(path: String) throws -> OpaquePointer {
        guard FileManager.default.fileExists(atPath: path) else {
            throw ChatDBOpenError.notFound(
                "Apple Messages database not found at \(path)."
            )
        }
        // Quick POSIX read check before SQLite open so EPERM/EACCES classifies cleanly as Full Disk Access.
        let probeFd = open(path, O_RDONLY)
        if probeFd < 0 {
            let errCode = errno
            if errCode == EPERM || errCode == EACCES {
                throw ChatDBOpenError.fullDiskAccessRequired(
                    "macOS Full Disk Access is required for Olympus Messages Sync to read ~/Library/Messages/chat.db."
                )
            }
            if errCode == ENOENT {
                throw ChatDBOpenError.notFound("Apple Messages database not found at \(path).")
            }
        } else {
            close(probeFd)
        }

        let db: OpaquePointer
        do {
            db = try openSQLiteReadOnly(path: path)
        } catch {
            let lower = error.localizedDescription.lowercased()
            if lower.contains("permission") || lower.contains("unable to open") || lower.contains("authorization") {
                throw ChatDBOpenError.fullDiskAccessRequired(
                    "macOS Full Disk Access is required for Olympus Messages Sync to read ~/Library/Messages/chat.db."
                )
            }
            throw ChatDBOpenError.sqliteError(error.localizedDescription)
        }

        var stmt: OpaquePointer?
        defer { sqlite3_finalize(stmt) }
        let rc = sqlite3_prepare_v2(db, "SELECT 1 FROM message LIMIT 1", -1, &stmt, nil)
        if rc != SQLITE_OK {
            let msg = sqliteErrorMessage(db)
            sqlite3_close(db)
            let lower = msg.lowercased()
            if rc == SQLITE_PERM || rc == SQLITE_AUTH || rc == SQLITE_CANTOPEN
                || lower.contains("permission") || lower.contains("unable to open") || lower.contains("authorization")
            {
                throw ChatDBOpenError.fullDiskAccessRequired(
                    "macOS Full Disk Access is required for Olympus Messages Sync to read ~/Library/Messages/chat.db."
                )
            }
            throw ChatDBOpenError.sqliteError(msg)
        }
        _ = sqlite3_step(stmt)
        return db
    }

    private static func openSQLiteReadOnly(path: String) throws -> OpaquePointer {
        let encoded = URL(fileURLWithPath: path).path.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? path
        let uri = "file:\(encoded)?mode=ro"
        var db: OpaquePointer?
        let flags = SQLITE_OPEN_READONLY | SQLITE_OPEN_URI | SQLITE_OPEN_NOMUTEX
        let rc = sqlite3_open_v2(uri, &db, flags, nil)
        if rc != SQLITE_OK {
            let msg = db.map { sqliteErrorMessage($0) } ?? "SQLite open failed (code \(rc))"
            if let db { sqlite3_close(db) }
            throw NSError(domain: "OlympusMessagesSync.SQLite", code: Int(rc), userInfo: [NSLocalizedDescriptionKey: msg])
        }
        guard let opened = db else {
            throw NSError(domain: "OlympusMessagesSync.SQLite", code: Int(SQLITE_CANTOPEN), userInfo: [NSLocalizedDescriptionKey: "SQLite returned null handle"])
        }
        sqlite3_busy_timeout(opened, 5_000)
        return opened
    }

    private static func sqliteErrorMessage(_ db: OpaquePointer) -> String {
        guard let cStr = sqlite3_errmsg(db) else { return "Unknown SQLite error" }
        return String(cString: cStr)
    }

    private static func tableColumns(_ db: OpaquePointer, table: String) -> Set<String> {
        var cols: Set<String> = []
        var stmt: OpaquePointer?
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_prepare_v2(db, "PRAGMA table_info(\(table))", -1, &stmt, nil) == SQLITE_OK else {
            return cols
        }
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let cName = sqlite3_column_text(stmt, 1) {
                cols.insert(String(cString: cName).lowercased())
            }
        }
        return cols
    }

    public static func readContacts(dirs: [String] = defaultContactsDirs()) -> [AppleContactRow] {
        var contacts: [AppleContactRow] = []
        var seenPaths: Set<String> = []

        for dir in dirs {
            guard let entries = try? FileManager.default.contentsOfDirectory(atPath: dir).sorted() else {
                continue
            }
            let dbFiles = entries.filter { $0 == "AddressBook-v22.abcddb" || $0.hasSuffix(".abcddb") }
            for fname in dbFiles {
                let fullPath = "\(dir)/\(fname)"
                guard !seenPaths.contains(fullPath) else { continue }
                seenPaths.insert(fullPath)
                guard let db = try? openSQLiteReadOnly(path: fullPath) else { continue }
                defer { sqlite3_close(db) }

                struct MutableContact {
                    let displayName: String
                    var phones: [String] = []
                    var emails: [String] = []
                }
                var byPk: [Int64: MutableContact] = [:]

                var recStmt: OpaquePointer?
                if sqlite3_prepare_v2(
                    db,
                    "SELECT Z_PK, ZFIRSTNAME, ZLASTNAME, ZNICKNAME, ZORGANIZATION FROM ZABCDRECORD",
                    -1,
                    &recStmt,
                    nil
                ) == SQLITE_OK {
                    while sqlite3_step(recStmt) == SQLITE_ROW {
                        let pk = sqlite3_column_int64(recStmt, 0)
                        let first = columnString(recStmt, 1)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                        let last = columnString(recStmt, 2)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                        let nick = columnString(recStmt, 3)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                        let org = columnString(recStmt, 4)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                        let full = [first, last].filter { !$0.isEmpty }.joined(separator: " ")
                        let name = !full.isEmpty ? full : (!nick.isEmpty ? nick : org)
                        if !name.isEmpty {
                            byPk[pk] = MutableContact(displayName: name)
                        }
                    }
                }
                sqlite3_finalize(recStmt)

                if byPk.isEmpty { continue }

                var phoneStmt: OpaquePointer?
                if sqlite3_prepare_v2(
                    db,
                    "SELECT ZOWNER, ZFULLNUMBER FROM ZABCDPHONENUMBER WHERE ZFULLNUMBER IS NOT NULL",
                    -1,
                    &phoneStmt,
                    nil
                ) == SQLITE_OK {
                    while sqlite3_step(phoneStmt) == SQLITE_ROW {
                        if sqlite3_column_type(phoneStmt, 0) == SQLITE_NULL { continue }
                        let owner = sqlite3_column_int64(phoneStmt, 0)
                        if let num = columnString(phoneStmt, 1)?.trimmingCharacters(in: .whitespacesAndNewlines),
                           !num.isEmpty
                        {
                            byPk[owner]?.phones.append(num)
                        }
                    }
                }
                sqlite3_finalize(phoneStmt)

                var emailStmt: OpaquePointer?
                if sqlite3_prepare_v2(
                    db,
                    "SELECT ZOWNER, ZADDRESSNORMALIZED FROM ZABCDEMAILADDRESS WHERE ZADDRESSNORMALIZED IS NOT NULL",
                    -1,
                    &emailStmt,
                    nil
                ) == SQLITE_OK {
                    while sqlite3_step(emailStmt) == SQLITE_ROW {
                        if sqlite3_column_type(emailStmt, 0) == SQLITE_NULL { continue }
                        let owner = sqlite3_column_int64(emailStmt, 0)
                        if let addr = columnString(emailStmt, 1)?.trimmingCharacters(in: .whitespacesAndNewlines),
                           !addr.isEmpty
                        {
                            byPk[owner]?.emails.append(addr)
                        }
                    }
                }
                sqlite3_finalize(emailStmt)

                for entry in byPk.values where !entry.phones.isEmpty || !entry.emails.isEmpty {
                    contacts.append(
                        AppleContactRow(
                            displayName: entry.displayName,
                            phones: entry.phones,
                            emails: entry.emails
                        )
                    )
                }
            }
        }
        return contacts
    }

    public static func readChats(_ db: OpaquePointer) -> [AppleChatRow] {
        let chatCols = tableColumns(db, table: "chat")
        let styleExpr = chatCols.contains("style") ? "c.style" : "0"

        var partsByChat: [Int64: [String]] = [:]
        var joinStmt: OpaquePointer?
        if sqlite3_prepare_v2(
            db,
            """
            SELECT chj.chat_id, h.id
            FROM chat_handle_join chj
            JOIN handle h ON h.ROWID = chj.handle_id
            WHERE h.id IS NOT NULL AND h.id != ''
            ORDER BY chj.chat_id ASC, h.ROWID ASC
            """,
            -1,
            &joinStmt,
            nil
        ) == SQLITE_OK {
            while sqlite3_step(joinStmt) == SQLITE_ROW {
                let chatId = sqlite3_column_int64(joinStmt, 0)
                if let handle = columnString(joinStmt, 1), !handle.isEmpty {
                    partsByChat[chatId, default: []].append(handle)
                }
            }
        }
        sqlite3_finalize(joinStmt)

        var chats: [AppleChatRow] = []
        var chatStmt: OpaquePointer?
        let sql = """
            SELECT c.ROWID, c.guid, c.display_name, \(styleExpr)
            FROM chat c
            WHERE c.guid IS NOT NULL AND c.guid != ''
            ORDER BY c.ROWID ASC
            """
        if sqlite3_prepare_v2(db, sql, -1, &chatStmt, nil) == SQLITE_OK {
            while sqlite3_step(chatStmt) == SQLITE_ROW {
                let rowid = sqlite3_column_int64(chatStmt, 0)
                guard let guid = columnString(chatStmt, 1), !guid.isEmpty else { continue }
                let displayName = columnString(chatStmt, 2)?.trimmingCharacters(in: .whitespacesAndNewlines)
                let style = Int(sqlite3_column_int(chatStmt, 3))
                var seen: Set<String> = []
                let participants = (partsByChat[rowid] ?? []).filter { seen.insert($0).inserted }
                let isGroup = style == NormalizationConstants.groupChatStyle
                    || participants.count > 1
                    || guid.contains(";+;")
                chats.append(
                    AppleChatRow(
                        chatGuid: guid,
                        displayName: (displayName?.isEmpty == false) ? displayName : nil,
                        isGroup: isGroup,
                        participants: participants
                    )
                )
            }
        }
        sqlite3_finalize(chatStmt)
        return chats
    }

    public static func readMessagesAfter(_ db: OpaquePointer, lastRowid: Int64, limit: Int) -> [AppleMessageRow] {
        let msgCols = tableColumns(db, table: "message")
        let attrExpr = msgCols.contains("attributedbody") ? "m.attributedBody" : "NULL"
        let replyExpr = msgCols.contains("thread_originator_guid") ? "m.thread_originator_guid" : "NULL"
        let assocExpr = msgCols.contains("associated_message_type") ? "m.associated_message_type" : "0"

        let sql = """
            SELECT
              m.ROWID,
              m.guid,
              c.guid AS chat_guid,
              m.text,
              \(attrExpr) AS attributed_body,
              h.id AS handle_id,
              m.is_from_me,
              m.date,
              \(replyExpr) AS reply_to_guid,
              \(assocExpr) AS associated_message_type
            FROM message m
            JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
            JOIN chat c ON c.ROWID = cmj.chat_id
            LEFT JOIN handle h ON h.ROWID = m.handle_id
            WHERE m.ROWID > ?
              AND m.guid IS NOT NULL AND m.guid != ''
              AND c.guid IS NOT NULL AND c.guid != ''
            ORDER BY m.ROWID ASC
            LIMIT ?
            """

        struct RawRow {
            let rowid: Int64
            let guid: String
            let chatGuid: String
            let text: String?
            let attributedBody: Data?
            let handle: String?
            let isFromMe: Bool
            let appleDate: Int64
            let replyToGuid: String?
            let assocType: Int
        }

        var rawRows: [RawRow] = []
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
            sqlite3_bind_int64(stmt, 1, lastRowid)
            sqlite3_bind_int(stmt, 2, Int32(limit))
            while sqlite3_step(stmt) == SQLITE_ROW {
                let rowid = sqlite3_column_int64(stmt, 0)
                guard let guid = columnString(stmt, 1),
                      let chatGuid = columnString(stmt, 2)
                else { continue }
                let text = columnString(stmt, 3)
                let attrData = columnData(stmt, 4)
                let handle = columnString(stmt, 5)
                let isFromMe = sqlite3_column_int(stmt, 6) != 0
                let appleDate = sqlite3_column_int64(stmt, 7)
                let replyTo = columnString(stmt, 8)
                let assocType = Int(sqlite3_column_int(stmt, 9))
                rawRows.append(
                    RawRow(
                        rowid: rowid,
                        guid: guid,
                        chatGuid: chatGuid,
                        text: text,
                        attributedBody: attrData,
                        handle: handle,
                        isFromMe: isFromMe,
                        appleDate: appleDate,
                        replyToGuid: (replyTo?.isEmpty == false) ? replyTo : nil,
                        assocType: assocType
                    )
                )
            }
        }
        sqlite3_finalize(stmt)

        var attByMsg: [Int64: (filename: String?, mime: String?)] = [:]
        if !rawRows.isEmpty {
            let placeholders = Array(repeating: "?", count: rawRows.count).joined(separator: ",")
            let attSql = """
                SELECT maj.message_id, a.transfer_name, a.filename, a.mime_type
                FROM message_attachment_join maj
                JOIN attachment a ON a.ROWID = maj.attachment_id
                WHERE maj.message_id IN (\(placeholders))
                ORDER BY maj.message_id ASC, a.ROWID ASC
                """
            var attStmt: OpaquePointer?
            if sqlite3_prepare_v2(db, attSql, -1, &attStmt, nil) == SQLITE_OK {
                for (index, row) in rawRows.enumerated() {
                    sqlite3_bind_int64(attStmt, Int32(index + 1), row.rowid)
                }
                while sqlite3_step(attStmt) == SQLITE_ROW {
                    let mid = sqlite3_column_int64(attStmt, 0)
                    if attByMsg[mid] != nil { continue }
                    let transferName = columnString(attStmt, 1)
                    let fullFilename = columnString(attStmt, 2)
                    let mime = columnString(attStmt, 3)
                    let fname: String?
                    if let transferName, !transferName.isEmpty {
                        fname = transferName
                    } else if let fullFilename, !fullFilename.isEmpty {
                        fname = URL(fileURLWithPath: fullFilename).lastPathComponent
                    } else {
                        fname = nil
                    }
                    attByMsg[mid] = (fname, (mime?.isEmpty == false) ? mime : nil)
                }
            }
            sqlite3_finalize(attStmt)
        }

        return rawRows.map { row in
            let att = attByMsg[row.rowid]
            return AppleMessageRow(
                rowid: row.rowid,
                guid: row.guid,
                chatGuid: row.chatGuid,
                text: row.text,
                attributedBody: row.attributedBody,
                handle: row.handle,
                isFromMe: row.isFromMe,
                appleDate: row.appleDate,
                replyToGuid: row.replyToGuid,
                associatedMessageType: row.assocType,
                attachmentFilename: att?.filename,
                attachmentMime: att?.mime
            )
        }
    }

    private static func columnString(_ stmt: OpaquePointer?, _ index: Int32) -> String? {
        guard sqlite3_column_type(stmt, index) != SQLITE_NULL,
              let ptr = sqlite3_column_text(stmt, index)
        else { return nil }
        return String(cString: ptr)
    }

    private static func columnData(_ stmt: OpaquePointer?, _ index: Int32) -> Data? {
        guard sqlite3_column_type(stmt, index) == SQLITE_BLOB,
              let ptr = sqlite3_column_blob(stmt, index)
        else { return nil }
        let len = Int(sqlite3_column_bytes(stmt, index))
        guard len > 0 else { return nil }
        return Data(bytes: ptr, count: len)
    }
}
