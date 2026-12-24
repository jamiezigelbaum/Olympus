import AppKit
import Foundation
import ImageIO
import Photos
import Security
import UniformTypeIdentifiers

let launchLabel = "ai.olympusplugin.photos-sync"
let keychainService = "ai.olympusplugin.photos-sync"
let keychainAccount = "olympus-ingest-token"

let homeDir = FileManager.default.homeDirectoryForCurrentUser
let stateDir = homeDir.appendingPathComponent(".local/state/olympus-photos-sync", isDirectory: true)
let configPath = stateDir.appendingPathComponent("config.json")
let cursorPath = stateDir.appendingPathComponent("cursor.json")
let lockPath = stateDir.appendingPathComponent("sync.lock")
let plistPath = homeDir.appendingPathComponent("Library/LaunchAgents/\(launchLabel).plist")
let logPath = homeDir.appendingPathComponent("Library/Logs/OlympusPhotosSync.log")

let maxBatchItems = 12
let maxBatchBytes = 750_000
let maxThumbBytes = 180_000

struct SyncConfig: Codable {
    var olympus_url: String
    var account_id: String
}

struct SyncCursor: Codable {
    var last_mod_ms: Int64?
    var last_id: String?
    var last_sync_ms: Int64?
}

func stderrPrint(_ msg: String) {
    FileHandle.standardError.write(Data((msg + "\n").utf8))
}

func jsonPrint(_ obj: Any) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys]),
       let str = String(data: data, encoding: .utf8) {
        print(str)
    }
}

func isLoopback(_ host: String?) -> Bool {
    guard let h = host?.lowercased() else { return false }
    return h == "127.0.0.1" || h == "localhost" || h == "::1"
}

func validateOlympusURL(_ raw: String) throws -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let url = URL(string: trimmed),
          let scheme = url.scheme?.lowercased(),
          (scheme == "http" || scheme == "https"),
          url.host != nil else {
        throw NSError(domain: "OlympusPhotosSync", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid Olympus URL: \(raw)"])
    }
    if scheme == "http" && !isLoopback(url.host) {
        throw NSError(domain: "OlympusPhotosSync", code: 2, userInfo: [NSLocalizedDescriptionKey: "Refusing plaintext HTTP for non-loopback Olympus URL (use https://)"])
    }
    return trimmed.hasSuffix("/") ? String(trimmed.dropLast()) : trimmed
}

func keychainSet(_ secret: String) throws {
    let data = Data(secret.utf8)
    let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: keychainService,
        kSecAttrAccount as String: keychainAccount,
    ]
    SecItemDelete(query as CFDictionary)
    var add = query
    add[kSecValueData as String] = data
    let status = SecItemAdd(add as CFDictionary, nil)
    guard status == errSecSuccess else {
        throw NSError(domain: NSOSStatusErrorDomain, code: Int(status), userInfo: [NSLocalizedDescriptionKey: "Keychain write failed (\(status))"])
    }
}

func keychainGet() -> String? {
    let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: keychainService,
        kSecAttrAccount as String: keychainAccount,
        kSecReturnData as String: true,
        kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    guard status == errSecSuccess, let data = item as? Data else { return nil }
    let str = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
    return (str?.isEmpty == false) ? str : nil
}

func keychainDelete() {
    let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: keychainService,
        kSecAttrAccount as String: keychainAccount,
    ]
    SecItemDelete(query as CFDictionary)
}

func ensureStateDir() throws {
    try FileManager.default.createDirectory(at: stateDir, withIntermediateDirectories: true)
}

func loadConfig() -> SyncConfig? {
    guard let data = try? Data(contentsOf: configPath) else { return nil }
    return try? JSONDecoder().decode(SyncConfig.self, from: data)
}

func saveConfig(_ cfg: SyncConfig) throws {
    try ensureStateDir()
    let enc = JSONEncoder()
    enc.outputFormatting = [.prettyPrinted, .sortedKeys]
    let data = try enc.encode(cfg)
    try data.write(to: configPath, options: .atomic)
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: configPath.path)
}

func loadCursor() -> SyncCursor {
    guard let data = try? Data(contentsOf: cursorPath),
          let cur = try? JSONDecoder().decode(SyncCursor.self, from: data) else {
        return SyncCursor()
    }
    return cur
}

func saveCursor(_ cur: SyncCursor) throws {
    try ensureStateDir()
    let enc = JSONEncoder()
    enc.outputFormatting = [.prettyPrinted, .sortedKeys]
    let data = try enc.encode(cur)
    try data.write(to: cursorPath, options: .atomic)
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: cursorPath.path)
}

func authStatusString(_ status: PHAuthorizationStatus) -> String {
    switch status {
    case .authorized: return "authorized"
    case .limited: return "limited"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "not_determined"
    @unknown default: return "unknown"
    }
}

func ensurePhotosAccess(interactive: Bool) -> PHAuthorizationStatus {
    let current = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    if current == .authorized || current == .limited {
        return current
    }
    if current == .notDetermined && interactive {
        let sem = DispatchSemaphore(value: 0)
        var resolved: PHAuthorizationStatus = current
        PHPhotoLibrary.requestAuthorization(for: .readWrite) { st in
            resolved = st
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 60)
        return resolved
    }
    return current
}

func encodeJPEG(_ image: NSImage, quality: CGFloat = 0.78) -> Data? {
    var rect = NSRect(origin: .zero, size: image.size)
    guard let cg = image.cgImage(forProposedRect: &rect, context: nil, hints: nil) else {
        return nil
    }
    let out = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else {
        return nil
    }
    let opts: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
    CGImageDestinationAddImage(dest, cg, opts as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { return nil }
    return out as Data
}

func renderThumbnailJPEG(for asset: PHAsset, manager: PHImageManager) -> Data? {
    let opts = PHImageRequestOptions()
    opts.deliveryMode = .highQualityFormat
    opts.resizeMode = .fast
    opts.isNetworkAccessAllowed = true
    opts.isSynchronous = true

    var result: Data?
    manager.requestImage(
        for: asset,
        targetSize: CGSize(width: 768, height: 768),
        contentMode: .aspectFit,
        options: opts
    ) { image, _ in
        guard let img = image else { return }
        if let jpg = encodeJPEG(img, quality: 0.78), jpg.count <= maxThumbBytes {
            result = jpg
        } else if let jpgLow = encodeJPEG(img, quality: 0.55), jpgLow.count <= maxThumbBytes {
            result = jpgLow
        }
    }
    return result
}

func classifyOrigin(asset: PHAsset, filename: String, uti: String) -> String {
    if asset.mediaSubtypes.contains(.photoScreenshot) {
        return "screenshot"
    }
    let lower = filename.lowercased()
    if lower.contains("screenshot") || lower.contains("screen shot") {
        return "screenshot"
    }
    if asset.mediaSubtypes.contains(.photoLive)
        || asset.mediaSubtypes.contains(.photoHDR)
        || asset.mediaSubtypes.contains(.photoPanorama)
        || asset.mediaSubtypes.contains(.photoDepthEffect)
        || asset.burstIdentifier != nil {
        return "camera_original"
    }
    let utiLower = uti.lowercased()
    if utiLower == "public.heic" || utiLower == "public.heif" || utiLower.contains("raw") {
        return "camera_original"
    }
    if lower.hasPrefix("img_") && (lower.hasSuffix(".heic") || lower.hasSuffix(".jpg") || lower.hasSuffix(".jpeg") || lower.hasSuffix(".dng")) {
        return "camera_original"
    }
    return "saved_image"
}

func pushBatch(olympusURL: String, accountId: String, token: String, batch: [String: Any]) throws -> [String: Any] {
    let payload: [String: Any] = [
        "account_id": accountId,
        "source": "apple-photos",
        "part": "photos",
        "batch": batch,
    ]
    let body = try JSONSerialization.data(withJSONObject: payload, options: [])
    let maxAttempts = 5
    var lastError: Error?
    for attempt in 1...maxAttempts {
        var req = URLRequest(url: URL(string: "\(olympusURL)/v1/ingest")!)
        req.httpMethod = "POST"
        req.httpBody = body
        req.timeoutInterval = 90
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")

        let sem = DispatchSemaphore(value: 0)
        var respData: Data?
        var respCode = 0
        var respErr: Error?
        URLSession.shared.dataTask(with: req) { data, response, err in
            respData = data
            respCode = (response as? HTTPURLResponse)?.statusCode ?? 0
            respErr = err
            sem.signal()
        }.resume()
        sem.wait()

        if let err = respErr {
            lastError = err
            if attempt < maxAttempts {
                Thread.sleep(forTimeInterval: Double(1 << attempt))
                continue
            }
            throw err
        }
        if (200..<300).contains(respCode), let data = respData {
            return (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        }
        let msg = respData.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        let err = NSError(domain: "OlympusPhotosSync", code: respCode, userInfo: [NSLocalizedDescriptionKey: "HTTP \(respCode): \(msg.prefix(400))"])
        lastError = err
        let retryable = respCode == 429 || respCode == 502 || respCode == 503 || respCode == 504 || respCode == 0
        if retryable && attempt < maxAttempts {
            Thread.sleep(forTimeInterval: Double(1 << attempt))
            continue
        }
        throw err
    }
    throw lastError ?? NSError(domain: "OlympusPhotosSync", code: 1, userInfo: [NSLocalizedDescriptionKey: "pushBatch failed"])
}

func parseArgs(_ args: [String]) -> (cmd: String, flags: [String: String], bools: Set<String>) {
    guard args.count >= 2 else { return ("help", [:], []) }
    let cmd = args[1]
    var flags: [String: String] = [:]
    var bools: Set<String> = []
    var i = 2
    while i < args.count {
        let a = args[i]
        if a.hasPrefix("--") {
            let key = String(a.dropFirst(2))
            if i + 1 < args.count && !args[i + 1].hasPrefix("--") {
                flags[key] = args[i + 1]
                i += 2
            } else {
                bools.insert(key)
                i += 1
            }
        } else {
            i += 1
        }
    }
    return (cmd, flags, bools)
}

func runLaunchctl(_ arguments: [String]) {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
    p.arguments = arguments
    try? p.run()
    p.waitUntilExit()
}

func cmdInstall(flags: [String: String], bools: Set<String>) -> Int32 {
    do {
        guard let rawURL = flags["url"], let accountId = flags["account-id"], !accountId.isEmpty else {
            stderrPrint("Usage: OlympusPhotosSync install --url <url> --account-id <id> --token-stdin [--no-launchagent] [--open-settings]")
            return 2
        }
        let url = try validateOlympusURL(rawURL)
        let token: String
        if bools.contains("token-stdin") {
            let raw = FileHandle.standardInput.readDataToEndOfFile()
            token = String(data: raw, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        } else {
            token = (flags["token"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard !token.isEmpty else {
            stderrPrint("ERROR: ingest token required (--token-stdin)")
            return 2
        }
        try keychainSet(token)
        try saveConfig(SyncConfig(olympus_url: url, account_id: accountId))

        if !bools.contains("no-launchagent") {
            let execPath = Bundle.main.executablePath ?? CommandLine.arguments[0]
            try FileManager.default.createDirectory(at: plistPath.deletingLastPathComponent(), withIntermediateDirectories: true)
            let plist = """
            <?xml version="1.0" encoding="UTF-8"?>
            <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
            <plist version="1.0">
            <dict>
              <key>Label</key>
              <string>\(launchLabel)</string>
              <key>LowPriorityIO</key>
              <true/>
              <key>ProcessType</key>
              <string>Background</string>
              <key>ProgramArguments</key>
              <array>
                <string>\(execPath)</string>
                <string>sync</string>
              </array>
              <key>StartInterval</key>
              <integer>3600</integer>
              <key>StandardOutPath</key>
              <string>\(logPath.path)</string>
              <key>StandardErrorPath</key>
              <string>\(logPath.path)</string>
            </dict>
            </plist>
            """
            try plist.write(to: plistPath, atomically: true, encoding: .utf8)
            let uid = String(getuid())
            runLaunchctl(["bootout", "gui/\(uid)", plistPath.path])
            runLaunchctl(["bootstrap", "gui/\(uid)", plistPath.path])
        }

        let auth = ensurePhotosAccess(interactive: true)
        if bools.contains("open-settings") && auth != .authorized && auth != .limited {
            if let settingsURL = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Photos") {
                NSWorkspace.shared.open(settingsURL)
            }
        }
        jsonPrint([
            "ok": true,
            "photos_authorization": authStatusString(auth),
            "config": configPath.path,
            "launchagent": bools.contains("no-launchagent") ? (NSNull() as Any) : plistPath.path,
        ])
        return 0
    } catch {
        stderrPrint("ERROR: \(error.localizedDescription)")
        return 1
    }
}

func cmdStatus() -> Int32 {
    let cfg = loadConfig()
    let cur = loadCursor()
    let auth = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    jsonPrint([
        "configured": cfg != nil,
        "olympus_url": cfg?.olympus_url ?? NSNull(),
        "account_id": cfg?.account_id ?? NSNull(),
        "has_ingest_token": keychainGet() != nil,
        "photos_authorization": authStatusString(auth),
        "launchagent_installed": FileManager.default.fileExists(atPath: plistPath.path),
        "last_mod_ms": cur.last_mod_ms ?? NSNull(),
        "last_sync_ms": cur.last_sync_ms ?? NSNull(),
    ])
    return 0
}

func cmdUninstall() -> Int32 {
    let uid = String(getuid())
    if FileManager.default.fileExists(atPath: plistPath.path) {
        runLaunchctl(["bootout", "gui/\(uid)", plistPath.path])
        try? FileManager.default.removeItem(at: plistPath)
    }
    keychainDelete()
    jsonPrint(["ok": true])
    return 0
}

func cmdSync(flags: [String: String], bools: Set<String>) -> Int32 {
    do {
        try ensureStateDir()
        let fd = open(lockPath.path, O_CREAT | O_RDWR, 0o600)
        if fd < 0 {
            stderrPrint("ERROR: cannot open lock file")
            return 1
        }
        defer { close(fd) }
        if flock(fd, LOCK_EX | LOCK_NB) != 0 {
            jsonPrint(["status": "locked", "message": "Another sync is already running"])
            return 0
        }

        let cfg = loadConfig()
        let rawURL = flags["url"] ?? cfg?.olympus_url ?? ""
        let accountId = (flags["account-id"] ?? cfg?.account_id ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawURL.isEmpty, !accountId.isEmpty else {
            stderrPrint("ERROR: not configured (run install first)")
            return 2
        }
        let olympusURL = try validateOlympusURL(rawURL)
        let token = ProcessInfo.processInfo.environment["OLYMPUS_INGEST_TOKEN"]?.trimmingCharacters(in: .whitespacesAndNewlines)
            ?? keychainGet()
            ?? ""
        guard !token.isEmpty else {
            stderrPrint("ERROR: Olympus ingest token not found in Keychain or OLYMPUS_INGEST_TOKEN")
            return 2
        }

        let auth = ensurePhotosAccess(interactive: bools.contains("interactive"))
        guard auth == .authorized || auth == .limited else {
            jsonPrint([
                "status": "needs_permission",
                "photos_authorization": authStatusString(auth),
                "message": "Grant Photos access to Olympus Photos Sync in System Settings -> Privacy & Security -> Photos.",
            ])
            return 0
        }

        let full = bools.contains("full")
        let dryCursor = bools.contains("dry-cursor")
        let noThumbs = bools.contains("no-thumbnails")
        let limit = flags["limit"].flatMap { Int($0) }
        var cur = full ? SyncCursor() : loadCursor()
        let lastModMs = cur.last_mod_ms

        // Collect user albums + membership map
        var folders: [[String: Any]] = []
        var assetAlbums: [String: (ids: [String], names: [String])] = [:]
        let albumFetch = PHAssetCollection.fetchAssetCollections(with: .album, subtype: .any, options: nil)
        albumFetch.enumerateObjects { col, _, _ in
            let aid = col.localIdentifier
            let title = col.localizedTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? aid
            let members = PHAsset.fetchAssets(in: col, options: nil)
            folders.append([
                "external_id": "album:\(aid)",
                "grouping_kind": "folder",
                "name": title.isEmpty ? aid : title,
                "metadata": [
                    "apple_photos_album_id": aid,
                    "asset_count": members.count,
                ],
            ])
            members.enumerateObjects { asset, _, _ in
                var entry = assetAlbums[asset.localIdentifier] ?? ([], [])
                entry.ids.append(aid)
                entry.names.append(title)
                assetAlbums[asset.localIdentifier] = entry
            }
        }

        let fetchOpts = PHFetchOptions()
        fetchOpts.sortDescriptors = [NSSortDescriptor(key: "modificationDate", ascending: true)]
        fetchOpts.includeHiddenAssets = false
        if let lm = lastModMs, lm > 0 {
            let cutoff = Date(timeIntervalSince1970: Double(lm) / 1000.0)
            fetchOpts.predicate = NSPredicate(format: "mediaType == %d AND modificationDate >= %@", PHAssetMediaType.image.rawValue, cutoff as NSDate)
        } else {
            fetchOpts.predicate = NSPredicate(format: "mediaType == %d", PHAssetMediaType.image.rawValue)
        }

        let assets = PHAsset.fetchAssets(with: fetchOpts)
        let manager = PHImageManager.default()
        let syncedAtMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        let isoFmt = ISO8601DateFormatter()
        isoFmt.formatOptions = [.withInternetDateTime]

        var bufItems: [[String: Any]] = []
        var bufBytes = 0
        var foldersSent = false
        var totalPushed = 0
        var totalCreated = 0
        var totalUpdated = 0
        var batchesSent = 0
        var maxModMs: Int64? = lastModMs
        var maxId = cur.last_id

        func flushBatch(done: Bool) throws {
            guard !bufItems.isEmpty else { return }
            var batch: [String: Any] = ["items": bufItems]
            if !foldersSent && !folders.isEmpty {
                batch["folders"] = folders
                foldersSent = true
            }
            if let mm = maxModMs {
                batch["cursor"] = ["last_mod_ms": mm]
            }
            if done {
                batch["done"] = true
            }
            let resp = try pushBatch(olympusURL: olympusURL, accountId: accountId, token: token, batch: batch)
            totalPushed += bufItems.count
            totalCreated += (resp["created"] as? Int) ?? 0
            totalUpdated += (resp["updated"] as? Int) ?? 0
            batchesSent += 1
            bufItems = []
            bufBytes = 0
            Thread.sleep(forTimeInterval: 0.15)
        }

        for idx in 0..<assets.count {
            if let lim = limit, totalPushed + bufItems.count >= lim {
                break
            }
            let asset = assets.object(at: idx)
            let aid = asset.localIdentifier
            let modMs = Int64(((asset.modificationDate ?? asset.creationDate) ?? Date()).timeIntervalSince1970 * 1000.0)
            if let lm = lastModMs, modMs == lm && cur.last_id == aid {
                continue
            }
            let createdMs: Int64? = asset.creationDate.map { Int64($0.timeIntervalSince1970 * 1000.0) }
            let resources = PHAssetResource.assetResources(for: asset)
            let primaryRes = resources.first(where: { $0.type == .photo }) ?? resources.first
            let filename = primaryRes?.originalFilename ?? "\(aid).jpg"
            let uti = primaryRes?.uniformTypeIdentifier ?? "public.jpeg"
            let isEdited = resources.contains(where: { $0.type == .adjustmentData || $0.type == .fullSizePhoto })
            let originKind = classifyOrigin(asset: asset, filename: filename, uti: uti)
            let originLabel = originKind == "camera_original" ? "Camera original" : (originKind == "screenshot" ? "Screenshot" : "Saved image")

            let alb = assetAlbums[aid]
            var lines = ["Photo: \(filename)", "Origin: \(originLabel)"]
            if let cDate = asset.creationDate {
                lines.append("Captured: \(isoFmt.string(from: cDate))")
            }
            if asset.pixelWidth > 0 && asset.pixelHeight > 0 {
                lines.append("Dimensions: \(asset.pixelWidth)x\(asset.pixelHeight)")
            }
            if let names = alb?.names, !names.isEmpty {
                lines.append("Albums: \(names.joined(separator: ", "))")
            }
            var flagsList: [String] = []
            if asset.isFavorite { flagsList.append("favorite") }
            if asset.isHidden { flagsList.append("hidden") }
            if isEdited { flagsList.append("edited") }
            if asset.mediaSubtypes.contains(.photoLive) { flagsList.append("live_photo") }
            if asset.mediaSubtypes.contains(.photoHDR) { flagsList.append("hdr") }
            if asset.mediaSubtypes.contains(.photoPanorama) { flagsList.append("panorama") }
            if asset.mediaSubtypes.contains(.photoDepthEffect) { flagsList.append("portrait") }
            if asset.burstIdentifier != nil { flagsList.append("burst") }
            if !flagsList.isEmpty {
                lines.append("Flags: \(flagsList.joined(separator: ", "))")
            }

            var meta: [String: Any] = [
                "apple_photos_id": aid,
                "origin_kind": originKind,
                "uti": uti,
                "width": asset.pixelWidth,
                "height": asset.pixelHeight,
            ]
            if let burst = asset.burstIdentifier { meta["burst_id"] = burst }
            if asset.mediaSubtypes.contains(.photoScreenshot) { meta["is_screenshot"] = true }
            if asset.isFavorite { meta["is_favorite"] = true }
            if isEdited { meta["is_edited"] = true }
            if asset.mediaSubtypes.contains(.photoLive) { meta["is_live_photo"] = true }

            var item: [String: Any] = [
                "part": "photos",
                "external_id": "apple-photos:\(aid)",
                "media_kind": "image",
                "title": filename,
                "body_text": lines.joined(separator: "\n"),
                "saved_at": modMs,
                "status": "live",
                "defer_media_extract": true,
                "metadata": meta,
            ]
            if let cMs = createdMs {
                item["authored_at"] = cMs
            }
            if let ids = alb?.ids, !ids.isEmpty {
                item["folder_external_ids"] = ids.map { "album:\($0)" }
            }
            if !noThumbs, let jpg = renderThumbnailJPEG(for: asset, manager: manager) {
                let safeName = aid.replacingOccurrences(of: "[^A-Za-z0-9_-]", with: "_", options: .regularExpression)
                item["attachment_ref"] = [
                    "inline_bytes_base64": jpg.base64EncodedString(),
                    "mime_type": "image/jpeg",
                    "filename": "\(safeName).jpg",
                    "size_bytes": jpg.count,
                ]
            }

            let itemSize = (try? JSONSerialization.data(withJSONObject: item).count) ?? 4096
            if !bufItems.isEmpty && (bufItems.count >= maxBatchItems || bufBytes + itemSize > maxBatchBytes) {
                try flushBatch(done: false)
                if !dryCursor {
                    cur = SyncCursor(last_mod_ms: maxModMs, last_id: maxId, last_sync_ms: syncedAtMs)
                    try saveCursor(cur)
                }
            }
            bufItems.append(item)
            bufBytes += itemSize
            if maxModMs == nil || modMs >= maxModMs! {
                maxModMs = modMs
                maxId = aid
            }
        }

        try flushBatch(done: limit == nil)
        if !dryCursor {
            cur = SyncCursor(last_mod_ms: maxModMs, last_id: maxId, last_sync_ms: syncedAtMs)
            try saveCursor(cur)
        }
        jsonPrint([
            "status": "ok",
            "library_candidates": assets.count,
            "pushed": totalPushed,
            "created": totalCreated,
            "updated": totalUpdated,
            "batches": batchesSent,
            "albums": folders.count,
        ])
        return 0
    } catch {
        stderrPrint("ERROR: \(error.localizedDescription)")
        return 1
    }
}

func cmdRequestPermission() -> Int32 {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.activate(ignoringOtherApps: true)
    let current = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    if current == .authorized || current == .limited {
        jsonPrint(["photos_authorization": authStatusString(current)])
        return 0
    }
    var resolved = current
    let done = DispatchGroup()
    done.enter()
    DispatchQueue.main.async {
        PHPhotoLibrary.requestAuthorization(for: .readWrite) { status in
            resolved = status
            done.leave()
            DispatchQueue.main.async {
                app.stop(nil)
                let ev = NSEvent.otherEvent(
                    with: .applicationDefined,
                    location: .zero,
                    modifierFlags: [],
                    timestamp: 0,
                    windowNumber: 0,
                    context: nil,
                    subtype: 0,
                    data1: 0,
                    data2: 0
                )
                if let ev = ev { app.postEvent(ev, atStart: true) }
            }
        }
    }
    app.run()
    jsonPrint(["photos_authorization": authStatusString(resolved)])
    return (resolved == .authorized || resolved == .limited) ? 0 : 1
}

let parsed = parseArgs(CommandLine.arguments)
let code: Int32
switch parsed.cmd {
case "install":
    code = cmdInstall(flags: parsed.flags, bools: parsed.bools)
case "sync":
    code = cmdSync(flags: parsed.flags, bools: parsed.bools)
case "status":
    code = cmdStatus()
case "uninstall":
    code = cmdUninstall()
case "request-permission", "help":
    if CommandLine.arguments.count == 1 || parsed.cmd == "request-permission" {
        code = cmdRequestPermission()
    } else {
        stderrPrint("Usage: OlympusPhotosSync <install|sync|status|uninstall|request-permission> [options]")
        code = 2
    }
default:
    stderrPrint("Usage: OlympusPhotosSync <install|sync|status|uninstall|request-permission> [options]")
    code = 2
}
exit(code)
