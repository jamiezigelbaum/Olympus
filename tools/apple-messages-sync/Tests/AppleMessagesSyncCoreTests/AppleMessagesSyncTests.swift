import AppleMessagesSyncCore
import Foundation
import SQLite3
import XCTest

private final class RecordingIngestTransport: IngestTransport, @unchecked Sendable {
    var received: [(url: URL, token: String, payload: IngestRequestBody)] = []

    func postIngest(url: URL, token: String, payload: IngestRequestBody) async throws -> IngestResponseBody {
        received.append((url, token, payload))
        return IngestResponseBody(accepted: payload.batch.items.count, rejected: 0, error: nil)
    }
}

final class AppleMessagesSyncTests: XCTestCase {
    func testValidateEngineURL() throws {
        XCTAssertNoThrow(try validateEngineURL("https://sparta.tail5e5fdd.ts.net"))
        XCTAssertNoThrow(try validateEngineURL("http://127.0.0.1:41900"))
        XCTAssertNoThrow(try validateEngineURL("http://localhost:18760"))
        XCTAssertThrowsError(try validateEngineURL("http://sparta.tail5e5fdd.ts.net")) { err in
            XCTAssertEqual(err as? URLValidationError, .insecureRemoteURL("http://sparta.tail5e5fdd.ts.net"))
        }
        XCTAssertThrowsError(try validateEngineURL("ftp://example.com"))
    }

    func testExtractAttributedBodyTypedstream() {
        let msg = "Hello from Sonoma attributedBody 🚀"
        let utf8 = [UInt8](msg.utf8)
        var blob = [UInt8]("streamtyped".utf8)
        blob.append(contentsOf: "NSString".utf8)
        blob.append(0x01)
        blob.append(0x2B) // '+'
        blob.append(UInt8(utf8.count))
        blob.append(contentsOf: utf8)
        blob.append(contentsOf: [0x86, 0x84])
        XCTAssertEqual(extractAttributedBodyText(Data(blob)), msg)

        // Extended 0x81 2-byte length
        let longMsg = String(repeating: "A", count: 300)
        var longBlob = [UInt8]("NSString".utf8)
        longBlob.append(0x2B)
        longBlob.append(0x81)
        longBlob.append(UInt8(300 & 0xFF))
        longBlob.append(UInt8((300 >> 8) & 0xFF))
        longBlob.append(contentsOf: longMsg.utf8)
        XCTAssertEqual(extractAttributedBodyText(Data(longBlob)), longMsg)
    }

    func testEndToEndSyntheticChatDBAndIncrementalResume() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("olympus-ams-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let chatDB = tmpDir.appendingPathComponent("chat.db").path
        let contactsDir = tmpDir.appendingPathComponent("AddressBook", isDirectory: true)
        try FileManager.default.createDirectory(at: contactsDir, withIntermediateDirectories: true)
        let contactsDB = contactsDir.appendingPathComponent("AddressBook-v22.abcddb").path
        let stateDir = tmpDir.appendingPathComponent("state", isDirectory: true)

        try createSyntheticContactsDB(at: contactsDB)
        try createSyntheticChatDB(at: chatDB)

        let transport = RecordingIngestTransport()
        let engine = SyncEngine(transport: transport)
        let storage = SyncStoragePaths(baseDir: stateDir)
        let targetURL = try validateEngineURL("http://127.0.0.1:41900")

        let res1 = await engine.runOnce(
            options: SyncRunOptions(
                url: targetURL,
                accountId: "acct-test",
                token: "oly_test_secret_token",
                chatDBPath: chatDB,
                contactsDirs: [contactsDir.path],
                storage: storage,
                nowMs: { 1_790_000_000_000 }
            )
        )
        XCTAssertEqual(res1.status, "ok")
        XCTAssertEqual(res1.items_pushed, 3)
        XCTAssertEqual(res1.chats, 2)
        XCTAssertEqual(res1.last_rowid, 3)
        XCTAssertEqual(transport.received.count, 2) // 1 roster batch + 1 message batch

        let msgBatch = transport.received[1].payload.batch
        XCTAssertEqual(msgBatch.items.count, 3)
        XCTAssertEqual(msgBatch.items[0].body_text, "Hello group!")
        XCTAssertEqual(msgBatch.items[0].sender.identities.first?.display_name, "Alice Contact")
        XCTAssertEqual(msgBatch.items[0].sender.identities.first?.name_source, "contact")
        XCTAssertEqual(msgBatch.items[1].body_text, "Decoded from attributedBody")
        XCTAssertEqual(msgBatch.items[2].message_kind, "reaction")
        XCTAssertEqual(msgBatch.items[2].media_kind, "image")
        XCTAssertEqual(msgBatch.items[2].reply_to_external_ids, ["msg-1"])

        let groupConv = msgBatch.conversations.first { $0.external_id == "iMessage;+;chat-group-1" }
        XCTAssertEqual(groupConv?.kind, "group")
        XCTAssertEqual(groupConv?.roster_complete, true)
        XCTAssertEqual(groupConv?.participants.count, 2)

        // Second run with no new messages should push 0 batches (and not re-push rosters within 24h)
        let res2 = await engine.runOnce(
            options: SyncRunOptions(
                url: targetURL,
                accountId: "acct-test",
                token: "oly_test_secret_token",
                chatDBPath: chatDB,
                contactsDirs: [contactsDir.path],
                storage: storage,
                nowMs: { 1_790_000_120_000 }
            )
        )
        XCTAssertEqual(res2.status, "ok")
        XCTAssertEqual(res2.batches, 0)
        XCTAssertEqual(res2.items_pushed, 0)
        XCTAssertEqual(res2.last_rowid, 3)
        XCTAssertNil(res2.heartbeat_sent)
        XCTAssertEqual(transport.received.count, 2)

        // Third run after heartbeat interval (10 min) sends one empty heartbeat batch to refresh last_success_at
        let res3 = await engine.runOnce(
            options: SyncRunOptions(
                url: targetURL,
                accountId: "acct-test",
                token: "oly_test_secret_token",
                chatDBPath: chatDB,
                contactsDirs: [contactsDir.path],
                storage: storage,
                nowMs: { 1_790_000_720_000 }
            )
        )
        XCTAssertEqual(res3.status, "ok")
        XCTAssertEqual(res3.batches, 0)
        XCTAssertEqual(res3.items_pushed, 0)
        XCTAssertEqual(res3.last_rowid, 3)
        XCTAssertEqual(res3.heartbeat_sent, true)
        XCTAssertEqual(transport.received.count, 3)
        XCTAssertTrue(transport.received[2].payload.batch.items.isEmpty)
        XCTAssertTrue(transport.received[2].payload.batch.conversations.isEmpty)
        XCTAssertEqual(transport.received[2].payload.batch.cursor, ["last_rowid": 3])
        XCTAssertEqual(transport.received[2].payload.batch.done, true)

        // Fourth run 2 minutes later stays quiet (within heartbeat interval)
        let res4 = await engine.runOnce(
            options: SyncRunOptions(
                url: targetURL,
                accountId: "acct-test",
                token: "oly_test_secret_token",
                chatDBPath: chatDB,
                contactsDirs: [contactsDir.path],
                storage: storage,
                nowMs: { 1_790_000_840_000 }
            )
        )
        XCTAssertEqual(res4.status, "ok")
        XCTAssertNil(res4.heartbeat_sent)
        XCTAssertEqual(transport.received.count, 3)
    }

    func testLaunchAgentPlistContainsNoSecret() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("test-\(UUID().uuidString).plist")
        let mgr = LaunchAgentManager(plistURL: tmp)
        let data = try mgr.renderPlist(
            executablePath: "/Applications/Olympus Messages Sync.app/Contents/MacOS/OlympusMessagesSync",
            intervalSeconds: 120
        )
        let xml = String(data: data, encoding: .utf8) ?? ""
        XCTAssertTrue(xml.contains("ai.olympusplugin.messages-sync"))
        XCTAssertTrue(xml.contains("<integer>120</integer>"))
        XCTAssertFalse(xml.contains("oly_"))
        XCTAssertFalse(xml.contains("token"))
    }

    private func execSQL(_ db: OpaquePointer, _ sql: String) throws {
        var errMsg: UnsafeMutablePointer<CChar>?
        let rc = sqlite3_exec(db, sql, nil, nil, &errMsg)
        if rc != SQLITE_OK {
            let msg = errMsg.map { String(cString: $0) } ?? "SQLite error \(rc)"
            sqlite3_free(errMsg)
            throw NSError(domain: "TestSQL", code: Int(rc), userInfo: [NSLocalizedDescriptionKey: msg])
        }
    }

    private func createSyntheticContactsDB(at path: String) throws {
        var db: OpaquePointer?
        XCTAssertEqual(sqlite3_open(path, &db), SQLITE_OK)
        defer { sqlite3_close(db) }
        guard let db else { return }
        try execSQL(db, """
            CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME TEXT, ZLASTNAME TEXT, ZNICKNAME TEXT, ZORGANIZATION TEXT);
            CREATE TABLE ZABCDPHONENUMBER (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZFULLNUMBER TEXT);
            CREATE TABLE ZABCDEMAILADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZADDRESSNORMALIZED TEXT);
            INSERT INTO ZABCDRECORD VALUES (1, 'Alice', 'Contact', NULL, NULL);
            INSERT INTO ZABCDPHONENUMBER VALUES (1, 1, '+1 (555) 111-2222');
            INSERT INTO ZABCDEMAILADDRESS VALUES (1, 1, 'alice@example.com');
            """)
    }

    private func createSyntheticChatDB(at path: String) throws {
        var db: OpaquePointer?
        XCTAssertEqual(sqlite3_open(path, &db), SQLITE_OK)
        defer { sqlite3_close(db) }
        guard let db else { return }
        try execSQL(db, """
            CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
            CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, display_name TEXT, style INTEGER);
            CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
            CREATE TABLE message (
              ROWID INTEGER PRIMARY KEY,
              guid TEXT,
              text TEXT,
              attributedBody BLOB,
              handle_id INTEGER,
              is_from_me INTEGER,
              date INTEGER,
              thread_originator_guid TEXT,
              associated_message_type INTEGER
            );
            CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
            CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, transfer_name TEXT, filename TEXT, mime_type TEXT);
            CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);

            INSERT INTO handle VALUES (1, '+15551112222'), (2, 'bob@example.com');
            INSERT INTO chat VALUES (1, 'iMessage;+;chat-group-1', 'Project Crew', 43);
            INSERT INTO chat VALUES (2, 'iMessage;-;bob@example.com', NULL, 45);
            INSERT INTO chat_handle_join VALUES (1, 1), (1, 2), (2, 2);

            INSERT INTO message VALUES (1, 'msg-1', 'Hello group!', NULL, 1, 0, 750000000000000000, NULL, 0);
            INSERT INTO message VALUES (2, 'msg-2', NULL, NULL, 2, 0, 750000060000000000, NULL, 0);
            INSERT INTO message VALUES (3, 'msg-3', 'Liked an image', NULL, 0, 1, 750000120000000000, 'msg-1', 2000);
            INSERT INTO chat_message_join VALUES (1, 1), (1, 2), (1, 3);
            INSERT INTO attachment VALUES (1, 'photo.jpg', '~/Library/Messages/Attachments/photo.jpg', 'image/jpeg');
            INSERT INTO message_attachment_join VALUES (3, 1);
            """)

        // Populate attributedBody on row 2
        let text = "Decoded from attributedBody"
        let utf8 = [UInt8](text.utf8)
        var blob = [UInt8]("NSString".utf8)
        blob.append(0x2B)
        blob.append(UInt8(utf8.count))
        blob.append(contentsOf: utf8)

        var stmt: OpaquePointer?
        XCTAssertEqual(sqlite3_prepare_v2(db, "UPDATE message SET attributedBody = ? WHERE ROWID = 2", -1, &stmt, nil), SQLITE_OK)
        _ = blob.withUnsafeBytes { rawBuf in
            sqlite3_bind_blob(stmt, 1, rawBuf.baseAddress, Int32(rawBuf.count), unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        }
        XCTAssertEqual(sqlite3_step(stmt), SQLITE_DONE)
        sqlite3_finalize(stmt)
    }
}
