# Olympus 2.0 User-Added Sources Kit (R31)

Any external executable — in TypeScript, Python, Go, Rust, or shell — can feed a new source into Olympus 2.0 without loading third-party code into the engine process.

## 1. Two ways to deliver items
1. **Scheduled runner (stdout JSON-lines):** Register a `UserSourceManifest` pointing to your executable (`createExternalConnector`). On each sync, Olympus sends one JSON line on `stdin` and reads normalized `NormalizedBatch` JSON lines from `stdout` (bounded by `USER_CONNECTOR_STALL_MS`).
2. **Push (`POST /v1/ingest`):** Post the same `NormalizedBatch` JSON directly to `http://127.0.0.1:18760/v1/ingest` with an ingest bearer token (ideal for cross-machine readers such as Mac Apple Messages).

## 2. Stdin envelope (engine → connector)
```json
{
  "account_id": "acct_...",
  "part_id": "default",
  "cursor": { "seen": {} },
  "access_token": "<short-lived token if auth is oauth2 or api_key>"
}
```
Tokens are never placed on `argv` or environment variables visible in `ps`.

## 3. Stdout JSON-lines (connector → engine)
Emit one `NormalizedBatch` JSON object per line:
```json
{
  "items": [
    {
      "external_id": "note-1.md",
      "media_kind": "document",
      "title": "Project Plan",
      "body_text": "# Project Plan\n...",
      "authored_at": 1700000000000,
      "saved_at": 1700000000000,
      "extract_status": "ready",
      "status": "live"
    }
  ],
  "cursor": { "seen": { "note-1.md": 1700000000000 } },
  "done": true
}
```
- **Idempotency:** Re-emitting the same `external_id` updates in place.
- **Tombstones:** Emit `"status": "deleted", "body_text": null, "tombstone_reason": "not_found"` when an item disappears.
- **Declarative sign-in:** Declare `auth: { kind: 'none' }`, `{ kind: 'api_key', ... }`, or `{ kind: 'oauth2', pkce: true, ... }` — the Olympus spine handles OAuth & refresh automatically.

## 4. Reference template & conformance check
See [`examples/markdown-user-connector.ts`](../examples/markdown-user-connector.ts) (< 90 LOC) and run `bun test packages/memory-core/test/external-runner.test.ts`.
