// Store contract input, query, and result types (Plan 3.1, 3.2, R8, R9, R10, R15, P10, P17, P21).
// Split from `contracts/store.ts` to stay well under the Rule 8 800-line ceiling; re-exported by `contracts/store.ts`.

import type { SortVerdictLevel } from './model-provider.ts';
import type {
  AccountErrorCode,
  LinkReasonCode,
  AccountStatus,
  WorkFailureCode,
  AttachmentSummary,
  ChangeActor,
  ConversationCard,
  ConversationKind,
  ExtractErrorCode,
  ExtractStatus,
  FolderCard,
  GroupingKind,
  IdentityKind,
  IdentityNameSource,
  Item,
  ItemFilter,
  ItemPersonRole,
  ItemStatus,
  Level,
  ListSort,
  MediaKind,
  MessageKind,
  OwnerRule,
  OwnerRuleKind,
  OwnerRuleOrigin,
  OwnerRuleTargetKind,
  ResolvedSender,
  SearchFacets,
  SearchSort,
  SpendingJob,
  StaleAccountRef,
  SyncMode,
  TierSource,
  TotalMatching,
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
 * - `members` holds at most `CHAT_STRETCH_MAX_MESSAGES` items; more is a `RangeError` before
 *   anything is written (L0 Amendment 31).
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
  /**
   * Exactly 64 lowercase hex characters, or the write is refused with a `RangeError` before
   * anything is written (L0 Amendment 32). The store fills the chunk's `media_path` from
   * `mediaCachePath`; no caller gives a path.
   */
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
 * What the store keeps about an item's original file (L0 Amendment 18). Plumbing for the
 * extract stage and for release; never returned by a scoped read, a card, a hit or a payload.
 * 'local': the bytes are in this account's originals folder under the item's id
 * (accountOriginalPath). No path is stored.
 * 'remote': the bytes are fetched from `url` through the account's signed http when the
 * extract stage needs them, and are not kept.
 */
export type ItemOriginal =
  | {
      readonly kind: 'local';
      readonly mime_type: string;
      readonly filename?: string;
      readonly size_bytes?: number;
    }
  | {
      readonly kind: 'remote';
      readonly url: string;
      readonly mime_type: string;
      readonly filename?: string;
      readonly size_bytes?: number;
    };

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
  /**
   * A write with `saved_at_estimated: true` never replaces the save date of an item the store
   * already holds (L0 Amendment 38).
   */
  readonly saved_at_estimated?: boolean;
  readonly status?: ItemStatus;
  readonly superseded_by?: string | null;
  readonly deleted_at?: number | null;
  readonly extract_status?: ExtractStatus;
  readonly extract_partial?: boolean;
  readonly extract_model?: string | null;
  readonly extract_error?: ExtractErrorCode | null;
  readonly metadata_json?: string;
  /**
   * Absent: the item's folders stay as they are (L0 Amendment 38). A list replaces them; an empty
   * list clears them.
   */
  readonly folder_ids?: readonly string[];
  readonly people?: readonly { readonly person_id: string; readonly role: ItemPersonRole }[];
  /**
   * Deterministic reply edges (`kind: 'replies_to'`), including reactions pointing at their
   * target message (L0 Amendment 7). May name an `external_id` not in the store.
   */
  readonly reply_to_external_ids?: readonly string[];
  /** Same member checks as `replaceChunks` hold when chunks ride on `upsertItem` (Amendment 9). */
  readonly chunks?: readonly UpsertChunkInput[];
  /** undefined: keep what the item has. null: the item has no original from now on. */
  readonly original?: ItemOriginal | null;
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
  /** What the item has after this write. null: none, or released by this write. */
  readonly original: 'local' | 'remote' | null;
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
  readonly extract_error?: ExtractErrorCode | null;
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

/**
 * Why an import wrote a rule on the item itself (L0 Amendment 58). Ids and codes only.
 * - `would_lower`: the rules in place answer below the settled level; `rule_id` is the rule that
 *   would have decided.
 * - `no_deciding_rule`: a v1 `manual` or `owner_rule` level that no rule decides.
 */
export type ImportKeptByRule =
  | { readonly reason: 'would_lower'; readonly rule_id: string }
  | { readonly reason: 'no_deciding_rule' };

/** What `importSettledItem` returns: `upsertItem`'s receipt and whether the import kept the level. */
export interface ImportSettledItemResult extends UpsertItemResult {
  /** null: the import wrote no rule. Otherwise why it wrote the one rule on the item. */
  readonly kept_by_rule: ImportKeptByRule | null;
}

/**
 * Why an item has its level (L0 Amendment 48), read in one statement from the store's one resolver.
 * `rule` is the owner rule the resolver's order picked, or null when no rule decided (`judge`,
 * `pending`, `secret_screen`). When it is not null, `rule.tier === tier`.
 */
export interface ItemLevelReason {
  readonly item_id: string;
  readonly status: ItemStatus;
  readonly tier: Level;
  readonly tier_source: TierSource;
  readonly rule: OwnerRule | null;
  readonly tier_model: string | null;
  readonly judge_version: string | null;
}

/** The fields a write names an item by (L0 Amendment 47 part 2). */
export interface ImportedItemKey {
  readonly account_id: string;
  readonly source: string;
  readonly part?: string;
  readonly external_id: string;
}

/**
 * What the store holds for one imported item, as four booleans and no string but ids
 * (L0 Amendment 47 part 2).
 * `text`: the row holds a column an ended row may not hold.
 * `pieces`: the item has a piece.
 * `vectors`: a piece of it has a vector, in the table or in the index.
 * `search_rows`: it has a full-text row or a name row.
 */
export interface ImportedItemInspection {
  readonly item_id: string;
  readonly tier: Level;
  readonly status: ItemStatus;
  readonly holds: {
    readonly text: boolean;
    readonly pieces: boolean;
    readonly vectors: boolean;
    readonly search_rows: boolean;
  };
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
}

export interface ScopedItem extends Item {
  /** True when the scope withholds this row's content. */
  readonly content_withheld: boolean;
  /**
   * The length of `body_text` as `start_char` and `end_char` count it (a JavaScript string's
   * `length`); 0 when the store holds no text for the item. Metadata, like a file's size: the
   * same at every scope, also on a row whose content the scope withholds. Written by the one
   * statement that writes `body_text`, never worked out at read time (L0 Amendment 30).
   */
  readonly body_chars: number;
  /** Resolved sender projection from identities/people (Plan 8, R42). */
  readonly resolved_sender: ResolvedSender | null;
  /** Resolved conversation title when conversation_id is set. */
  readonly conversation_title: string | null;
  /** Resolved folder/label/tag/notebook names attached to this item. */
  readonly folder_names: readonly string[];
  /**
   * True exactly when the item has no text and a folder that holds it is stored by name only:
   * the folder's own `sync_mode`, or the nearest ancestor's that sets one. Worked out by the
   * store in the read. No caller matches folder names.
   */
  readonly names_only: boolean;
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

export interface StoreListConversationsResult {
  readonly conversations: readonly ConversationCard[];
  readonly total_matching: TotalMatching;
  readonly next_cursor: string | null;
}

export interface StoreListFoldersQuery {
  readonly filter?: ItemFilter;
  readonly limit: number;
  readonly cursor?: string;
}

export interface StoreListFoldersResult {
  readonly folders: readonly FolderCard[];
  readonly total_matching: TotalMatching;
  readonly next_cursor: string | null;
}

/** Window and bound for `Store.getChunksForItem` (L0 Amendment 30). */
export interface StoreChunkWindow {
  /** Only chunks that end after this position. Default 0. */
  readonly from_char?: number;
  /** Only chunks that start before this position. Default: no upper end. */
  readonly to_char?: number;
  readonly limit: number;
}

export interface StoreTitleQuery {
  readonly query: string;
  readonly filter?: ItemFilter;
  /** Capped at `SEARCH_FTS_CANDIDATES`. */
  readonly limit: number;
}

export interface StoreTitleHit {
  readonly item_id: string;
  readonly rank: number;
}

export interface StoreTitleResult {
  readonly hits: readonly StoreTitleHit[];
}

export interface StoreSearchCountQuery {
  readonly query: string;
  readonly filter?: ItemFilter;
}

export interface StoreSearchCount {
  readonly total_matching: TotalMatching;
  readonly facets: SearchFacets;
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
  /** Null whenever the scope withholds this chunk's content. */
  readonly heading: string | null;
  /** The chunk's level (the highest among its members), not the item's. */
  readonly tier: Level;
  /** True when the scope withholds this chunk's content. */
  readonly content_withheld: boolean;
  /** Null whenever the scope withholds this chunk's content. */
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
}

/**
 * Scoped vector search hit (L0 Amendments 9 & 26).
 * For a chunk above the reader's level, the hit carries ids, score, offsets, the chunk's level
 * (`tier`), and `content_withheld: true`, and never text, a snippet, or a heading
 * (`snippet: null`, `heading: null`). `getChunksForItem` returns no such chunk. Nothing exists
 * for Secret.
 */
export interface StoreVectorHit {
  readonly item_id: string;
  readonly chunk_id: string;
  readonly score: number;
  readonly start_char: number;
  readonly end_char: number;
  /** Null whenever the scope withholds this chunk's content. */
  readonly heading: string | null;
  /** The chunk's level (the highest among its members). */
  readonly tier: Level;
  /** True when the scope withholds this chunk's content. */
  readonly content_withheld: boolean;
  /** Null whenever the scope withholds this chunk's content. */
  readonly snippet: string | null;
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
  readonly last_error?: AccountErrorCode | null;
}

export interface UpsertConversationInput {
  readonly id?: string;
  readonly account_id: string;
  readonly external_id: string;
  /** Other provider-stated ids for this same conversation (L0 Amendment 18). */
  readonly alias_external_ids?: readonly string[];
  readonly parent_conversation_id?: string | null;
  readonly kind: ConversationKind;
  /** Empty or blank: not known yet; never replaces a stored title (L0 Amendment 33). */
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
  readonly link_reason: LinkReasonCode;
  readonly source: string;
}

export interface IdentityKey {
  readonly kind: IdentityKind;
  readonly value_norm: string;
  /** Ignored for a strong kind. */
  readonly source: string;
}

export type JoinPeopleResult =
  | { readonly status: 'joined'; readonly affected_item_count: number }
  | { readonly status: 'same' }
  | { readonly status: 'refused'; readonly reason: 'excluded' | 'not_found' | 'from_is_owner' };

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

/** Set or replace an owner rule (including a single-item rule with `target_kind: 'item'`). */
export interface SetOwnerRuleChange {
  readonly kind: 'set_rule';
  readonly rule: UpsertOwnerRuleInput;
  readonly summary?: string;
}

/** Delete an existing owner rule by id (e.g. returning a grouping to "Judge each item"). */
export interface DeleteOwnerRuleChange {
  readonly kind: 'delete_rule';
  readonly rule_id: string;
  readonly summary?: string;
}

/** Undo a previously recorded owner-rule change (by id, or the latest undoable change when omitted). */
export interface UndoOwnerRuleChange {
  readonly kind: 'undo';
  readonly change_id?: string;
  readonly summary?: string;
}

/** Discriminated union of owner-rule mutations accepted by `Store.applyOwnerRuleChange` and `OwnerRuleWriter.apply`. */
export type OwnerRuleChange = SetOwnerRuleChange | DeleteOwnerRuleChange | UndoOwnerRuleChange;

export interface OwnerRuleChangeCheck {
  /** False for a delete or an undo that names something not there. */
  readonly found: boolean;
  /** Applying the change now would lower: see `Store.applyOwnerRuleChange`. */
  readonly lowers: boolean;
}

export type ApplyOwnerRuleChangeResult =
  | {
      readonly status: 'applied';
      readonly rule: OwnerRule | null;
      readonly affected_item_count: number;
      readonly change_id: string;
    }
  | { readonly status: 'needs_tap' }
  | { readonly status: 'not_found' };

export interface NextPendingWorkOptions {
  readonly limit: number;
  readonly now_ms: number;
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
  /** Present for stage 'extract' when the item has one. */
  readonly original?: ItemOriginal;
}

export interface RecordWorkFailureInput {
  readonly item_id: string;
  readonly stage: WorkStage;
  /** A code, never the words of whoever failed (L0 Amendment 42). */
  readonly error: WorkFailureCode;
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

/** One page of folder membership, as `Store.applyFolderMembers` takes it (L0 Amendment 38). */
export interface ApplyFolderMembersInput {
  readonly account_id: string;
  readonly folder_external_id: string;
  readonly part: string;
  /** At most `PUSH_BATCH_MAX_ITEMS`. */
  readonly item_external_ids: readonly string[];
  readonly listing: string;
  readonly last: boolean;
}

/** Three numbers, never a list (L0 Amendment 38). */
export interface ApplyFolderMembersResult {
  /** Named items the store holds that are now stamped with this listing. */
  readonly stamped: number;
  /** Named items the store does not hold; they gain the folder at the next pass. */
  readonly skipped: number;
  /** On `last`: items the folder was taken from because their stamp was not this listing. */
  readonly removed: number;
}
