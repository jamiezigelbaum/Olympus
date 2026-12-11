# Telegram Provider Notes (`telegram-reader`)

Provider notes for the Olympus 2.0 Telegram connector (`v2/connectors/telegram/`) wrapping the carried read-only Telethon MTProto helper (`scripts/telegram-telethon-reader.py`).

## 1. Telethon MTProto Spool Contract

- The helper is strictly read-only: it reads message history, live updates, and dialog metadata over MTProto and never sends, forwards, marks read, joins, leaves, or modifies contacts.
- The engine owns one private helper directory per account and passes it in `OLYMPUS_TELEGRAM_STATE_DIR`. The connector reaches helper files exclusively through `ctx.local` (Amendment 17), never via filesystem APIs or network calls.
- Completed hand-over batches live as non-dotfile `.jsonl` files under `spool/`. Both wrapped gateway envelopes (`{ schema_version, captured_at, conversation_id, message }`) and flat snake_case records are normalized. Malformed lines are counted in `items_skipped` and passed over without aborting the batch.
- Whole-file drain: `sync(ctx)` lists `spool` in byte order, emits normalized batches within `ctx.limits.PUSH_BATCH_MAX_ITEMS` with cursor `{ last_spool_file }`, and calls `ctx.local.remove(...)` on downloaded media inside `spool/` and then the `.jsonl` file only after `ctx.emit` commits.
- Local media attachments (voice notes, photos, videos, documents) are handed off via `attachment_ref.local_path` inside `spool/` (verified with `localRelInside`). Relative `media/...` paths from the carried reader are normalized to `spool/media/...`; any path escaping `spool/` is rejected. Voice notes without caption text emit `media_kind: 'audio'` and `body_text: null` for shared transcription.

## 2. Forum Topics (`parent_external_id`)

- Forum supergroups contain topic threads (`topic_id` / `parent_conversation_id`).
- The connector emits both the parent group conversation (`kind: 'group'`) and the topic conversation (`kind: 'topic'`, `parent_external_id` pointing to the parent group).
- When both the group title and topic title are present, the topic title is formatted verbatim as `"<Group> — <Topic>"` so a topic is findable by its own name or by its group name with it.

## 3. Hidden Link Expansion

- Telegram `MessageEntityTextUrl` entries (`entities` with `offset`, `length`, and `url`) use UTF-16 code-unit offsets matching JavaScript string indices.
- Each valid link entity whose URL is not already present in the message text is expanded inline beside its anchor word as `label (URL)`. Overlapping or out-of-range spans are ignored safely.

## 4. 52-Bit String User IDs and Sender Facts

- Telegram user, chat, and channel IDs reach 52 bits and are always kept as trimmed strings (`provider_id`), never coerced through lossy 32-bit integers.
- Each message emits `NormalizedSenderFact` with `is_from_me`, `provider_id` (`sender_id`), optional `handle` (`@sender_username`), contact/profile/raw display-name provenance, `reply_to_external_ids` (`<chatId>:<replyId>`), and `forwarded_from` (falling back to `FORWARDED_ORIGIN_UNKNOWN` for bare forwards).
- Edits target the original message `external_id` with `message_kind: 'edit'` (never `parent_external_id`); deletions emit `status: 'deleted'` and `body_text: null`.

## 5. Custom Session Lifecycle

- `auth.kind` is `'custom_session'`; `session.begin`, `complete`, `validate`, and `revoke` operate through `ctx.local.run('pair' | 'unlink')`, helper status files (`pairing-status.json`, `native-service-readiness.json`, `capture-status.json`, `qr.png`), and `ctx.sessionStore`.
- When an account is linked with no approved chat scope (`capture_scope` unset or `approved_chats: 0`), the connector reports `status: 'ok'` / `outcome: 'ok'` with `"No chats chosen"` rather than an error.
