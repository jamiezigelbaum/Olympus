// Store contract (Plan 3.1, 3.2, R8, R9, R10, R15, P10, P17, P21).
// Interfaces only. Implemented by lane L1 (`memory-core/src/store/`).

import type { Limits } from '../limits.ts';
import type {
  LinkReasonCode,
  Account,
  AccountStatus,
  Change,
  ChangeActor,
  Chunk,
  Conversation,
  CountBucket,
  DisambiguationCandidate,
  Folder,
  Identity,
  ItemFilter,
  ListGroupBy,
  OwnerRule,
  OwnerRuleKind,
  OwnerRuleTargetKind,
  PeopleExclusion,
  Person,
  ReadScope,
  Spending,
  WorkFailure,
  WorkStage,
} from '../types.ts';
import type { SecretScreen } from './secret-screen.ts';
import type {
  ApplyFolderMembersInput,
  ApplyFolderMembersResult,
  AccountHealthPatch,
  ApplyOwnerRuleChangeResult,
  IdentityKey,
  ImportSettledItemInput,
  ImportedItemInspection,
  ImportedItemKey,
  ItemLevelReason,
  ItemAttachmentInfo,
  JoinPeopleResult,
  NextPendingWorkOptions,
  OwnerRuleChange,
  OwnerRuleChangeCheck,
  PendingWorkItem,
  RecordChangeInput,
  RecordExtractResultInput,
  RecordJudgeVerdictInput,
  RecordJudgeVerdictResult,
  RecordSpendingInput,
  RecordWorkFailureInput,
  ReplaceChunksInput,
  ReplaceChunksResult,
  RescreenItemResult,
  ScopedEdge,
  ScopedItem,
  StoreChunkWindow,
  StoreCoverageStats,
  StoreFtsQuery,
  StoreFtsResult,
  StoreListConversationsQuery,
  StoreListConversationsResult,
  StoreListFoldersQuery,
  StoreListFoldersResult,
  StoreListItemsQuery,
  StoreListItemsResult,
  StoreSearchCount,
  StoreSearchCountQuery,
  StoreTitleQuery,
  StoreTitleResult,
  StoreVectorQuery,
  StoreVectorResult,
  UpsertAccountInput,
  UpsertConversationInput,
  UpsertFolderInput,
  UpsertIdentityInput,
  UpsertItemInput,
  UpsertItemResult,
  ImportSettledItemResult,
  UpsertOwnerRuleInput,
  UpsertPersonInput,
} from './store-types.ts';

export type * from './store-types.ts';

/** What a Secret purge or release still owes the journal file and disk (L0 Amendments 16, 18, 32). */
export interface StoreJournalState {
  /**
   * null: no file in the data folder holds text that a purge removed, and `originals_owed` and
   * `media_owed` are both 0. Otherwise the time (epoch ms) since which a clear of the journal file,
   * owed originals or owed media files has been owed.
   */
  readonly clear_owed_since: number | null;
  /** Local originals a purge or a release still owes the disk. 0 when none. */
  readonly originals_owed: number;
  /** Media-cache files the store still owes the disk (L0 Amendment 32). 0 when none. */
  readonly media_owed: number;
}

export interface Store {
  // Lifecycle
  close(): Promise<void>;
  /**
   * Journal clear (L0 Amendment 16):
   * - A write that makes an item Secret removes its text from every table and index
   *   inside the write transaction. From the commit no read returns it. This never waits.
   * - The old bytes may still be in the database file and in the journal file until one checkpoint
   *   has run to its end. The store records that a clear is owed in
   *   the same transaction, truncates the journal in one function that reads the checkpoint's own
   *   answer, and counts the clear as done only when that answer says the checkpoint was not
   *   blocked and the journal is empty.
   * - The store tries the clear after the write that owes it (waiting as any write waits), after
   *   every later write while it is owed (without waiting), when a store is opened for writing, at
   *   `close()`, and in this method (waiting). A read-only store never tries; this method then
   *   only reports.
   * - The database writes the journal's debt at every end of an item's text (L0 Amendment 42): the
   *   row becomes Secret, the row becomes removed, and a row is deleted.
   * - This method returns what is still owed. It never throws for a blocked clear.
   * - The store's own reads are single statements run to their end, so inside one engine a clear
   *   follows its write within the longest single read. Only a program outside the engine can keep
   *   it owed.
   *
   * Item originals and disk debt (L0 Amendment 18):
   * - An item's original lives exactly as long as its text may. The one function that removes an
   *   item's text for good (it becomes Secret by any road: the screen in an item write, the screen
   *   in `recordExtractResult`, `rescreenItem`, an owner rule; or the item's row is removed) also
   *   clears its `original` in the same transaction. A write with `original: null` does the same
   *   for that item.
   * - The database writes the debt. When a cleared original was `local`, a row naming the account
   *   and the item is written in that same transaction by the database itself (as the journal's
   *   debt is), not by a caller that remembers to.
   * - One function pays it, at the journal's moments. The function that settles the journal also
   *   removes each owed file, `accountOriginalPath(dataDir, account, item)`, and nothing else on
   *   disk: a regular file is unlinked, a missing file counts as paid, anything else there (a
   *   directory, a link) stays owed. It runs wherever the journal's clear runs, and
   *   `settleJournal()` reports what is left in `originals_owed`. `clear_owed_since` is null only
   *   when the journal is clear and `originals_owed` is 0. A file that cannot be removed never
   *   throws and never blocks a write.
   * - Removal and a new original cannot cross. The removal happens while the store holds its
   *   write lock. A write that gives an item a `local` original cancels what was owed for that
   *   item in the same transaction. A new file is put in place only by `placeOriginal`, under
   *   that same lock, after the write that names it has committed; no lane writes, renames or
   *   creates anything under an account's originals folder (L0 Amendment 37).
   * - No scoped read returns `original`. `nextPendingWork('extract')` is the one place it comes
   *   out.
   * - A late extract result for an item that is Secret stores no text: a case of the rule below,
   *   "A Secret item is final" (L0 Amendment 42).
   *
   * Media files and disk debt (L0 Amendment 32, Amendment 18's twin):
   * - The database writes the debt. When a chunk that names a `media_sha256` is deleted or stops
   *   naming it, by any road (a purge, a chunk replacement, a removal, a chat join, an account's
   *   removal), and no other chunk names that hash, a row naming the hash is written in that same
   *   transaction by the database itself, not by a caller that remembers to. A chunk write that
   *   names a hash cancels what is owed for it in the same transaction.
   * - One function pays it, at the journal's moments. The function that settles the journal also
   *   walks the owed hashes in pages and removes `mediaCachePath(dataDir, sha256)` and nothing
   *   else: a regular file is unlinked, a missing file counts as paid, anything else there stays
   *   owed, with the same check of every path component as for originals. It never throws for a
   *   file it cannot remove and never blocks a write. A read-only store reports and removes
   *   nothing. `settleJournal()` reports what is left in `media_owed`.
   * - No result returns media hashes, and no lane deletes a media file. A media file is put in
   *   place only by the store, under its write lock, after reading that a committed chunk names
   *   its hash. The method arrives with Milestone 2's photo work; until then nothing puts a file
   *   in the media cache (L0 Amendment 37).
   */
  settleJournal(): Promise<StoreJournalState>;
  /**
   * Puts an item's kept original in place (L0 Amendment 37). In one step under the store's write
   * lock, with no wait inside (the settle function's lock), it reads the item's committed row:
   * - If the row holds a `local` original, the regular file at `helper_rel` under that item's
   *   account's helper folder is moved to `accountOriginalPath(dataDir, account, item)` by one
   *   rename: `placed`.
   * - If the row holds no `local` original (Secret, removed, or its original cleared since),
   *   nothing moves: `not_wanted`. The file stays in the hand-over, the connector's to take away.
   * - The source missing and a regular file already at the destination is `placed` (a replay).
   * - Anything else is `failed` and changes nothing: a missing source with no destination, a
   *   link or a directory at either end, a path that fails the layout walk
   *   (`memory-core/src/layout-walk.ts`, the one walk), a rename the system refuses, an absolute
   *   `helper_rel` or one with an empty, `.` or `..` part. Never throws for a file, never blocks a
   *   write, never copies: one rename or nothing.
   */
  placeOriginal(input: {
    readonly item_id: string;
    readonly helper_rel: string;
  }): Promise<'placed' | 'not_wanted' | 'failed'>;

  // One write transaction entered by these typed methods (Plan 3.2, R8, freeze review A,
  // L0 Amendments 4, 5 & 7). See `UpsertItemInput` for the edit-write, parts-only, and
  // hand-set level survival guarantees (Amendment 7).
  // Parent-child guarantees (store and queue lanes):
  // 1. Missing parent refused (Amendment 5): in `upsertItem` and `importSettledItem`, a child whose
  //    `parent_item_id` is not already in the store is refused (rejected) and never written without
  //    its parent. The spine orders each ingest batch parent-first; a child that still has no parent
  //    in the store is a failed item, counted, never a silent orphan.
  // 2. Metadata inheritance and following (Amendments 4 & 5): when a child has no conversation
  //    (`conversation_id`), sender (`sender_identity_id`, `is_from_me`, `item_people` sender rows),
  //    recipients (`item_people` recipient rows), folders (`folder_ids`), or dates (`authored_at`,
  //    `saved_at`, `saved_at_estimated`) of its own, the Store fills those missing values from its
  //    parent inside the same write transaction so any filter finding an email also finds its
  //    attachments. `recordExtractResult` preserves inherited metadata when body text arrives later.
  //    Furthermore, a child's folders and conversation follow its parent's for as long as the child
  //    has none of its own: when a later write changes the parent's folders or conversation, those
  //    children update in the same transaction and owner rules are applied to them again (e.g., an
  //    email moved under a Secure label raises its PDF attachment in the same transaction).
  // 3. Privacy level and parent item rules (Amendments 4 & 5): a child is always screened and judged
  //    on its own content — it never inherits its parent's judged level or an owner click lowering
  //    its parent — while owner rules matching its inherited folders/conversation and any item rule
  //    naming its parent (upward only; see `upsertOwnerRule` / `deleteOwnerRule`) apply in the same
  //    transaction.
  //
  // A Secret item is final (L0 Amendment 42, ruling A):
  // - An item that is Secret stays Secret. Nothing in Milestone 1 takes an item out of Secret: no
  //   write, no rule change, no lifted or undone rule, no join, no change of folder, no import.
  // - An item write to a Secret item writes nothing. `upsertItem` (an edit included),
  //   `recordExtractResult` and `importSettledItem` on an item that is Secret return at once with
  //   the row's receipt as stored: level Secret, the stored source of the level, every other field
  //   false or null. `replaceChunks`, `recordJudgeVerdict` and `rescreenItem` answer
  //   `applied: false`. The screen is not run and no rule is read. Nothing the write carries
  //   reaches a statement, so nothing of it reaches the database file or the journal.
  // - What an ended row keeps (Secret or removed) is one list: what recognises the item and where it
  //   sits (its id and keys, its references to other rows, its dates, its kinds, its status, its
  //   level and where the level came from). Nothing anyone outside wrote: no title, no metadata
  //   value, no text, no error, no model name, no hash of its text, no original. Every table with a
  //   column that references an item is on one of two lists: rows that go when the item ends, and
  //   rows that stay because they hold only ids. A set statement over many items may move the ids
  //   of an ended row; it never gives it anything from the first list.
  upsertItem(input: UpsertItemInput): Promise<UpsertItemResult>;
  recordJudgeVerdict(input: RecordJudgeVerdictInput): Promise<RecordJudgeVerdictResult>;
  recordExtractResult(input: RecordExtractResultInput): Promise<UpsertItemResult>;
  /**
   * Rule 3: callable only under `tools/migrate-v1/` (and tests/conformance).
   * What holds after an import, for every settled level and source under every set of rules in
   * place (L0 Amendment 58):
   * - The stored level and source are what the resolver answers. The import is not an exception
   *   to the resolver guarantee.
   * - The stored level is at or above the settled level (plan P15): no item ends below its v1
   *   level.
   * - A level that was his own decision in v1 (`manual`, `owner_rule`) is decided by a rule after
   *   the import: `explainItemLevel` names one, at or above that level.
   * The only thing the import adds to make these true is one rule on the item itself
   * (`target_kind: 'item'`, `rule_kind: 'tier'`) at the settled level, with origin `migrator`,
   * written in the same transaction, and only when one of them would fail without it. A settled
   * judge's verdict goes in as the judge's verdict. Nothing else: no other resolver input.
   * A rule on an item is one row: where a rule on the item that already holds the level is in
   * place, the import adds nothing; a later `upsertOwnerRule` on the item changes that same row
   * and the store works the level out again.
   * `kept_by_rule` says when the import wrote the rule, and why (`ImportKeptByRule`).
   */
  importSettledItem(input: ImportSettledItemInput): Promise<ImportSettledItemResult>;
  /**
   * Rule 3: callable only under `tools/migrate-v1/` (and tests/conformance), as `importSettledItem`
   * (L0 Amendment 47 part 2). The mover checks what it wrote without reading it.
   * One entry for each key, in the order given: `null` when the store holds no row for the key,
   * otherwise what the row holds. It answers for every level and status, Secret and removed
   * included, and returns no string except ids. More keys than `STORE_PAGE_ROWS` are refused
   * (`RangeError`) before anything is read.
   */
  inspectImportedItems(
    keys: readonly ImportedItemKey[],
  ): Promise<readonly (ImportedItemInspection | null)[]>;
  replaceChunks(input: ReplaceChunksInput): Promise<ReplaceChunksResult>;
  /**
   * Re-runs the Store's in-transaction secret screen on an existing item's stored title, body, and metadata.
   * On a hit, promotes the item to Secret (`tier_source: 'secret_screen'`), masks title/metadata, clears
   * `body_text`, and purges chunks, FTS rows, and chunk embeddings from the tables and the indexes
   * (`purged_derived: true`); the bytes in the database file and the journal file follow by the
   * rules above.
   * On a clean result, preserves existing `tier`/`tier_source` and updates `screened_hash`.
   * Returns `applied: false` when the item does not exist, is deleted, or is already Secret.
   * Called by the queue for `nextPendingWork('screen')`; a rules update forces a rescreen by clearing
   * `screened_hash` (no new schema column).
   */
  rescreenItem(itemId: string): Promise<RescreenItemResult>;

  // Scoped reads (R15, freeze review D, L0 Amendments 24, 26 & 30):
  // - Every method taking a `ReadScope` calls `assertMintedReadScope(scope)` first.
  // - One predicate decides whether a row's content is withheld, and every method that takes a
  //   `ReadScope` uses it. For a metadata scope (`scope.metadataOnly === true`), the predicate
  //   answers "withheld" first, for every row, a Private one too. Otherwise, a row above Private
  //   is returned with its content only if `scope.maxLevel >= row.tier` and, when
  //   `scope.secureUnits` is present, `scope.secureUnits.has(secureUnitKey(row))`. Every other row
  //   above Private is returned byte-identical to what a Private scope returns for it, and every
  //   count in the result agrees.
  // - Content is `body_text`, a chunk's `text` and `heading`, and every snippet. Under a metadata
  //   scope each comes back as it does for a withheld row, `content_withheld` is true on every
  //   row, and every other field, every count, the order and every cursor are what a Private scope
  //   returns for the same call. The statement reads no text: text is never read and then dropped.
  // - The level is read in the same statement as the content.
  // - Every scoped read is bounded by a named limit, and the store holds the bound. A call that
  //   asks for more is refused with a `RangeError` naming the limit; where a list inside a result
  //   is cut, the result carries the whole count. Whatever its own bound, no scoped read takes
  //   more than TOTAL_MATCHING_CAP ids or a `limit` above TOTAL_MATCHING_CAP. One list is as long
  //   as his filing makes it and is named here: the folders one item is in. A set of items that a
  //   caller returns, counts or groups is selected by one read that takes the scope, the filter
  //   and the query together (L0 Amendments 26 & 30).
  getItem(scope: ReadScope, itemId: string): Promise<ScopedItem | null>;
  /**
   * Which rule decided an item's level (L0 Amendment 48). It is the one resolver's own statement
   * (`store/rule-resolver.ts`) with each step's rule carried beside its level: one statement, one
   * state, no rule looked up in code and no second query that decides.
   * `rule`, in the resolver's order:
   * - the item's own rule (`tier_source` `manual`);
   * - else, among its groupings, the rule with the most private level: its conversation's rule, or
   *   the nearest ancestor conversation's when it has none; for each of its folders (every folder
   *   kind), that folder's rule or its nearest ancestor folder's; the rules on its people (the people
   *   it names and its sender's person); ties go to the conversation, then the folders, then the
   *   person, then the smaller rule id;
   * - else the account's rule; else the source's rule;
   * - and above all of these, the item rule of an ancestor item when that rule's level is above the
   *   level the steps before give (or equal to it when they give `pending`): the most private such
   *   ancestor rule, the nearest on a tie.
   * `rule` is null when no rule decided (`judge`, `pending`, `secret_screen`).
   * It answers under the scope it is given exactly as `getItem` does (null for an item that scope
   * does not show) and returns ids, levels, codes and the rule row, nothing else.
   * Bounded like every single-item read.
   */
  explainItemLevel(scope: ReadScope, itemId: string): Promise<ItemLevelReason | null>;
  /** At most TOTAL_MATCHING_CAP ids. */
  getItems(scope: ReadScope, itemIds: readonly string[]): Promise<readonly ScopedItem[]>;
  listItems(scope: ReadScope, query: StoreListItemsQuery): Promise<StoreListItemsResult>;
  listConversations(
    scope: ReadScope,
    query: StoreListConversationsQuery,
  ): Promise<StoreListConversationsResult>;
  listFolders(scope: ReadScope, query: StoreListFoldersQuery): Promise<StoreListFoldersResult>;
  /** `buckets` lists at most LIST_MAX_LIMIT, largest first, then by key. `exact_count` counts everything. */
  countItems(
    scope: ReadScope,
    filter: ItemFilter,
    groupBy?: ListGroupBy,
  ): Promise<{ readonly exact_count: number; readonly buckets: readonly CountBucket[] }>;
  /** `limit` is refused above READ_MAX_WINDOW_MESSAGES. */
  getConversationWindow(
    scope: ReadScope,
    conversationId: string,
    limit: number,
    beforeTimestampMs?: number,
  ): Promise<readonly ScopedItem[]>;
  /**
   * The chunks of one item that overlap the window, in order of position, at most `window.limit`
   * (refused above LIST_MAX_LIMIT). A scoped chunk read returns no vector: `embedding` is null on
   * every chunk (a chunk's vector has one holder, L0 Amendment 28).
   */
  getChunksForItem(
    scope: ReadScope,
    itemId: string,
    window: StoreChunkWindow,
  ): Promise<readonly Chunk[]>;
  searchFts(scope: ReadScope, query: StoreFtsQuery): Promise<StoreFtsResult>;
  searchVectors(scope: ReadScope, query: StoreVectorQuery): Promise<StoreVectorResult>;
  /**
   * Items found by name (L0 Amendment 26). An item matches when every word of the query is in
   * its title, or every word is in the name or path of one folder that holds it; case and
   * accents do not matter, and a word may be part of a longer one. The scope's check, the
   * filter and the match are one statement. Live items only; a Secret item is never matched.
   * A title is metadata, so a hit comes back at any minted scope. This is how a file held by
   * name only is found by its name, kind, date and place.
   */
  searchTitles(scope: ReadScope, query: StoreTitleQuery): Promise<StoreTitleResult>;
  /**
   * How many items match a search, and how they group (L0 Amendment 26). An item matches when
   * `searchFts` or `searchTitles` would match it under the same filter, and it counts once.
   * Items whose text the scope withholds are counted; Secret items never. Each number is exact
   * below TOTAL_MATCHING_CAP and the cap's sentinel from there. Each facet lists at most
   * LIST_MAX_LIMIT buckets, largest first. One function builds the match for the two searches
   * and for this count.
   */
  countSearchMatches(scope: ReadScope, query: StoreSearchCountQuery): Promise<StoreSearchCount>;
  searchNames(
    scope: ReadScope,
    query: string,
    limit?: number,
    kinds?: readonly DisambiguationCandidate['kind'][],
  ): Promise<readonly DisambiguationCandidate[]>;
  /**
   * For each id: at most `perItem` edges in which it is the source and at most `perItem` in which
   * it is the target. Each side is ordered by the other item's `authored_at` (its `saved_at` when
   * it has none), earliest first, then by its id. Refused when `itemIds.length * perItem * 2` is
   * above TOTAL_MATCHING_CAP.
   */
  getReplyEdges(
    scope: ReadScope,
    itemIds: readonly string[],
    perItem: number,
  ): Promise<readonly ScopedEdge[]>;
  /**
   * Batched read of parent metadata and child attachment summaries for a page of item IDs (L0 Amendment 4).
   * Fills `parent_item_id`, `parent_title`, `attachment_count`, and `attachments` in one batched store read,
   * never one query per card. Calls `assertMintedReadScope(scope)` first (including for an empty list).
   * Omits missing, non-live, and Secret items; excludes non-live and Secret children from `attachment_count`
   * and `attachments`; sets `parent_title` to null when no live, non-Secret parent exists.
   * Child names and kinds (`AttachmentSummary`) are metadata and show at any minted scope; content stays under the scope.
   * At most LIST_MAX_LIMIT ids. `attachments` lists at most LIST_DEFAULT_LIMIT per item, by title,
   * then by id; `attachment_count` is the whole count.
   */
  getItemAttachments(
    scope: ReadScope,
    itemIds: readonly string[],
  ): Promise<ReadonlyMap<string, ItemAttachmentInfo>>;
  /**
   * Coverage of what `filter` selects (L0 Amendment 60). Calls `assertMintedReadScope(scope)`
   * first. The counts and `searched_sources` are over the live, non-Secret items the filter
   * selects; with no filter, all of them. `stale_accounts` are the accounts in a stale status that
   * the filter can reach: an account is out of reach only when the filter names a container
   * (`source`, `account_id`, `conversation_id`, `conversation_query`, `folder`, `parent_item_id`)
   * and nothing so named belongs to the account. A field that describes items (`person`, `author`,
   * `from_me`, `has_attachment`, `media_kind`, `date_field`, `after`, `before`) puts no account
   * out of reach: a stale account is one whose matching items may not have arrived.
   * Coverage has one definition, here: the store holds the one list of stale statuses, and each
   * container field has one predicate from which both the clause on items and the clause on
   * accounts are made.
   */
  getCoverageStats(scope: ReadScope, filter?: ItemFilter): Promise<StoreCoverageStats>;
  /**
   * The same counts, by the same code, over the listed items (L0 Amendment 60). Missing, non-live
   * and Secret ids count for nothing. `stale_accounts` are the accounts in a stale status that those
   * items belong to. At most LIST_MAX_LIMIT ids, refused above it. Calls
   * `assertMintedReadScope(scope)` first, also for an empty list.
   */
  getCoverageStatsForItems(
    scope: ReadScope,
    itemIds: readonly string[],
  ): Promise<StoreCoverageStats>;

  // Accounts, conversations, folders, people
  upsertAccount(input: UpsertAccountInput): Promise<Account>;
  getAccount(accountId: string): Promise<Account | null>;
  /** His configuration, returned whole (L0 Amendment 31). */
  listAccounts(filter?: {
    readonly source?: string;
    readonly status?: AccountStatus;
  }): Promise<readonly Account[]>;
  updateAccountHealth(accountId: string, patch: AccountHealthPatch): Promise<Account>;
  /**
   * Conversation aliases and joining (L0 Amendment 18):
   * - One resolver: every lookup of a conversation by `(account_id, external_id)` goes through one
   *   function. An id that was ever given as an alias resolves to the conversation it was joined to.
   * - Which conversation stays: the one `external_id` resolves to before the write, or a new one
   *   when it resolves to none. No conversation's own `external_id` ever changes.
   * - Joining: each alias that resolves to another conversation of the same account is joined to
   *   the one that stays, in the same transaction: its items move through the one function that
   *   changes an item's conversation (children follow as Amendments 4 and 5 say, a chunk with a
   *   member from the conversation that goes is dropped and its items are pending for embedding
   *   again by the derived rule, every moved item's level is worked out again), owner rules that
   *   named it name the conversation that stays, and its row is
   *   removed. Each alias is recorded.
   * - Rules never get weaker by a join: after the join every item's stored level equals the level
   *   worked out from nothing for the conversation it is now in. Where both conversations had a
   *   rule of the same kind, the more private one stands.
   * - A write addressed by an alias (an `upsertConversation` whose `external_id` is an alias)
   *   returns the conversation that stays and changes only `last_item_at`, and only forward.
   *   Title, kind, parent and metadata are written only by a write that names the conversation's
   *   own id.
   * - An empty or blank `title` never replaces a title the store holds: it means the name is not
   *   known yet, never that it was cleared (L0 Amendment 33).
   * - Refused, nothing written: an alias equal to `external_id`; a join of two conversations of
   *   different `kind`.
   */
  upsertConversation(input: UpsertConversationInput): Promise<Conversation>;
  /**
   * The conversation the one resolver gives for `(accountId, externalId)` (L0 Amendment 33): an id
   * that was ever an alias resolves to the conversation it was joined to. Reads one row, creates
   * nothing; null when the id resolves to none. A caller finds every conversation it names but
   * does not describe through this, never by hashing an id into a row's key.
   */
  findConversation(accountId: string, externalId: string): Promise<Conversation | null>;
  upsertFolder(input: UpsertFolderInput): Promise<Folder>;
  /**
   * Folder membership has its own door (L0 Amendment 38). In one write: every named item of that
   * account and part that the store holds gains the folder, and the pair is stamped with
   * `listing`; a named item the store does not hold is skipped. When `last` is true, the folder
   * is taken from every item of the account whose stamp for it is not `listing`, by one set
   * statement that reads no list; a write with `last` false removes nothing. Levels are worked
   * out again as for any change of an item's folders. A folder the store does not hold, or more
   * than `PUSH_BATCH_MAX_ITEMS` ids, is refused with a `RangeError` and nothing is written.
   */
  applyFolderMembers(input: ApplyFolderMembersInput): Promise<ApplyFolderMembersResult>;
  /**
   * On an existing person who is not the owner, `display_name` is not changed: a person's name is
   * worked out from the person's identities (L0 Amendment 39, below).
   */
  upsertPerson(input: UpsertPersonInput): Promise<Person>;
  /**
   * Identities and people (L0 Amendment 25):
   * - Key. A strong identity (`STRONG_IDENTITY_KINDS`) is one row per (kind, value_norm) across
   *   every source. Any other identity is one row per (source, kind, value_norm). The table
   *   holds this.
   * - `findIdentity` finds a row by its key and nothing else.
   * - `upsertIdentity` never moves a row to another person and never changes its `source`. On an
   *   existing key it updates `is_shared` and `link_reason` as before and returns the row as it
   *   stands; the caller reads `person_id` from the result.
   * - Names have one rule and the store holds it (L0 Amendment 39):
   *   - On an existing key `upsertIdentity` replaces `display_name` and `name_source` together,
   *     and only when the name handed in is not blank and its source stands equal or higher in
   *     `IDENTITY_NAME_SOURCE_ORDER`. Otherwise both stay. An identity's name never drops in
   *     source or to blank.
   *     An identity with no name is held with source raw, whatever source was handed in.
   *   - A person's name is worked out, never handed in. For a person who is not the owner, the
   *     same write that writes one of the person's identities, or joins two people, sets the
   *     person's `display_name` to the name of the person's named identity whose source stands
   *     highest; among equals, the identity made first. With no named identity the name the person
   *     was made with stands. It is one statement over one row, found by the index on the person;
   *     the person's identities are never read into code.
   *   - So the stored name always equals the name worked out from nothing, whatever the order of
   *     identity writes and joins.
   * - `joinPeople` is the one function that makes two people one, in one transaction: every
   *   identity, every `item_people` row and every owner rule that named `from` (as its target,
   *   or inside a `person_about` or `person_correction` value) names `into`; a duplicate row is
   *   dropped; the exclusions of both stand for `into`; `into.is_exchanged` is true if either
   *   was; `from`'s row is removed. Refused, nothing written: the pair is excluded, either is
   *   missing, or `from` is the owner. `from === into` returns `same`.
   * - Rules never get weaker by a join: after it every item's stored level equals the level
   *   worked out from nothing for the people it now names. Where both people had a rule of the
   *   same kind, the more private one stands.
   */
  upsertIdentity(input: UpsertIdentityInput): Promise<Identity>;
  findIdentity(key: IdentityKey): Promise<Identity | null>;
  joinPeople(
    fromPersonId: string,
    intoPersonId: string,
    reason: LinkReasonCode,
  ): Promise<JoinPeopleResult>;
  /**
   * A person with more than `TOTAL_MATCHING_CAP` identities is refused with a `RangeError` naming
   * the limit, never cut (L0 Amendment 31). The same holds for `listPeopleExclusions`.
   */
  getPersonWithIdentities(
    personId: string,
  ): Promise<{ readonly person: Person; readonly identities: readonly Identity[] } | null>;
  /**
   * People reads have a bound, and the owner has one read (L0 Amendment 29):
   * - `findPeopleByQuery` returns at most `limit` people, in a fixed order (display name, then id).
   * - `ensureOwnerPerson` returns the one owner row and makes it when the table has none. The
   *   table holds at most one owner row. The owner is never found by a name.
   */
  findPeopleByQuery(query: string, limit: number): Promise<readonly Person[]>;
  ensureOwnerPerson(): Promise<Person>;
  addPeopleExclusion(personAId: string, personBId: string): Promise<PeopleExclusion>;
  /** Refused with a `RangeError` above `TOTAL_MATCHING_CAP` exclusions, never cut (L0 Amendment 31). */
  listPeopleExclusions(personId: string): Promise<readonly PeopleExclusion[]>;

  // Owner rules (raising rules update matching items in the same transaction, R40,
  // L0 Amendments 5, 9 & 24).
  // Rule 3: `upsertOwnerRule`, `deleteOwnerRule`, and `undoOwnerRuleChange` are callable only
  // under `tools/migrate-v1/` (plus tests and conformance); the gate uses `applyOwnerRuleChange`
  // and `checkOwnerRuleChange` and nothing else.
  // Parent-child item-rule propagation (Amendment 5):
  // - A tier rule that names one item (`target_kind: 'item'`) also covers that item's children,
  //   upward only: it can raise a child's level, never lower one.
  // - Marking an email Secure via an owner rule makes its attachments Secure in the same
  //   transaction.
  // - Removing that rule re-evaluates the parent and its children in the same transaction, letting
  //   each child fall back to its own judged level (subject to any other still-active rules and
  //   P10 Secret immutability: "A Secret item is final", beside `upsertItem`, L0 Amendment 42).
  // - Lowering a parent item via an owner click (`target_kind: 'item'`, e.g. to Private) lowers
  //   only that parent item and leaves any Secure (or Secret) child at its own level.
  // Atomic undo ledger (Amendment 9):
  // - When `change` is passed to `upsertOwnerRule` or `deleteOwnerRule`, the Store writes the
  //   `changes` row (before and after worked out by the Store) in the same transaction and
  //   returns `change_id`.
  // - `undoOwnerRuleChange` restores the rule and marks the change undone in one transaction.
  /**
   * One transaction (L0 Amendment 24): works out whether the change lowers, then either applies it
   * and writes its `changes` row, or returns `needs_tap` having written nothing.
   *
   * A change lowers when either is true:
   * - for its target, the rule in force after ranks below the rule in force before, where the ranks
   *   are: a Private rule 0, no rule (each item judged) 1, a Secure rule 2, a Secret rule 3;
   * - applying it would leave at least one item at a lower level than it has now.
   * A change that lowers is applied only with `tap: 'given'`.
   *
   * The actor and the op written to the `changes` row are `opts`'; a `change` inside `rule` is
   * ignored. Bad input (a tier that is not a level) throws as `upsertOwnerRule` does today.
   */
  applyOwnerRuleChange(
    change: OwnerRuleChange,
    opts: {
      readonly tap: 'given' | 'none';
      readonly actor: ChangeActor;
      readonly op: string;
      readonly nowMs: number;
    },
  ): Promise<ApplyOwnerRuleChangeResult>;
  /** The same working-out as `applyOwnerRuleChange`, and no write. */
  checkOwnerRuleChange(change: OwnerRuleChange): Promise<OwnerRuleChangeCheck>;
  /** Callable only under `tools/migrate-v1/` (plus tests and conformance); the gate uses `applyOwnerRuleChange` and `checkOwnerRuleChange` and nothing else. */
  upsertOwnerRule(input: UpsertOwnerRuleInput): Promise<{
    readonly rule: OwnerRule;
    readonly affected_item_count: number;
    readonly change_id?: string;
  }>;
  /** Callable only under `tools/migrate-v1/` (plus tests and conformance); the gate uses `applyOwnerRuleChange` and `checkOwnerRuleChange` and nothing else. */
  deleteOwnerRule(
    ruleId: string,
    change?: { readonly actor: ChangeActor; readonly op: string },
  ): Promise<{
    readonly deleted: boolean;
    readonly affected_item_count: number;
    readonly change_id?: string;
  }>;
  /** Callable only under `tools/migrate-v1/` (plus tests and conformance); the gate uses `applyOwnerRuleChange` and `checkOwnerRuleChange` and nothing else. */
  undoOwnerRuleChange(
    changeId: string,
    nowMs: number,
  ): Promise<{ readonly undone: boolean; readonly affected_item_count: number }>;
  /**
   * His rules are listed by page (L0 Amendment 41; it corrects Amendment 31 point 4 for this
   * method only). The answer is in a fixed order; `next_cursor` is null on the last page. One
   * statement reads at most `limit` plus one rows. A `limit` above `STORE_PAGE_ROWS` is refused with
   * a `RangeError`. Following the cursor returns every rule once; a rule written between two pages
   * is returned at most once.
   */
  listOwnerRules(
    filter: {
      readonly target_kind?: OwnerRuleTargetKind;
      readonly target_id?: string;
      readonly rule_kind?: OwnerRuleKind;
    } | null,
    page: { readonly limit: number; readonly cursor?: string },
  ): Promise<{ readonly rules: readonly OwnerRule[]; readonly next_cursor: string | null }>;

  // Derived queue "next work" reads and failure tracking (Plan 3.2, R9)
  /**
   * The active index version (chunker and embedding model) is a fact the store holds
   * (L0 Amendment 25). One write changes it; nothing else names it.
   * - `setActiveIndexVersion` writes the version and marks what the embed stage owes for it, in
   *   one transaction. It is the only statement in the store that walks items for the embed
   *   stage. The same version again writes nothing and walks nothing (`changed: false`).
   *   A read-only store refuses it.
   * - `nextPendingWork` takes no version and writes nothing, on a writable or a read-only store,
   *   at every stage. With no active version set, the embed stage owes nothing.
   * - `searchVectors` searches the active version. With none set it returns no hits.
   */
  getActiveIndexVersion(): Promise<string | null>;
  setActiveIndexVersion(
    version: string,
  ): Promise<{ readonly changed: boolean; readonly embed_owed: number }>;
  nextPendingWork(
    stage: WorkStage,
    options: NextPendingWorkOptions,
  ): Promise<readonly PendingWorkItem[]>;
  recordWorkFailure(input: RecordWorkFailureInput): Promise<WorkFailure>;
  clearWorkFailure(itemId: string, stage: WorkStage): Promise<void>;
  /**
   * Earliest `next_attempt_at` first, then item id, then stage. `limit` is LIST_MAX_LIMIT when
   * absent and refused above it.
   */
  listWorkFailures(filter?: {
    readonly stage?: WorkStage;
    readonly parked?: boolean;
    readonly limit?: number;
  }): Promise<readonly WorkFailure[]>;

  // Undo ledger (`changes`, Plan 11.6). `recordChange` and `markChangeUndone` stay for
  // changes that touch nothing else; owner rule writes use `change` and `undoOwnerRuleChange`.
  recordChange(input: RecordChangeInput): Promise<Change>;
  getChange(changeId: string): Promise<Change | null>;
  getLatestUndoableChange(): Promise<Change | null>;
  markChangeUndone(changeId: string, undoneAt: number): Promise<Change>;
  listChanges(limit?: number): Promise<readonly Change[]>;

  // Spending ledger (`spending`, Plan 11.6)
  recordSpending(input: RecordSpendingInput): Promise<Spending>;
  getDailySpending(
    bucket: string,
    dayUtc: string,
  ): Promise<{
    readonly bucket: string;
    readonly day_utc: string;
    readonly total_microusd: number;
    readonly total_units: number;
  }>;
  listSpending(filter?: {
    readonly bucket?: string;
    readonly day_utc?: string;
    readonly limit?: number;
  }): Promise<readonly Spending[]>;
}

/**
 * Dependency injection shape for `openStore` (L0 Amendments 8 & 9).
 */
export interface StoreDeps {
  readonly secretScreen: SecretScreen;
  readonly limits: Limits;
  readonly dbFilename?: string;
  readonly readonly?: boolean;
  readonly onSlowSql?: (name: string, durationMs: number) => void;
}

/**
 * Factory type for the store package (`@olympus/memory-core/store`).
 * `openStore` is the store's only value export (L0 Amendment 9).
 */
export type OpenStore = (dataDir: string, deps: StoreDeps) => Promise<Store>;
