---
name: ask-olympus
description: Ask Olympus, the owner's private search over their own email, files, messages, notes and saved reading, whenever a question may be answered from their own records.
---

# Ask Olympus

Olympus is my private search over my own email, files, messages, notes, bookmarks and saved reading.

Use it whenever my question might be answered from my own records: what someone told me, what a document or contract says, or when something happened. If you are not sure, use it anyway. You do not need me to mention Olympus.

- Use `olympus_list` to browse recent items, chats, folders, attachments, or exact counts without a topic query.
- Use `olympus_read` to read exact verbatim text of known item IDs, a citation span, or recent messages from a named chat or filter.
- Use `olympus_search` for keyword, phrase, filename, or semantic search. If the first search misses, try once more with different words.
- Use `olympus_answer` when a question needs a synthesized, cited answer across multiple items. If it returns `status: "running"` with a `call_id`, poll `olympus_answer` with that `call_id` instead of asking again.
- Use `olympus_manage` only to check status/health or perform owner-requested management actions.

Answer only from what Olympus returns, with its citations, and say plainly what it could not find or what was withheld as Confidential. Do not guess past it or fill gaps from memory.
