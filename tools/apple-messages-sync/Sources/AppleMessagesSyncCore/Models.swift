import Foundation

public struct AppleContactRow: Equatable, Sendable {
    public let displayName: String
    public let phones: [String]
    public let emails: [String]

    public init(displayName: String, phones: [String], emails: [String]) {
        self.displayName = displayName
        self.phones = phones
        self.emails = emails
    }
}

public struct AppleChatRow: Equatable, Sendable {
    public let chatGuid: String
    public let displayName: String?
    public let isGroup: Bool
    public let participants: [String]

    public init(chatGuid: String, displayName: String?, isGroup: Bool, participants: [String]) {
        self.chatGuid = chatGuid
        self.displayName = displayName
        self.isGroup = isGroup
        self.participants = participants
    }
}

public struct AppleMessageRow: Equatable, Sendable {
    public let rowid: Int64
    public let guid: String
    public let chatGuid: String
    public let text: String?
    public let attributedBody: Data?
    public let handle: String?
    public let isFromMe: Bool
    public let appleDate: Int64
    public let replyToGuid: String?
    public let associatedMessageType: Int
    public let attachmentFilename: String?
    public let attachmentMime: String?

    public init(
        rowid: Int64,
        guid: String,
        chatGuid: String,
        text: String?,
        attributedBody: Data? = nil,
        handle: String?,
        isFromMe: Bool,
        appleDate: Int64,
        replyToGuid: String? = nil,
        associatedMessageType: Int = 0,
        attachmentFilename: String? = nil,
        attachmentMime: String? = nil
    ) {
        self.rowid = rowid
        self.guid = guid
        self.chatGuid = chatGuid
        self.text = text
        self.attributedBody = attributedBody
        self.handle = handle
        self.isFromMe = isFromMe
        self.appleDate = appleDate
        self.replyToGuid = replyToGuid
        self.associatedMessageType = associatedMessageType
        self.attachmentFilename = attachmentFilename
        self.attachmentMime = attachmentMime
    }
}

// MARK: - Olympus /v1/ingest wire format

public struct NormalizedSenderIdentity: Codable, Equatable, Sendable {
    public let kind: String
    public let value_norm: String
    public let display_name: String
    public let name_source: String
}

public struct NormalizedSenderFact: Codable, Equatable, Sendable {
    public let is_from_me: Bool
    public let identities: [NormalizedSenderIdentity]
}

public struct NormalizedConversation: Codable, Equatable, Sendable {
    public let external_id: String
    public let kind: String
    public let title: String
    public let participants: [NormalizedSenderIdentity]
    public let roster_complete: Bool
    public let roster_synced_at: Int64
}

public struct NormalizedItem: Codable, Equatable, Sendable {
    public let part: String
    public let external_id: String
    public let conversation_external_id: String
    public let media_kind: String
    public let message_kind: String
    public let title: String?
    public let body_text: String
    public let authored_at: Int64
    public let saved_at: Int64
    public let sender: NormalizedSenderFact
    public let reply_to_external_ids: [String]?
    public let status: String
}

public struct NormalizedBatch: Codable, Equatable, Sendable {
    public let conversations: [NormalizedConversation]
    public let items: [NormalizedItem]
    public let cursor: [String: Int64]
    public let done: Bool
}

public struct IngestRequestBody: Codable, Sendable {
    public let account_id: String
    public let source: String
    public let part: String
    public let batch: NormalizedBatch
}

public struct IngestResponseBody: Codable, Sendable {
    public let accepted: Int?
    public let rejected: Int?
    public let error: String?

    public init(accepted: Int? = nil, rejected: Int? = nil, error: String? = nil) {
        self.accepted = accepted
        self.rejected = rejected
        self.error = error
    }
}

// MARK: - Local config & cursor state

public struct SyncConfig: Codable, Equatable, Sendable {
    public var url: String
    public var account_id: String
    public var interval_seconds: Int

    public init(url: String, accountId: String, intervalSeconds: Int = 120) {
        self.url = url
        self.account_id = accountId
        self.interval_seconds = intervalSeconds
    }
}

public struct SyncState: Codable, Equatable, Sendable {
    public var last_rowid: Int64
    public var roster_synced_at: Int64
    public var last_sync_at: Int64?
    public var last_heartbeat_at: Int64?
    public var last_status: String?
    public var last_error: String?
    public var items_pushed_total: Int64?

    public init(
        lastRowid: Int64 = 0,
        rosterSyncedAt: Int64 = 0,
        lastSyncAt: Int64? = nil,
        lastHeartbeatAt: Int64? = nil,
        lastStatus: String? = nil,
        lastError: String? = nil,
        itemsPushedTotal: Int64? = nil
    ) {
        self.last_rowid = lastRowid
        self.roster_synced_at = rosterSyncedAt
        self.last_sync_at = lastSyncAt
        self.last_heartbeat_at = lastHeartbeatAt
        self.last_status = lastStatus
        self.last_error = lastError
        self.items_pushed_total = itemsPushedTotal
    }
}

public struct SyncRunResult: Codable, Equatable, Sendable {
    public let status: String
    public let reason: String?
    public let message: String?
    public let batches: Int
    public let items_pushed: Int
    public let chats: Int
    public let last_rowid: Int64
    public let heartbeat_sent: Bool?

    public init(
        status: String,
        reason: String? = nil,
        message: String? = nil,
        batches: Int = 0,
        itemsPushed: Int = 0,
        chats: Int = 0,
        lastRowid: Int64 = 0,
        heartbeatSent: Bool? = nil
    ) {
        self.status = status
        self.reason = reason
        self.message = message
        self.batches = batches
        self.items_pushed = itemsPushed
        self.chats = chats
        self.last_rowid = lastRowid
        self.heartbeat_sent = heartbeatSent
    }
}
