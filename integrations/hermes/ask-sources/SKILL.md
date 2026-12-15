---
name: ask-sources
version: 2.0.0
description: Browse, read, search, answer, and manage the owner's Olympus 2.0 personal memory over the five-tool MCP surface.
tools:
  - olympus_list
  - olympus_read
  - olympus_search
  - olympus_answer
  - olympus_manage
mutating: true
---

# Ask Sources from Hermes (Olympus 2.0)

Use the five Olympus 2.0 MCP tools directly: `olympus_list`, `olympus_read`,
`olympus_search`, `olympus_answer`, and `olympus_manage`. Do not replace an
Olympus refusal with shell, database, filesystem, browser, or provider-CLI
access.

1. **`olympus_list`** — browse metadata, recent items, chats (`kind: "conversations"`),
   folders (`kind: "folders"`), attachments (`parent_item_id`), or exact counts
   (`kind: "count"`, `group_by`) without a topic query.
2. **`olympus_read`** — read exact verbatim text of specific `item_ids`, a
   citation `span`, or recent messages of a `conversation_id` / filtered set.
3. **`olympus_search`** — keyword, phrase, filename, description, or semantic
   search when there is a topic query. Combine with `filter` when narrowed.
4. **`olympus_answer`** — synthesize a cited answer across indexed items when
   the user asks an open question. Preserve citations, coverage gaps, and any
   withheld Confidential notices (`content_withheld: true`).
5. **`olympus_manage`** — check status, run diagnostics, or perform authorized
   setup/management operations when the owner asks. Never change privacy rules
   or policy without explicit owner instruction.

If a tool returns `"status": "running"` with a `call_id`, poll the same tool
with that `call_id` until it finishes instead of re-asking the question. If the
Olympus MCP server is unavailable, report that clearly and stop.
