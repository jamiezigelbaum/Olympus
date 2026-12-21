import Foundation

public enum NormalizationConstants {
    public static let batchSize = 400
    public static let maxParticipantsPerConversation = 500
    public static let appleEpochMs: Int64 = 978_307_200_000
    public static let nanoThreshold: Int64 = 1_000_000_000_000
    public static let nsPerMs: Int64 = 1_000_000
    public static let msPerSec: Int64 = 1_000
    public static let groupChatStyle = 43
    public static let rosterRefreshIntervalMs: Int64 = 86_400_000
    public static let heartbeatIntervalMs: Int64 = 600_000
}

public enum URLValidationError: Error, LocalizedError, Equatable {
    case invalidURL(String)
    case insecureRemoteURL(String)

    public var errorDescription: String? {
        switch self {
        case .invalidURL(let raw):
            return "Invalid Olympus engine URL: \(raw)"
        case .insecureRemoteURL(let raw):
            return "Refusing plaintext HTTP to non-local host: \(raw). Use https:// or http://127.0.0.1 / http://localhost."
        }
    }
}

/// Only permits HTTPS for remote hosts, or plaintext HTTP strictly for loopback (127.0.0.1, localhost, ::1).
public func validateEngineURL(_ raw: String) throws -> URL {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let comps = URLComponents(string: trimmed),
          let scheme = comps.scheme?.lowercased(),
          let host = comps.host?.lowercased(),
          !host.isEmpty,
          let url = comps.url
    else {
        throw URLValidationError.invalidURL(raw)
    }

    if scheme == "https" {
        return url
    }
    if scheme == "http" && (host == "127.0.0.1" || host == "localhost" || host == "::1") {
        return url
    }
    throw URLValidationError.insecureRemoteURL(raw)
}

public func appleDateToUnixMs(_ rawDate: Int64) -> Int64 {
    if rawDate <= 0 {
        return NormalizationConstants.appleEpochMs
    }
    if rawDate >= NormalizationConstants.nanoThreshold {
        return NormalizationConstants.appleEpochMs + (rawDate / NormalizationConstants.nsPerMs)
    }
    return NormalizationConstants.appleEpochMs + (rawDate * NormalizationConstants.msPerSec)
}

public func normalizeHandle(_ raw: String) -> (kind: String, value: String) {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.contains("@") {
        return ("email", trimmed.lowercased())
    }
    let plus = trimmed.hasPrefix("+") ? "+" : ""
    let digits = trimmed.unicodeScalars.filter { CharacterSet.decimalDigits.contains($0) }.map(String.init).joined()
    if !digits.isEmpty {
        return ("phone", "\(plus)\(digits)")
    }
    return ("phone", trimmed.lowercased())
}

/// Extracts plain UTF-8 text from macOS Sonoma/Sequoia NSAttributedString typedstream blobs
/// when `message.text` is NULL, matching `v2/connectors/apple-messages/src/normalize.ts`.
public func extractAttributedBodyText(_ data: Data?) -> String? {
    guard let data, !data.isEmpty else { return nil }
    let bytes = [UInt8](data)
    let marker: [UInt8] = Array("NSString".utf8)
    guard let markerIdx = findSubsequence(marker, in: bytes, from: 0) else {
        return nil
    }
    let searchStart = markerIdx + marker.count
    guard searchStart < bytes.count,
          let plusIdx = bytes[searchStart...].firstIndex(of: 0x2B)
    else {
        return nil
    }
    var pos = plusIdx + 1
    guard pos < bytes.count else { return nil }
    var length = Int(bytes[pos])
    pos += 1
    if length == 0x81 {
        guard pos + 2 <= bytes.count else { return nil }
        length = Int(bytes[pos]) | (Int(bytes[pos + 1]) << 8)
        pos += 2
    } else if length == 0x82 {
        guard pos + 4 <= bytes.count else { return nil }
        length = Int(bytes[pos])
            | (Int(bytes[pos + 1]) << 8)
            | (Int(bytes[pos + 2]) << 16)
            | (Int(bytes[pos + 3]) << 24)
        pos += 4
    }
    guard length > 0, pos + length <= bytes.count else { return nil }
    let slice = Data(bytes[pos ..< (pos + length)])
    let text = String(decoding: slice, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    return text.isEmpty ? nil : text
}

private func findSubsequence(_ needle: [UInt8], in haystack: [UInt8], from start: Int) -> Int? {
    guard !needle.isEmpty, haystack.count >= needle.count, start >= 0 else { return nil }
    let lastStart = haystack.count - needle.count
    guard start <= lastStart else { return nil }
    for i in start ... lastStart {
        var matched = true
        for j in 0 ..< needle.count {
            if haystack[i + j] != needle[j] {
                matched = false
                break
            }
        }
        if matched { return i }
    }
    return nil
}

public func buildContactsMap(_ contacts: [AppleContactRow]) -> [String: String] {
    var byHandle: [String: String] = [:]
    for contact in contacts {
        let name = contact.displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { continue }
        for phone in contact.phones {
            let norm = normalizeHandle(phone)
            byHandle[norm.value] = name
        }
        for email in contact.emails {
            let norm = normalizeHandle(email)
            byHandle[norm.value] = name
        }
    }
    return byHandle
}

public func buildNormalizedBatch(
    chats: [AppleChatRow],
    messages: [AppleMessageRow],
    contactsByHandle: [String: String],
    done: Bool,
    syncedAtMs: Int64
) -> NormalizedBatch {
    let conversations: [NormalizedConversation] = chats.map { chat in
        var participants: [NormalizedSenderIdentity] = []
        participants.reserveCapacity(min(chat.participants.count, NormalizationConstants.maxParticipantsPerConversation))
        for raw in chat.participants {
            let norm = normalizeHandle(raw)
            let knownName = contactsByHandle[norm.value]
            participants.append(
                NormalizedSenderIdentity(
                    kind: norm.kind,
                    value_norm: norm.value,
                    display_name: knownName ?? raw,
                    name_source: knownName != nil ? "contact" : "raw"
                )
            )
        }
        let fallbackTitle = participants
            .map(\.display_name)
            .filter { !$0.isEmpty }
            .joined(separator: ", ")
        let trimmedDisplay = chat.displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = (trimmedDisplay?.isEmpty == false)
            ? trimmedDisplay!
            : (fallbackTitle.isEmpty ? chat.chatGuid : fallbackTitle)
        let capped = participants.count > NormalizationConstants.maxParticipantsPerConversation
        let boundedParticipants = capped
            ? Array(participants.prefix(NormalizationConstants.maxParticipantsPerConversation))
            : participants
        return NormalizedConversation(
            external_id: chat.chatGuid,
            kind: chat.isGroup ? "group" : "dm",
            title: title,
            participants: boundedParticipants,
            roster_complete: !capped,
            roster_synced_at: syncedAtMs
        )
    }

    var maxRowid: Int64 = 0
    var items: [NormalizedItem] = []
    items.reserveCapacity(messages.count)

    for msg in messages {
        if msg.rowid > maxRowid {
            maxRowid = msg.rowid
        }
        let plainText = msg.text?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedText = (plainText?.isEmpty == false)
            ? plainText!
            : extractAttributedBodyText(msg.attributedBody)
        let attName = msg.attachmentFilename?.trimmingCharacters(in: .whitespacesAndNewlines)
        let nonEmptyAtt = (attName?.isEmpty == false) ? attName : nil
        if resolvedText == nil && nonEmptyAtt == nil {
            continue
        }
        let ts = appleDateToUnixMs(msg.appleDate)
        let isReaction = msg.associatedMessageType >= 2_000 && msg.associatedMessageType < 4_000
        var identities: [NormalizedSenderIdentity] = []
        if !msg.isFromMe, let rawHandle = msg.handle, !rawHandle.isEmpty {
            let norm = normalizeHandle(rawHandle)
            let knownName = contactsByHandle[norm.value]
            identities.append(
                NormalizedSenderIdentity(
                    kind: norm.kind,
                    value_norm: norm.value,
                    display_name: knownName ?? rawHandle,
                    name_source: knownName != nil ? "contact" : "raw"
                )
            )
        }
        let mime = msg.attachmentMime ?? ""
        let mediaKind: String
        if mime.hasPrefix("image/") {
            mediaKind = "image"
        } else if mime.hasPrefix("audio/") {
            mediaKind = "audio"
        } else if nonEmptyAtt != nil {
            mediaKind = "document"
        } else {
            mediaKind = "text"
        }
        let bodyText = resolvedText ?? "[Attachment: \(nonEmptyAtt!)]"
        let replyIds: [String]? = (msg.replyToGuid?.isEmpty == false) ? [msg.replyToGuid!] : nil
        items.append(
            NormalizedItem(
                part: "messages",
                external_id: msg.guid,
                conversation_external_id: msg.chatGuid,
                media_kind: mediaKind,
                message_kind: isReaction ? "reaction" : "message",
                title: nonEmptyAtt,
                body_text: bodyText,
                authored_at: ts,
                saved_at: ts,
                sender: NormalizedSenderFact(is_from_me: msg.isFromMe, identities: identities),
                reply_to_external_ids: replyIds,
                status: "live"
            )
        )
    }

    let cursor: [String: Int64] = maxRowid > 0 ? ["last_rowid": maxRowid] : [:]
    return NormalizedBatch(
        conversations: conversations,
        items: items,
        cursor: cursor,
        done: done
    )
}
