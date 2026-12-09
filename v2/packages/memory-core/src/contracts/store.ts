// Store contract (Plan 3.1, 3.2, R8, R9, R10, R15, P10, P17, P21).
// Interfaces only. Implemented by lane L1 (`memory-core/src/store/`).

import type { Limits } from '../limits.ts';
import type { SortVerdictLevel } from './model-provider.ts';
import type { SecretScreen } from './secret-screen.ts';
import type {
  Account,
  AccountStatus,
  AttachmentSummary,
  Change,
  ChangeActor,
  Chunk,
  Conversation,
  ConversationCard,
  ConversationKind,
  CountBucket,
  DisambiguationCandidate,
  ExtractStatus,
  Folder,
  FolderCard,
  GroupingKind,
  Identity,
  IdentityKind,
  IdentityNameSource,
  Item,
  ItemFilter,
  ItemPersonRole,
  ItemStatus,
  Level,
  ListGroupBy,
  ListSort,
  MediaKind,
  MessageKind,
  OwnerRule,
  OwnerRuleKind,
  OwnerRuleOrigin,
  OwnerRuleTargetKind,
  PeopleExclusion,
  Person,
  ReadScope,
  ResolvedSender,
  SearchSort,
  Spending,
  SpendingJob,
  StaleAccountRef,
  SyncMode,
  TierSource,
  TotalMatching,
  WorkFailure,
  WorkStage,
} from '../types.ts';

/**
 * One member item whose text a chunk holds, paired with the `body_hash` the chunker read
 * (L0 Amendment 9).
 */
export interface ChunkMemberInput {
  readonly item_id: string;
  readonly body_hash: string;
}

/**
 * Closed refusal reason returned when a chunk write cannot be applied (L0 Amendment 9).
 */
export type ChunkWriteRefusal =
  | 'stale_body'
  | 'stale_member'
  | 'member_not_eligible'
  | 'member_outside_conversation';

/**
 * Chunk payload written through `replaceChunks` or riding on an item write (L0 Amendment 9).
 *
 * Member and level guarantee (holds wherever `chunks` ride on another write):
 * - `members` names every item whose text the chunk holds, with the `body_hash` the chunker read.
 *   Absent means the anchor item alone; when present it includes the anchor.
 * - Before any text is written, the Store checks every member: exists, live, not Secret, same
 *   account and conversation as the anchor, and current `body_hash` equal to the one given. If
 *   any check fails, nothing is written.
 * - A chunk's level is the highest level among its members and is never worked out from dates.
 * - `last_item_id` is for display only and decides nothing.
 */
export interface UpsertChunkInput {
  readonly id?: string;
  /** Display-only tail item id for a chat stretch; decides nothing for level or purging. */
  readonly last_item_id?: string | null;
  readonly chunk_index: number;
  readonly start_char: number;
  readonly end_char: number;
  readonly heading?: string | null;
  readonly text: string;
  readonly text_hash: string;
  readonly media_path?: string | null;
  readonly media_sha256?: string | null;
  readonly embedding?: Uint8Array | null;
  readonly embedding_model?: string | null;
  readonly embedding_dim?: number | null;
  readonly index_version: string;
  /**
   * Every item whose text this chunk holds, with the `body_hash` the chunker read.
   * Absent means the anchor item alone; when present it includes the anchor.
   */
  readonly members?: readonly ChunkMemberInput[];
}

/**
 * Content-only write input (freeze review section A, L0 Amendments 4, 5 & 7).
 * Callers cannot pass any privacy level, tier_source, judge, or secret-screen fields:
 * the Store computes the item's level inside its single write transaction.
 *
 * Parent-child metadata and rule guarantees (L0 Amendments 4, 5 & 7, store and queue lanes):
 * - Parts only (Amendment 7): `parent_item_id` is for parts of an item only (attachments,
 *   embedded files). A reaction or an edit is never a child. A reaction points at its target
 *   with a reply edge (`reply_to_external_ids`), which may name a message not in the store.
 * - Missing parent refused (Amendment 5): when `parent_item_id` is set, the parent item MUST
 *   already exist in the store; otherwise the write is refused and no orphan row is written.
 * - Metadata inheritance and following (Amendments 4 & 5): when a child omits (or leaves
 *   null/empty) conversation (`conversation_id`), sender (`sender_identity_id`, `is_from_me`,
 *   and `people` entries with `role: 'sender'`), recipients (`people` entries with
 *   `role: 'recipient'`), folders (`folder_ids`), or dates (`authored_at`, `saved_at`,
 *   `saved_at_estimated`), the Store fills them from the parent inside the same write
 *   transaction so any filter finding an email also finds its attachments. A child's folders
 *   and conversation continue to follow its parent's for as long as the child has none of its
 *   own: when a later write changes the parent's folders or conversation, its children update
 *   in the same transaction and owner rules are applied to them again (e.g., moving an email
 *   under a Secure label raises its PDF attachment in the same transaction).
 * - Privacy level (Amendments 4 & 5): a child is still screened and judged on its own content
 *   (it never inherits its parent's judged level or an owner click lowering its parent), while
 *   owner rules matching its inherited folders/conversation and any item rule naming its parent
 *   (upward only: raising a child, never lowering one) also govern the child.
 *
 * Edit writes and hand-set level survival (L0 Amendment 7):
 * - Edit (`message_kind: 'edit'`): a write with `message_kind: 'edit'` whose `external_id`
 *   (same `account_id`, `source`, `part`) already exists replaces only that item's text
 *   (`body_text` and `body_hash`, replacing stored chunks with any supplied `chunks` or clearing
 *   existing chunks if omitted), through the same path as any changed body: new hash, screened
 *   in the write transaction, earlier judge verdicts stale, chunks replaced, pending (`Secure`)
 *   again unless an owner rule or a manual level governs it (then the rule's level stands,
 *   subject to in-transaction secret screening where a secret hit still becomes `Secret`, as for
 *   any write); it sets `edited_at` (epoch ms) in the item's `metadata_json` while keeping
 *   existing metadata keys. Every other stored field stays: dates (`authored_at`, `saved_at`,
 *   `saved_at_estimated`), sender (`sender_identity_id`, `is_from_me`, `forwarded_from`,
 *   `quoted_author`, `people`), conversation (`conversation_id`), folders (`folder_ids`), media
 *   (`media_kind`, `title`, `canonical_url`), reply edges (`edges`), children (items whose
 *   `parent_item_id` points at this item), and stored kind (`message_kind`).
 * - Edit of an unknown id: if no item has that `(account_id, source, part, external_id)`, the
 *   write is stored as `message_kind: 'message'` with what it carries. `'edit'` is never a
 *   stored `message_kind`.
 * - Hand-set level survival: for any text change (ordinary content write or `edit` write), an
 *   owner rule or hand-set item level survives the change — an item lowered to `Private` by an
 *   item rule stays `Private` unless the new text triggers the secret screen (in which case it
 *   becomes `Secret` and purges derived data), and an item raised by an item rule stays raised.
 */
export interface UpsertItemInput {
  readonly account_id: string;
  readonly source: string;
  readonly part?: string;
  readonly external_id: string;
  /**
   * Parts of an item only (attachments, embedded files); never a reaction or an edit
   * (L0 Amendment 7). A reaction points at its target with a reply edge
   * (`reply_to_external_ids`), which may name a message not in the store.
   */
  readonly parent_item_id?: string | null;
  readonly conversation_id?: string | null;
  readonly media_kind: MediaKind;
  /** Input kind; `'edit'` updates text only (or stores as `'message'`) and is never stored. */
  readonly message_kind?: MessageKind;
  readonly title?: string | null;
  readonly sender_identity_id?: string | null;
  readonly is_from_me?: boolean;
  /**
   * Original author when supplied by the source, or `FORWARDED_ORIGIN_UNKNOWN` when the source
   * reports only a forward flag (L0 Amendment 7). The sender is the forwarder; the origin is
   * never guessed.
   */
  readonly forwarded_from?: string | null;
  readonly quoted_author?: string | null;
  readonly canonical_url?: string | null;
  readonly body_text?: string | null;
  readonly body_hash?: string | null;
  readonly authored_at?: number | null;
  readonly saved_at?: number;
  readonly saved_at_estimated?: boolean;
  readonly status?: ItemStatus;
  readonly superseded_by?: string | null;
  readonly deleted_at?: number | null;
  readonly extract_status?: ExtractStatus;
  readonly extract_partial?: boolean;
  readonly extract_model?: string | null;
  readonly extract_error?: string | null;
  readonly metadata_json?: string;
  readonly folder_ids?: readonly string[];
  readonly people?: readonly { readonly person_id: string; readonly role: ItemPersonRole }[];
  /**
   * Deterministic reply edges (`kind: 'replies_to'`), including reactions pointing at their
   * target message (L0 Amendment 7). May name an `external_id` not in the store.
   */
  readonly reply_to_external_ids?: readonly string[];
  /** Same member checks as `replaceChunks` hold when chunks ride on `upsertItem` (Amendment 9). */
  readonly chunks?: readonly UpsertChunkInput[];
}

/** Content-free receipt returned by Store item write methods (never returns body_text unscoped). */
export interface UpsertItemResult {
  readonly item_id: string;
  readonly tier: Level;
  readonly tier_source: TierSource;
  readonly saved_at: number;
  readonly body_hash: string | null;
  readonly screened_hash: string | null;
  readonly secret_detected: boolean;
  readonly created: boolean;
  readonly body_changed: boolean;
  readonly chunks_replaced: boolean;
  readonly purged_derived: boolean;
  readonly released_media_sha256s: readonly string[];
}

/** Judge verdict write (freeze review A.2). Applies only when body_hash matches and tier_source is pending. */
export interface RecordJudgeVerdictInput {
  readonly item_id: string;
  readonly judged_hash: string;
  readonly level: SortVerdictLevel;
  readonly judge_version: string;
  readonly model: string;
  readonly judged_at?: number;
}

export interface RecordJudgeVerdictResult {
  readonly applied: boolean;
  readonly item_id: string;
  readonly tier: Level;
  readonly tier_source: TierSource;
}

/** Extract-stage write (freeze review A.3). Enters the same write transaction and secret screen as upsertItem. */
export interface RecordExtractResultInput {
  readonly item_id: string;
  readonly extract_status: ExtractStatus;
  readonly body_text?: string | null;
  readonly body_hash?: string | null;
  readonly extract_partial?: boolean;
  readonly extract_model?: string | null;
  readonly extract_error?: string | null;
  /** Same member checks as `replaceChunks` hold when chunks ride on this write (Amendment 9). */
  readonly chunks?: readonly UpsertChunkInput[];
}

/**
 * Migrator import of settled v1 levels (freeze review A.4).
 * Enforced by check-boundaries rule 3: callable only under `tools/migrate-v1/` (and tests/conformance).
 */
export interface ImportSettledItemInput extends UpsertItemInput {
  readonly settled_tier: Level;
  readonly settled_tier_source: TierSource;
  readonly tier_model?: string | null;
  readonly judge_version?: string | null;
  readonly judged_hash?: string | null;
  readonly judged_at?: number | null;
  readonly screened_hash?: string | null;
}

/** Hash-checked chunk replacement so stale queue workers cannot overwrite newer text. */
export interface ReplaceChunksInput {
  readonly item_id: string;
  readonly expected_body_hash: string;
  readonly chunks: readonly UpsertChunkInput[];
}

export interface ReplaceChunksResult {
  readonly applied: boolean;
  /** Present when `applied` is false; closed refusal reason for the rejected chunk write. */
  readonly reason?: ChunkWriteRefusal;
  readonly released_media_sha256s: readonly string[];
}

/** Content-free receipt returned by `Store.rescreenItem` (L0 Amendment 2 correction). */
export interface RescreenItemResult {
  readonly applied: boolean;
  readonly item_id: string;
  readonly tier: Level;
  readonly tier_source: TierSource;
  readonly screened_hash: string | null;
  readonly secret_detected: boolean;
  readonly purged_derived: boolean;
  readonly released_media_sha256s: readonly string[];
}

export interface ScopedItem extends Item {
  /** True when the item's tier exceeds the caller's ReadScope and content fields were withheld. */
  readonly content_withheld: boolean;
  /** Resolved sender projection from identities/people (Plan 8, R42). */
  readonly resolved_sender: ResolvedSender | null;
  /** Resolved conversation title when conversation_id is set. */
  readonly conversation_title: string | null;
  /** Resolved folder/label/tag/notebook names attached to this item. */
  readonly folder_names: readonly string[];
}

export interface StoreListItemsQuery {
  readonly filter?: ItemFilter;
  readonly sort?: ListSort;
  readonly limit: number;
  readonly cursor?: string;
}

export interface StoreListItemsResult {
  readonly items: readonly ScopedItem[];
  readonly total_matching: TotalMatching;
  readonly next_cursor: string | null;
  readonly omitted_secure_count: number;
}

export interface StoreListConversationsQuery {
  readonly filter?: ItemFilter;
  readonly limit: number;
  readonly cursor?: string;
}

export interface StoreListFoldersQuery {
  readonly filter?: ItemFilter;
  readonly limit: number;
  readonly cursor?: string;
}

export interface StoreFtsQuery {
  readonly query: string;
  readonly filter?: ItemFilter;
  readonly sort?: SearchSort;
  readonly limit: number;
  readonly cursor?: string;
}

/**
 * Scoped full-text search hit (L0 Amendment 9).
 * For a chunk above the reader's level, the hit carries ids, rank, the chunk's level (`tier`),
 * and `content_withheld: true`, and never text, a snippet, or a heading (`snippet: null`,
 * `heading: null`). `getChunksForItem` returns no such chunk. Nothing exists for Secret.
 */
export interface StoreFtsHit {
  readonly item_id: string;
  readonly chunk_id: string;
  readonly rank: number;
  readonly start_char: number;
  readonly end_char: number;
  /** Null whenever the chunk's level exceeds the caller's ReadScope. */
  readonly heading: string | null;
  /** The chunk's level (the highest among its members), not the item's. */
  readonly tier: Level;
  /** True whenever the chunk's level exceeds the caller's ReadScope. */
  readonly content_withheld: boolean;
  /** Null whenever the chunk's level exceeds the caller's ReadScope. */
  readonly snippet: string | null;
}

export interface StoreFtsResult {
  readonly hits: readonly StoreFtsHit[];
  /** Absent when no further FTS hits remain. */
  readonly next_cursor?: string;
}

export interface StoreVectorQuery {
  readonly vector: Float32Array;
  readonly limit: number;
  readonly filter?: ItemFilter;
  readonly index_version?: string;
}

/**
 * Scoped vector search hit (L0 Amendment 9).
 * For a chunk above the reader's level, the hit carries ids, score, the chunk's level (`tier`),
 * and `content_withheld: true`, and never text, a snippet, or a heading. `getChunksForItem`
 * returns no such chunk. Nothing exists for Secret.
 */
export interface StoreVectorHit {
  readonly item_id: string;
  readonly chunk_id: string;
  readonly score: number;
  /** The chunk's level (the highest among its members). */
  readonly tier: Level;
  /** True whenever the chunk's level exceeds the caller's ReadScope. */
  readonly content_withheld: boolean;
}

export interface StoreVectorResult {
  readonly hits: readonly StoreVectorHit[];
}

export interface ScopedEdge {
  readonly src_id: string;
  readonly dst_id: string;
  readonly kind: 'replies_to';
  /** Computed at read time as max(src.tier, dst.tier); never stored on edges (R10). */
  readonly effective_tier: Level;
  readonly content_withheld: boolean;
}

/**
 * Batched parent and attachment metadata for one live, non-Secret item (L0 Amendment 4).
 * Returned by `Store.getItemAttachments(scope, itemIds)` so a page of cards (`ItemCard`,
 * `SearchHit`) or `read` payloads (`ReadItemPayload`) is filled in one batched store read
 * rather than one query per card.
 */
export interface ItemAttachmentInfo {
  readonly item_id: string;
  readonly parent_item_id: string | null;
  readonly parent_title: string | null;
  readonly attachment_count: number;
  readonly attachments: readonly AttachmentSummary[];
}

export interface StoreCoverageStats {
  readonly searched_sources: readonly string[];
  readonly pending_extract_count: number;
  readonly pending_judge_count: number;
  readonly parked_failure_count: number;
  readonly unreadable_count: number;
  readonly partial_extract_count: number;
  readonly stale_accounts: readonly StaleAccountRef[];
}

export interface UpsertAccountInput {
  readonly id?: string;
  readonly source: string;
  readonly part?: string;
  readonly external_account_id: string;
  readonly display_name: string;
  readonly status?: AccountStatus;
  readonly cursor_json?: string;
  readonly config_json?: string;
}

export interface AccountHealthPatch {
  readonly status?: AccountStatus;
  readonly cursor_json?: string;
  readonly config_json?: string;
  readonly last_success_at?: number | null;
  readonly last_attempt_at?: number | null;
  readonly next_attempt_at?: number | null;
  readonly consecutive_failures?: number;
  readonly last_error?: string | null;
}

export interface UpsertConversationInput {
  readonly id?: string;
  readonly account_id: string;
  readonly external_id: string;
  readonly parent_conversation_id?: string | null;
  readonly kind: ConversationKind;
  readonly title: string;
  readonly last_item_at?: number | null;
  readonly metadata_json?: string;
}

export interface UpsertFolderInput {
  readonly id?: string;
  readonly account_id: string;
  readonly external_id: string;
  readonly grouping_kind?: GroupingKind;
  readonly name: string;
  readonly parent_folder_id?: string | null;
  readonly path?: string | null;
  readonly sync_mode?: SyncMode | null;
  readonly metadata_json?: string;
}

export interface UpsertPersonInput {
  readonly id?: string;
  readonly display_name: string;
  readonly is_owner?: boolean;
  readonly is_exchanged?: boolean;
}

export interface UpsertIdentityInput {
  readonly id?: string;
  readonly person_id: string;
  readonly kind: IdentityKind;
  readonly value_norm: string;
  readonly display_name?: string | null;
  readonly name_source?: IdentityNameSource;
  readonly is_shared?: boolean;
  readonly link_reason: string;
  readonly source: string;
}

/**
 * Owner rule write input (R40, L0 Amendment 5).
 * When `target_kind` is `'item'` and `rule_kind` is `'tier'`, the rule also covers the target
 * item's children upward only: it can raise a child's level in the same transaction, never lower
 * one, and removing the rule lets each child fall back to its own judged level.
 */
export interface UpsertOwnerRuleInput {
  readonly id?: string;
  readonly target_kind: OwnerRuleTargetKind;
  readonly target_id: string;
  readonly rule_kind: OwnerRuleKind;
  readonly tier?: Level | null;
  readonly value_json?: string;
  readonly source_origin: OwnerRuleOrigin;
  /**
   * When present, the Store writes the `changes` row (working out before and after itself) in
   * the same transaction as the rule change and returns its `change_id` (L0 Amendment 9).
   */
  readonly change?: { readonly actor: ChangeActor; readonly op: string };
}

export interface NextPendingWorkOptions {
  readonly limit: number;
  readonly now_ms: number;
  readonly active_index_version?: string;
  readonly priority_item_ids?: readonly string[];
}

export interface PendingWorkItem {
  readonly item_id: string;
  readonly account_id: string;
  readonly source: string;
  readonly media_kind: MediaKind;
  readonly body_hash: string | null;
  readonly authored_at: number | null;
  readonly saved_at: number;
  readonly priority: boolean;
}

export interface RecordWorkFailureInput {
  readonly item_id: string;
  readonly stage: WorkStage;
  readonly error: string;
  readonly now_ms: number;
}

export interface RecordChangeInput {
  readonly id?: string;
  readonly actor: ChangeActor;
  readonly op: string;
  readonly target_kind: string;
  readonly target_id: string;
  readonly before_json: string;
  readonly after_json: string;
}

export interface RecordSpendingInput {
  readonly id?: string;
  readonly bucket: string;
  readonly job?: SpendingJob | null;
  readonly model_short_name?: string | null;
  readonly day_utc: string;
  readonly cost_microusd: number;
  readonly units?: number;
}

/** What a Secret purge still owes the journal file (L0 Amendment 16). */
export interface StoreJournalState {
  /**
   * null: no file in the data folder holds text that a purge removed.
   * Otherwise the time (epoch ms) since which a clear of the journal file has been owed.
   */
  readonly clear_owed_since: number | null;
}

export interface Store {
  // Lifecycle
  close(): Promise<void>;
  /**
   * - A write that makes an item Secret removes its text from every table, index and database page
   *   inside the write transaction. From the commit no read returns it. This never waits.
   * - The old pages may still be in the journal file. The store records that a clear is owed in
   *   the same transaction, truncates the journal in one function that reads the checkpoint's own
   *   answer, and counts the clear as done only when that answer says the checkpoint was not
   *   blocked and the journal is empty.
   * - The store tries the clear after the write that owes it (waiting as any write waits), after
   *   every later write while it is owed (without waiting), when a store is opened for writing, at
   *   `close()`, and in this method (waiting). A read-only store never tries; this method then
   *   only reports.
   * - This method returns what is still owed. It never throws for a blocked clear.
   * - The store's own reads are single statements run to their end, so inside one engine a clear
   *   follows its write within the longest single read. Only a program outside the engine can keep
   *   it owed.
   */
  settleJournal(): Promise<StoreJournalState>;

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
  upsertItem(input: UpsertItemInput): Promise<UpsertItemResult>;
  recordJudgeVerdict(input: RecordJudgeVerdictInput): Promise<RecordJudgeVerdictResult>;
  recordExtractResult(input: RecordExtractResultInput): Promise<UpsertItemResult>;
  /** Rule 3: callable only under `tools/migrate-v1/` (and tests/conformance). */
  importSettledItem(input: ImportSettledItemInput): Promise<UpsertItemResult>;
  replaceChunks(input: ReplaceChunksInput): Promise<ReplaceChunksResult>;
  /**
   * Re-runs the Store's in-transaction secret screen on an existing item's stored title, body, and metadata.
   * On a hit, promotes the item to Secret (`tier_source: 'secret_screen'`), masks title/metadata, clears
   * `body_text`, and purges chunks, FTS rows, and chunk embeddings from the tables, the indexes and the
   * database pages (`purged_derived: true`); the journal file follows by the rules above.
   * On a clean result, preserves existing `tier`/`tier_source` and updates `screened_hash`.
   * Returns `applied: false` when the item does not exist, is deleted, or is already Secret.
   * Called by the queue for `nextPendingWork('screen')`; a rules update forces a rescreen by clearing
   * `screened_hash` (no new schema column).
   */
  rescreenItem(itemId: string): Promise<RescreenItemResult>;

  // Scoped reads: every method calls assertMintedReadScope(scope) first (R15, freeze review D)
  getItem(scope: ReadScope, itemId: string): Promise<ScopedItem | null>;
  getItems(scope: ReadScope, itemIds: readonly string[]): Promise<readonly ScopedItem[]>;
  listItems(scope: ReadScope, query: StoreListItemsQuery): Promise<StoreListItemsResult>;
  /** Returns live, non-Secret item IDs matching `filter`. */
  listMatchingItemIds(scope: ReadScope, filter?: ItemFilter): Promise<ReadonlySet<string>>;
  listConversations(
    scope: ReadScope,
    query: StoreListConversationsQuery,
  ): Promise<readonly ConversationCard[]>;
  listFolders(scope: ReadScope, query: StoreListFoldersQuery): Promise<readonly FolderCard[]>;
  countItems(
    scope: ReadScope,
    filter: ItemFilter,
    groupBy?: ListGroupBy,
  ): Promise<{ readonly exact_count: number; readonly buckets: readonly CountBucket[] }>;
  getConversationWindow(
    scope: ReadScope,
    conversationId: string,
    limit: number,
    beforeTimestampMs?: number,
  ): Promise<readonly ScopedItem[]>;
  getChunksForItem(scope: ReadScope, itemId: string): Promise<readonly Chunk[]>;
  searchFts(scope: ReadScope, query: StoreFtsQuery): Promise<StoreFtsResult>;
  searchVectors(scope: ReadScope, query: StoreVectorQuery): Promise<StoreVectorResult>;
  searchNames(
    scope: ReadScope,
    query: string,
    limit?: number,
    kinds?: readonly DisambiguationCandidate['kind'][],
  ): Promise<readonly DisambiguationCandidate[]>;
  getReplyEdges(scope: ReadScope, itemIds: readonly string[]): Promise<readonly ScopedEdge[]>;
  /**
   * Batched read of parent metadata and child attachment summaries for a page of item IDs (L0 Amendment 4).
   * Fills `parent_item_id`, `parent_title`, `attachment_count`, and `attachments` in one batched store read,
   * never one query per card. Calls `assertMintedReadScope(scope)` first (including for an empty list).
   * Omits missing, non-live, and Secret items; excludes non-live and Secret children from `attachment_count`
   * and `attachments`; sets `parent_title` to null when no live, non-Secret parent exists.
   * Child names and kinds (`AttachmentSummary`) are metadata and show at any minted scope; content stays under the scope.
   */
  getItemAttachments(
    scope: ReadScope,
    itemIds: readonly string[],
  ): Promise<ReadonlyMap<string, ItemAttachmentInfo>>;
  getCoverageStats(scope: ReadScope, filter?: ItemFilter): Promise<StoreCoverageStats>;

  // Accounts, conversations, folders, people
  upsertAccount(input: UpsertAccountInput): Promise<Account>;
  getAccount(accountId: string): Promise<Account | null>;
  listAccounts(filter?: {
    readonly source?: string;
    readonly status?: AccountStatus;
  }): Promise<readonly Account[]>;
  updateAccountHealth(accountId: string, patch: AccountHealthPatch): Promise<Account>;
  upsertConversation(input: UpsertConversationInput): Promise<Conversation>;
  upsertFolder(input: UpsertFolderInput): Promise<Folder>;
  upsertPerson(input: UpsertPersonInput): Promise<Person>;
  upsertIdentity(input: UpsertIdentityInput): Promise<Identity>;
  getPersonWithIdentities(
    personId: string,
  ): Promise<{ readonly person: Person; readonly identities: readonly Identity[] } | null>;
  findPeopleByQuery(query: string): Promise<readonly Person[]>;
  addPeopleExclusion(personAId: string, personBId: string): Promise<PeopleExclusion>;
  listPeopleExclusions(personId: string): Promise<readonly PeopleExclusion[]>;

  // Owner rules (raising rules update matching items in the same transaction, R40,
  // L0 Amendments 5 & 9).
  // Rule 3: `upsertOwnerRule`, `deleteOwnerRule`, and `undoOwnerRuleChange` are callable only
  // under `olympus/src/gate/` and `tools/migrate-v1/` (plus tests/conformance).
  // Parent-child item-rule propagation (Amendment 5):
  // - A tier rule that names one item (`target_kind: 'item'`) also covers that item's children,
  //   upward only: it can raise a child's level, never lower one.
  // - Marking an email Secure via `upsertOwnerRule` makes its attachments Secure in the same
  //   transaction.
  // - Removing that rule via `deleteOwnerRule` re-evaluates the parent and its children in the
  //   same transaction, letting each child fall back to its own judged level (subject to any
  //   other still-active rules and P10 Secret immutability).
  // - Lowering a parent item via an owner click (`target_kind: 'item'`, e.g. to Private) lowers
  //   only that parent item and leaves any Secure (or Secret) child at its own level.
  // Atomic undo ledger (Amendment 9):
  // - When `change` is passed to `upsertOwnerRule` or `deleteOwnerRule`, the Store writes the
  //   `changes` row (before and after worked out by the Store) in the same transaction and
  //   returns `change_id`.
  // - `undoOwnerRuleChange` restores the rule and marks the change undone in one transaction.
  upsertOwnerRule(input: UpsertOwnerRuleInput): Promise<{
    readonly rule: OwnerRule;
    readonly affected_item_count: number;
    readonly change_id?: string;
  }>;
  deleteOwnerRule(
    ruleId: string,
    change?: { readonly actor: ChangeActor; readonly op: string },
  ): Promise<{
    readonly deleted: boolean;
    readonly affected_item_count: number;
    readonly change_id?: string;
  }>;
  undoOwnerRuleChange(
    changeId: string,
    nowMs: number,
  ): Promise<{ readonly undone: boolean; readonly affected_item_count: number }>;
  listOwnerRules(filter?: {
    readonly target_kind?: OwnerRuleTargetKind;
    readonly target_id?: string;
    readonly rule_kind?: OwnerRuleKind;
  }): Promise<readonly OwnerRule[]>;

  // Derived queue "next work" reads and failure tracking (Plan 3.2, R9)
  nextPendingWork(
    stage: WorkStage,
    options: NextPendingWorkOptions,
  ): Promise<readonly PendingWorkItem[]>;
  recordWorkFailure(input: RecordWorkFailureInput): Promise<WorkFailure>;
  clearWorkFailure(itemId: string, stage: WorkStage): Promise<void>;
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
