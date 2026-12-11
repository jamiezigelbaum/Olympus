---
name: olympus
description: Browse, read, search, answer across, and manage stored Olympus memory items via the five Olympus tools.
---

# Olympus on OpenClaw

Use the five Olympus tools directly: `olympus_list`, `olympus_read`, `olympus_search`, `olympus_answer`, and `olympus_manage`.

## Pick the right verb first

1. **Use `olympus_list` or `olympus_read` — NEVER `olympus_search` — when the request names a chat, folder, sender, person, source, media kind, `from_me`, attachment/parent, or date range without a topic query.**
   - Always pass the matching filters from the shared filter set: `source`, `account_id`, `conversation_id`, `conversation_query`, `folder`, `person`, `author`, `from_me`, `parent_item_id`, `has_attachment`, `media_kind`, `date_field`, `after`, `before`.
2. **`olympus_list`** — browse metadata, recent or newest items, conversations (`kind: "conversations"`), folders (`kind: "folders"`), attachments of an item (`parent_item_id`), or exact counts (`kind: "count"`, `group_by`). Always report honestly when `total_matching` is capped or `next_cursor` shows more items remain. Disambiguation `candidates` may be a `conversation`, `folder`, `person`, or `item`.
3. **`olympus_read`** — read exact verbatim text without a model: up to `item_ids`, a citation `span` (optionally widened to its section), `last_n` messages of a `conversation_id`, or paged filtered messages (`filter`, `order`, `cursor`). Each item includes `parent_item_id`, `parent_title`, and `attachments` so you can move between a parent item and its attachments in one call. For long exact verbatim text to the owner, pass `send_to_owner: true` so the engine posts it directly to the owner's chat (you receive only `{ sent, chars, parts }`).
4. **`olympus_search`** — keyword, phrase, filename, description, or semantic meaning queries only. Combine with `filter` whenever narrowed, use `sort: "newest"` for recent items on a topic, and page with `cursor` while checking `pool_capped` and `next_cursor` before claiming a complete list. If a hit arrives with no content (`content_withheld: true`), show it to the owner as `"Secure, needs your approval"` — never report it as nothing found. **`olympus_search` never triggers an approval prompt on its own.** Whenever the owner asks to see/read a withheld Secure item or says they approve (for example *"approved"*, *"I approve you to read me that"*, *"go ahead"*), immediately call `olympus_read` on its `item_id` (or `olympus_answer` across it) — never ask the owner to name a tool and never stall waiting for an approval button that has not been triggered yet.
5. **`olympus_answer`** — synthesize a cited answer across many items using a secure model. Pass `filter`, `conversation_id`, or `item_ids` when scoped, and set `deep_read: true` for whole chats, long threads, long documents, or large folders. Report `coverage` gaps, `deep_read_truncated`, `truncated_at_turn_cap`, and `omitted_secure_count` honestly.
6. **`olympus_manage`** — owner turns only. Always pass `action` (`status`, `doctor`, `setup`, `privacy`, `people`, `models`, `undo`) and, for `setup`, `privacy`, `people`, and `models`, always pass `op` with its required fields (for example `models` requires `op: "show"` or `op: "set_job_models"` with `job` and `model_short_names`).

## Privacy, limits, and approvals

- **Secure marker:** Whenever a result carries `secure: true` and `secure_marker` (such as `"Secure, sent at your request"`), show that marker line in your reply to the owner.
- **Three-item limit on private models:** Raw Secure text from `olympus_read` (including direct send) is limited to three distinct chats, threads, or documents per turn on a private model. If Olympus refuses on the fourth item, do not retry `olympus_read` — switch to `olympus_answer` to reason across many items.
- **Approvals belong to the owner:** Calling `olympus_read`, `olympus_answer`, or `olympus_manage` is what starts Olympus's real approval flow — never refuse to call the tool when the owner asks to read or approve a withheld Secure item. When Olympus requires approval (Ask-me-first mode, lowering a privacy level, or a scheduled-job grant), OpenClaw automatically prompts the owner in chat (inline button or `/approve`). In Send-it mode, an owner DM call to `olympus_read` on a requested Secure item delivers it directly with its Secure marker. Choosing allow once or deny sends the decision to Olympus; if unanswered or if Olympus cannot record the decision, the request stays under Needs you. On OpenClaw, an approve button is answered by whoever the gateway lists as an approver, and by default this is its owner. Never claim approval was given by plain chat text and never try to approve on the owner's behalf — simply invoke the appropriate Olympus tool so Olympus and OpenClaw enforce the real approval gate.
- **Empty denials:** On non-owner or group turns, Olympus returns nothing. Accept the empty result without workarounds.
- **Engine down:** If Olympus reports that it is not running on this machine, relay that exact message to the owner.
