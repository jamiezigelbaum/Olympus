import Foundation
import Security

public protocol TokenStore: Sendable {
    func saveToken(_ token: String, accountId: String) throws
    func loadToken(accountId: String) throws -> String?
    func deleteToken(accountId: String) throws
}

public enum KeychainStoreError: Error, LocalizedError {
    case unexpectedStatus(OSStatus, String)
    case invalidData

    public var errorDescription: String? {
        switch self {
        case .unexpectedStatus(let status, let op):
            let msg = SecCopyErrorMessageString(status, nil) as String? ?? "OSStatus \(status)"
            return "macOS Keychain \(op) failed: \(msg) (\(status))"
        case .invalidData:
            return "macOS Keychain returned unreadable token data."
        }
    }
}

/// Stores the scoped Olympus `apple-messages` ingest token in the user's macOS login Keychain.
/// Never writes secrets to LaunchAgent plists, config files, or logs.
public final class MacOSKeychainTokenStore: TokenStore, @unchecked Sendable {
    public static let defaultService = "ai.olympusplugin.messages-sync"
    private let service: String

    public init(service: String = MacOSKeychainTokenStore.defaultService) {
        self.service = service
    }

    public func saveToken(_ token: String, accountId: String) throws {
        guard let data = token.data(using: .utf8) else {
            throw KeychainStoreError.invalidData
        }
        let baseQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: accountId,
        ]
        // Remove any existing item first so updated ACLs/attributes apply cleanly.
        let delStatus = SecItemDelete(baseQuery as CFDictionary)
        if delStatus != errSecSuccess && delStatus != errSecItemNotFound {
            throw KeychainStoreError.unexpectedStatus(delStatus, "delete")
        }

        var addQuery = baseQuery
        addQuery[kSecAttrLabel as String] = "Olympus Messages Sync Ingest Token"
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        addQuery[kSecValueData as String] = data

        let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
        guard addStatus == errSecSuccess else {
            throw KeychainStoreError.unexpectedStatus(addStatus, "add")
        }
    }

    public func loadToken(accountId: String) throws -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: accountId,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            return nil
        }
        guard status == errSecSuccess else {
            throw KeychainStoreError.unexpectedStatus(status, "read")
        }
        guard let data = result as? Data,
              let token = String(data: data, encoding: .utf8),
              !token.isEmpty
        else {
            throw KeychainStoreError.invalidData
        }
        return token
    }

    public func deleteToken(accountId: String) throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: accountId,
        ]
        let status = SecItemDelete(query as CFDictionary)
        if status != errSecSuccess && status != errSecItemNotFound {
            throw KeychainStoreError.unexpectedStatus(status, "delete")
        }
    }
}
