---
name: ask-sources
version: 0.1.0
description: Search Olympus source-index corpora through calling-assistant-safe source tools; email/Gmail, Dropbox, WhatsApp, Telegram, X/Twitter bookmarks, Drive, Readwise, indexed voice-note/audio transcripts, and unified private asks use source_answer unless the user needs locator cards from source_index_search or chat sender counts from source_index_status. Never use bash, raw databases, local files, or shell fallback for ordinary source questions.
triggers:
  - user asks the calling assistant to search across sources, source index, or unified search
  - user asks the calling assistant to search email, Gmail, WhatsApp, Telegram, X bookmarks, Readwise, Drive, Docs, Dropbox, or other Olympus-indexed sources
  - user asks to transcribe or give the transcript of a voice note, audio message, or recording from WhatsApp, Telegram, or another indexed source
  - user asks to rank, count, or compare posters or senders in an indexed chat
  - user asks about Twitter bookmarks, X bookmarks, saved/bookmarked tweets, or saved/bookmarked posts
  - task needs evidence from approved internal or public-safe source corpora
tools:
  - source_answer
  - source_index_search
  - source_item_read
  - source_deep_read
  - source_deep_read_status
  - source_index_status
mutating: false
---

# Ask Sources

Use this skill when the user wants the calling assistant to search
Olympus-indexed sources, including the owner's X/Twitter bookmarks and saved
posts.

Use the tier names Public, Personal, Private, and Secrets when explaining
results. Personal maps to `internal` (S1–S3); Private maps to `secure_local`
(S4). Existing IDs and tool flags such as `include_secure_local` keep their
spelling. In the schema-v1 tier keys of owner tier rules, `private` means
Personal and `secure` means Private; never substitute one for the other.

## Contract

Use Olympus source tools, not raw stores.

- `source_answer` is the default calling-assistant-facing path for answering from indexed
  sources. It returns bounded answer text, safe provenance, policy, and audit
  metadata.
- Use one unified `source_answer` call for ordinary source questions and
  leave `include_secure_local` unset. Olympus searches Private (secure-local)
  corpora by default whenever the sovereignty policy approves a private
  analyst (Argus: a local model or Venice Private) for them. Only Argus reads
  that evidence; you receive the Argus-derived answer plus citation labels
  (title, locator path or link, source, conversation, author),
  secret-scanned and released because item metadata defaults to Personal.
  You never receive Private source text. When the policy approves no private
  analyst, or it is down, Olympus leaves Private corpora out and says so in
  the coverage notes.
  Omit `corpus_id` so Olympus can search every eligible corpus in one pass.
- Name `corpus_id` or `corpus_ids` only to intentionally force-narrow because
  the user named a source, a prior result selected a source, or a diagnostic
  requires it. Every source (WhatsApp, Telegram, Email, Dropbox, Drive) is
  tiered per item across Personal (`internal.*`) and Private (`secure_local.*`),
  so a single chat or folder spans both tiers; when narrowing to one source,
  include both tiers or rely on Olympus's all-tier source expansion rather than
  assuming a chat or folder lives in only one tier.
  Do not infer Dropbox from legal, financial, medical, tax, or similar private
  subject matter; those topics can live in email, files, or protected messages.
- Olympus automatically transcribes voice notes and audio messages across
  indexed messaging and file sources (such as WhatsApp, Telegram, and audio
  files). When the user says "transcribe [person]'s audio/voice message" or
  asks for a transcript or exact wording of a voice note or recording, they
  want the indexed transcript rather than raw audio bytes:
  - When you need the exact verbatim transcript of a found Personal item, call
    `source_item_read` with its `selected_item` (following `nextPage` as
    needed).
  - If `source_item_read` returns `not_personal` (it is Private) or you are
    locating the voice note from scratch, call `source_answer` (passing
    `selected_items: [item]` once identified, and asking for the full verbatim
    transcript) so Argus returns it directly — never refuse or stall just
    because an item is Private.
  - Only ask the user to forward audio if Olympus confirms no transcript exists
    or the audio is untranscribed.
- Preserve the user's temporal and recency cues verbatim in
  `source_answer(question)` — phrases like "last 5", "last few days",
  "newest", "most recent", "latest", or "today" activate Olympus's recency
  ordering and recency seats. Never strip them into a bare topic query (such
  as rewriting "list my last 5 AI bookmarks" into "AI bookmarks").
- For follow-up questions about a person or chat already identified in the
  previous turn (for example "Where is she staying?", "What was my reply?", or
  "Summarize my last audio message to her"), carry forward the person's name in
  the question and pass the `conversation_id` from the prior turn's
  `source_answer.evidence` (or `source_index_search` hit) so retrieval stays
  anchored to that conversation across both Personal and Private messages.
- Treat `source_answer.answer` as answer-ready. When it directly answers the
  user's question, pass through the answer and its citations cleanly — do not
  add boilerplate "Coverage is incomplete" disclaimers or recite routine audit
  counts (`retrieval_degradations`, `unclassified_items`, `corpus_readability`,
  or keyword-preparation status) when the question was answered. Mention
  coverage gaps only when the answer came up empty or clearly incomplete, a
  directly relevant matched file could not be read, a requested source timed
  out or was unavailable, or the user specifically asks about coverage.
- Never tell the user a document was "only partially readable" or "unreadable"
  when Olympus reports `deep_read_refused: "read_in_part"` or says the quick
  pass checked excerpts only. Those documents are fully indexed; the quick pass
  only fitted top-matching excerpts into one prompt. If key figures are still
  missing from a specific long document (for example a multi-page tax return or
  lab report), start `source_deep_read` on that document (passing its entry from
  `source_answer.evidence` or a `source_index_search` hit's `selected_item` with
  `whole: "item"`), then call `source_deep_read_status` with `id` and
  `wait_seconds: 60` (and `timeoutMs: 120000`). The private model reads the full
  document locally and returns only the small bounded, secret-scanned `answer`
  and `citations` once `state` is `"done"` — zero raw document text is exposed.
  If it is still reading after 60s, either wait one more round or report its
  progress and estimate.
- When a broad multi-year or multi-record question (such as "each of the last
  five years") comes back with some years answered and others missing, do not
  stop at "no usable figure found" when the missing records likely exist in an
  indexed source: issue targeted sequential follow-up `source_answer` calls
  (one at a time, e.g. for each missing year or narrowed to the relevant source
  once identified) before concluding a year is absent.
- When the result carries `follow_up` (`question`, `options[].label`,
  `options[].narrow`), the first search was weak. Give what was found, ask the
  user `follow_up.question` with the option labels, and on their pick call
  `source_answer` again with the same question and that option's `narrow`,
  unchanged and with no other scope filter. Ask it once: a narrowed answer
  never carries another follow-up.
- `source_answer.audit.self_heal` reports automatic local repair for incomplete
  source text. If `outcome` is `in_progress`, tell the user Olympus found the
  document but part of it is missing from the local index and is re-ingesting it
  now, retry `source_answer` after `retry_after_ms`, then deliver the answer
  from the retry. Do not ask the user for permission to retry this bounded
  repair.
- Scanned low-confidence Dropbox PDFs can improve after the scheduled local VLM
  PDF re-extraction lane (`qa_raster_ocr_vlm_escalation` -> `local_vlm_pdf`).
  If an answer looks OCR-garbled, say that plainly and note that the scheduled
  escalation lane exists. Do not trigger extraction jobs yourself.
- When composing the visible response, attribute source-backed claims clearly
  using the real source details from `source_answer.evidence` (sender + date,
  email subject, document title, or clickable link when available). Never leave
  orphan numbered footnote markers like `[1]`, `[2, 4]`, or `[7]` in the
  visible reply when the user cannot see what each number points to; strip raw
  bracket numbers unless you include a matching numbered source list with real
  titles, links, or sender/date details.
- Do not use `bash`, shell commands, local files, raw databases, session logs,
  workspace memory, web search, or web browsing to answer ordinary source
  questions or to rediscover how source tools work. If the user asks what
  sources say, call the Olympus source tools directly.
After a search, read a long hit with `source_item_read` before answering from it, passing its `selected_item` and following `nextPage` as needed.
For a Private hit, ask `source_answer` with `selected_items` instead.
When the answer needs a whole long document or a long stretch of a chat (a topic discussed over many messages, days or years), start `source_deep_read` with the question and either an entry from `source_answer.evidence` or a search hit's `selected_item` (`whole: "item"` for that document, or `whole: "conversation"` for its whole group or channel, with `after`/`before` to narrow years). The owner's private model reads all of it locally (zero raw document text is exposed) and saves it in Olympus Private answers; call `source_deep_read_status` with `id` and `wait_seconds: 60` (and `timeoutMs: 120000`) to collect the small bounded, secret-scanned `answer` and `citations` once `state` is `"done"`. For long chats or reads still running, show the user the job's `choiceSummary` as is (both estimates: every message, or only the days that mention the question, and which one runs) and progress. If they want the other read, start again with `read: "all"` or `read: "relevant_days"`. A relevant-days answer says how much it left unread; offer the full read when that matters. Don't start one for a question a search already answers.
If the read says `reading_on_demand`, Olympus only had the file's name and is reading it now; read again after `etaSeconds`. `on_demand_capped` means this item's on-demand reads are used up; say so.

- `source_index_search` is for safe result cards, locator lookups, and
  diagnostics. It must not return secure-local source text. Internal X
  connector-store bookmark results return bounded bookmark passages, links,
  and post/save timestamps (`authored_at` for when the post was published and
  `updated_at` for when it was saved/updated).
- When the user asks for a Dropbox file path, Finder link, Dropbox link, or
  "where is this file?", the calling assistant must call `source_index_search` with
  `include_locators: true`.
- Folder locators are unsupported. Do not route a folder request through
  `include_locators: true`; explain that locator release currently covers
  Dropbox files only and ask for a file when that would satisfy the request.
- For slow or private `source_answer` calls that may route through local models,
  secure-local corpora, or multi-source Analyst synthesis, set
  `timeoutMs: 600000`. This is an OpenClaw tool-call watchdog budget, not a
  worker routing knob, and lets Olympus return its normal audited result instead
  of being cut off by the generic 90-second dynamic-tool default. Olympus also
  raises its private-lane request budget to match it.
- Issue `source_answer` calls one at a time. Never run two `source_answer`
  calls concurrently, and never fan a question out into parallel per-corpus
  calls: the local analyst is a single-lane model, so concurrent calls queue
  behind each other and the later ones time out or fail with worker errors
  for no real reason. Wait for each answer before issuing the next. Slow is
  acceptable; a lost answer is not.
- Set `include_secure_local: false` only when the user asks to keep Private
  material out of an answer. Set `include_secure_local: true` only to insist on
  Private material, for example to request release approval for a bulk
  request: a bulk-shaped request ("export all...") that does not opt in
  answers without Private corpora and says so, and an explicit opt-in keeps
  the bulk release approval gate.
- `source_index_status` is for aggregate/source readiness checks. It is not a
  source browser. For an ordinary/internal chat whose exact conversation id is
  known, it can also return content-free sender counts with
  `include_sender_aggregation: true`, `corpus_id`, `account`, and
  `conversation_id`. Treat `ranking: approximate` or partial coverage as a
  required qualification, and never describe `providerTraversal:
  not_asserted` as provider-complete history.
Do not use shell, `sqlite3`, raw files, local database paths, provider CLIs,
Xanthos, Dropbox CLI, local mirror probing, OpenClaw `exec`, web search, web
browsing, or ad hoc scripts as fallback search paths in ordinary calling-assistant
sessions. If the Olympus source tools are unavailable, fail clearly and say the
source-search lane is unavailable.

## Telegram

Telegram, like every source, is tiered per message by content: no chat is
Private as a whole. Messages judged Personal live in
`internal.telegram.messages`, and the calling assistant may search and answer
from that corpus when OPSEC allows. Messages judged Private (and every message
of a chat the owner marked always Private) are secure-local and are never
searched through a calling-assistant-visible raw packet or database path. If
a question appears to target private material (an accountant, a lawyer, a
Secret Chat, credentials, health, money), use unified `source_answer` with
`include_secure_local: true`. Do not pin Telegram unless the user specifically
asked for Telegram or a prior result selected a Telegram item.

Good calling-assistant request shape:

- use `source_answer`
- set `corpus_id` to `internal.telegram.messages` when the user is clearly
  asking about ordinary approved Telegram content
- set `include_internal` to true
- leave `include_secure_local` unset; Private corpora are searched when the
  runtime policy approves a private analyst for them
- leave `max_results` unset for broad questions ("what do I have about X?"):
  the answer is built from a budgeted pack of up to 24 passages across every
  matching source, and the answer reports per-source match counts. Set a
  smaller `max_results` only for a narrow lookup

For a request to rank the most prolific posters in one ordinary/internal
Telegram chat:

1. Resolve the exact chat through the normal safe search path if needed.
2. Call `source_index_status` with `corpus_id: internal.telegram.messages`, the
   declared Telegram `account`, exact `conversation_id`,
   `include_sender_aggregation: true`, and a bounded `max_senders`.
3. Report the ranking and its coverage marker exactly. The population is active
   indexed items; provider-wide traversal is not asserted.
4. For profiles or thematic analysis, call `source_answer` once per selected
   stable `sender_id`, carrying the same `conversation_id`. The normal evidence,
   provenance, citation, and release controls still apply.

## Email

For email, Gmail, Google Mail, mail threads, senders, inbox commitments, or
private correspondence, use `source_answer`. There is no separate email tool;
do not switch to raw Gmail/browser/shell tools for ordinary source questions.

Good private email-capable request shape:

- tool: `source_answer`
- omit `corpus_id` for the first private ask unless the user explicitly says
  "only email"
- `include_secure_local: true` when private email may be relevant
- `include_secure_local_content: true` for bounded derivative answers
- `include_internal: true`
- use `timeoutMs: 600000` for slow private/local reasoning

Only pin `corpus_id: secure_local.email.private` when the user deliberately
wants email-only search or when a prior selected item came from that corpus.

## X Bookmarks

For Twitter/X bookmarks, saved tweets, saved posts, or "I bookmarked/saved
something on Twitter/X", use the Olympus `internal.x.bookmarks` source-index
corpus first. Do not use `xurl`, raw X/Twitter API calls, public web search, or
a signed-in browser as the primary path for personal bookmark search.

Good calling-assistant request shape:

- use `source_answer` when the user wants an answer or synthesis
- set `corpus_id` to `internal.x.bookmarks`
- set `include_internal` to true
- leave `include_internal_content` true when the user asks the calling assistant to reason
  from, summarize, or answer using bookmark contents. X bookmarks are
  `S1`/`internal`, so the calling assistant may receive bounded bookmark passages, author
  signals, post links, post/save timestamps, and folder names.
- use `source_index_search` with `corpus_id: internal.x.bookmarks` when the
  user wants result cards, bookmark passages, provenance, folder signals,
  or diagnostics
- leave `retrieval_mode` unset for the normal answer path; Olympus runs
  hybrid retrieval when the corpus has current embeddings and keyword
  otherwise. Set `retrieval_mode: keyword` or `hybrid` only
  when deliberately forcing a diagnostic path. Do not set `retrieval_mode:
  hybrid` just because a query is broad or conceptual.

`xurl` is for public X post reads/searches or explicit account actions, not for
the current private bookmark corpus. A natural-language request such as "what TV
shows have I saved in my X bookmarks?" is a source-index request, not an X API
request. Do not enrich bookmark candidates with `xurl read` in the same answer;
use the source-index evidence directly (including any returned links and
saved/updated timestamps). Only use `xurl read` after the user explicitly asks
to inspect a specific public X URL or post ID they provide. If the source-index
lane is stale or incomplete, say that the indexed X
bookmark corpus is partial and needs the browser-authenticated collector; do not
start an OAuth2 `xurl` flow, silently replace it with public X search, or present
guesses as bookmarks.

## Query Behavior

Keep source queries narrow and evidence-oriented:

- prefer concrete terms, names, URLs, or phrases from the user's question
- include `authored_after` / `authored_before` time bounds only when the user
  gives an explicit date range or timeframe (for example "today", "this week",
  "in October"); do not invent a tight date cutoff for vague words like
  "recent" or "latest"
- target a corpus when the user names the source or when narrowing from a prior
  source result
- avoid expanding a simple search into unrelated corpora unless the user asked
  for unified search

## Dropbox Locators

For Dropbox, default `source_index_search` returns safe result cards without
paths or links. When the user explicitly asks for a file's full path, Finder
link, Dropbox link, where a file lives, or where to look for that file, call
`source_index_search` with:

- `corpus_id: secure_local.dropbox.files`
- `include_locators: true`

This release supports file locators only. Folder locators are unsupported; do
not send `include_locators: true` for a folder-only request.

Dropbox account and scope fields are easy to confuse:

- omit `account` for broad Dropbox search, or use `account: personal` only when
  deliberately narrowing to the indexed personal Dropbox account
- never use `account: dropbox.primary`, `account: dropbox.personal`, or any
  other credential handle as the account value
- `approved_scope_key` is a folder/root scope, for example
  `dropbox.personal:/1 Projects`, `dropbox.personal:/2 Areas`, or
  `dropbox.personal:/3 Resources`
- if a Dropbox status or search call reports zero files for a named account or
  scope, retry once without that account/scope filter before saying the Dropbox
  index is empty

When the user names a broad Dropbox area such as Health, Projects, Areas, or
Resources, use the matching approved scope when it is obvious. For example,
health material is normally under `approved_scope_key:
dropbox.personal:/2 Areas`. If the area is uncertain, omit the scope for the
first search and use locator paths from the results to narrow follow-up calls.

Locator results are metadata only. They may include `locator.display_path`,
`locator.parent_display_path`, Dropbox web URLs, and Finder file URLs when the
runtime has a configured local Dropbox root. Do not use shell, `sqlite3`,
OpenClaw exec, Xanthos filesystem probes, local Dropbox mirrors, or provider
CLIs to recover Dropbox paths in ordinary calling-assistant sessions.

Dropbox can contain medical, financial, credential, legal, and similarly
private content, but private subject matter is not a Dropbox routing rule. Use
Dropbox-specific calls when the user asks for files, file paths, file locators,
or a prior result is a Dropbox item. A folder-only locator request is
unsupported. For broad private questions, start with
unified `source_answer` and `include_secure_local: true` so Private email,
Dropbox files and Telegram messages can all be considered. Olympus should release only an
OPSEC-scanned bounded derivative answer with citations and gaps. It still must
not return source packets, database rows, provider cursors, OAuth material, raw
secure-local file text, or secret values.

A bounded secure-local question is itself approval to extract the minimum
necessary derivative answer unless the request is bulk, export-like, or
unusually broad. Examples that should go straight to `source_answer`:

- "What were my average tax payments over the last five years?"
- "Analyze my recent labs and tell me the important numbers."
- "Summarize the key terms in this legal document."
- "What changed between my last two reports?"

Examples that should ask for confirmation before releasing because they may
expose a large amount of S4 content:

- "Copy all of my lab reports into a markdown file."
- "Dump every transaction from the last five years."
- "Show the assistant all messages with my lawyer."

For explicitly Dropbox/file secure-local answer extraction, prefer a natural
bounded `source_answer` request:

- `corpus_id: secure_local.dropbox.files` only when Dropbox/files are the
  intended source
- `timeoutMs: 600000` so OpenClaw does not abort the tool call at the generic
  90-second dynamic-tool default while local/private retrieval or the Analyst
  is still working
- leave `retrieval_mode` unset for adaptive retrieval. Force `keyword` for
  exact/date/file/value diagnostics, or force `hybrid` for semantic-recall
  diagnostics when local semantic artifacts are known to be healthy. Do not set
  `hybrid` for the normal first pass.
- `include_secure_local: true`
- `include_secure_local_content: true`
- leave `analyst_provider` unset for the normal first pass so the configured
  secure pool selects an equal member from recent health/latency, or follows
  the deployment's explicit order; constrain to `venice` only when the owner
  explicitly asks for Venice or names a Venice model

Use `account: personal` and `approved_scope_key` only to deliberately narrow the
search when the scope is obvious or when a broad call misses evidence. Health
material is normally under `approved_scope_key: dropbox.personal:/2 Areas`, but
the calling assistant should not treat that value as a required magic phrase for every
secure-local answer. Missing scope by itself is not proof that Dropbox,
extraction, or indexing is down.

If an explicitly Dropbox file question comes back email-flavored or appears to
ignore the file corpus, check `audit.skipped_corpora`. A skipped
`secure_local.dropbox.files` corpus usually means the request did not include
the secure-local flags or the active policy lane did not permit secure-local
content.

When the owner asks to use Venice, set `analyst_provider: venice`; when the owner names
any Venice model, set `analyst_model` to that exact model id. Venice is an
equal first-class secure-pool member when the active sovereignty policy includes
it. Packaged `local-first` explicitly orders local before Venice,
`local-only` contains local only, and `private-cloud-only` contains Venice only.
An `e2ee-*` secure-answer model is typed-refused until local key handling
exists. Do not set implementation-specific analyst provider overrides just to
make ordinary secure-local answers work; the default path should let the pool
choose.

For medical/lab value extraction, use a broad evidence query that includes the
value family, document type, and likely source terms, such as `testosterone labs
blood test hormone panel`. If locator search finds likely Dropbox files but a
scoped `source_answer` call returns no answer, retry once with the same approved
scope and a broader query built from the locator titles and medical terms before
reporting that extracted content is unavailable.

For broad "recent labs" questions, if `source_answer` reports only metadata or
an insufficient cited answer, recover through the source tools before giving up:
call `source_index_search` on `secure_local.dropbox.files`, identify the most
recent comprehensive lab-looking files from safe titles, then call
`source_answer` again with a concrete query built from those titles and the
requested biomarker terms. Do not switch to shell, local files, raw databases,
or memory. If the concrete title-derived answer still cannot extract cited
values, report the extraction gap.

Dropbox photos and videos are metadata-first in the public package. The public
source tools cannot queue media extraction. If the owner asks to process a
particular photo, image folder, or video, report that limitation and preserve
the safe locators returned by `source_index_search`; do not invent or call an
administrative ingestion tool. Do not send PNGs, HEICs, photo folders, or
ordinary saved media through the Venice E2EE document-reasoning path.

Dropbox book libraries are also metadata-first by default. Folders such as
Books, Ebooks, Kindle, Calibre Library, and Audiobooks should tell the calling assistant that
the owner has a folder/library of books, not trigger broad full-text/RAG extraction
of every book. Ebook files and PDFs under those explicit book-library folders
stay inventory-level unless the owner explicitly asks Olympus to process a specific
book or folder through a deliberate lane.

For broad or compound source synthesis that can fit in one evidence budget, make
one broad `source_answer` call instead of splitting the request by source,
biomarker, category, or sub-question. If the relevant corpora are obvious, pass
them together in `corpus_ids` so Olympus avoids all-corpus fanout. For example,
a labs plus Telegram request can target `secure_local.dropbox.files` and
`internal.telegram.messages` in one call with a concise query containing the
requested values and exact Telegram phrase. Stop once you have enough cited
bounded evidence to answer the user's actual question. Do not fan out into unbounded follow-up calls. If one broad source call times out or returns an
explicit extraction gap for the asked value, retry once with a narrower
selected-item or title-derived query, then synthesize from successful source
results and report the remaining gap.

If the owner says the content should stay out of the calling assistant, or asks through an Argus
channel, use the secure-local/Argus path instead and do not set
`include_secure_local_content`.

## Private-tier Examples (`secure_local`)

Unified private ask across Private email, Dropbox files and Telegram messages:

- tool: `source_answer`
- `question: "What happened with the Lexidy credit?"`
- omit `corpus_id`
- `include_secure_local: true`
- `include_secure_local_content: true`
- `include_internal: true`
- `timeoutMs: 600000`

Bounded answer from an explicitly Dropbox file question:

- tool: `source_answer`
- `corpus_id: secure_local.dropbox.files`
- `question: "What were my average tax payments over the past five years?"`
- `include_secure_local: true`
- `include_secure_local_content: true`

Internal Telegram synthesis:

- tool: `source_answer`
- `corpus_id: internal.telegram.messages`
- `question: "What themes came up in the Happy Fourth group about ApoB and inflammation?"`
- `chat_scope: "Happy Fourth"` when the owner names a Telegram group. Use the
  human group title/name so Olympus can resolve it against indexed Telegram
  conversation metadata.
- `include_internal: true`
- if a prior `source_index_search` identified the approved group by title,
  carry its safe `chat_scope` or `conversation_id` into `source_answer` so the
  answer uses the same conversation evidence
- do not infer `conversation_id` from a search hit that merely mentions a group
  name. A message in Idea Files that says "ClawRyderz" is not proof that the
  conversation is the ClawRyderz group.

Locator-first, then answer:

1. Use `source_index_search` with `include_locators: true` when the owner asks where
   a file is.
2. Use `source_answer` for the follow-up analysis. If the search result exposes
   `hit.selected_item`, pass that object in `selected_items` so Olympus answers
   from that item only. Passing the whole hit is also acceptable when it carries
   `selected_item`; older safe hits that carry only legacy `sourceItem`
   metadata are also accepted when `corpus_id` is set on the answer request.
   Do not copy source text, snippets, packets, database rows, cursors, or file
   paths into `selected_items`.
3. If no safe selected-item handle is available, include the file title and
   relevant terms in the query and report any extraction gap.

## Failure Behavior

If a source tool fails:

- explain which Olympus tool failed
- do not try a raw local database or shell fallback
- suggest a status check through `source_index_status`
- preserve trust-domain boundaries in the explanation
