// Four core verbs' inputs and results, async wait shape (R36), and direct-send shapes (Plan 5.1, 6, 11.9).
// Split from types.ts per freeze review section J to keep each file concise.

import type { FreshnessReport } from './contracts/queue.ts';
import type {
  AccountStatus,
  ConversationKind,
  ExtractStatus,
  GroupingKind,
  ItemFilter,
  MediaKind,
  MessageKind,
  ResolvedSender,
  SyncMode,
  TierSource,
} from './types.ts';

// --- Uniform async wait shape (R36) ---

export interface RunningResult {
  readonly status: 'running';
  readonly call_id: string;
  readonly stage?: string;
  readonly message?: string;
}

export type VerbOutcome<T> = ({ readonly status: 'done' } & T) | RunningResult;

// --- Shared verb response shapes ---

/** Exact count or capped sentinel derived from TOTAL_MATCHING_CAP (e.g. "1000+"). */
export type TotalMatching = number | `${number}+`;

/** Why a card, a hit or a read payload carries no text (L0 Amendments 26 & 30). One type, three places. */
export type OmittedReason =
  | 'secure_withheld'
  | 'pending_extract'
  | 'truncated_to_link'
  | 'names_only'
  /** No text because its extract failed or was skipped, and the item is not names-only. */
  | 'unreadable'
  /** Its text went to the owner by direct send and is not in this reply (L0 Amendment 40). */
  | 'sent_to_owner'
  /**
   * Its text was handed to the surface for direct send and the send has not been confirmed
   * (L0 Amendment 46, part 3).
   */
  | 'send_not_confirmed';

export type SearchDegradation = 'meaning_unavailable' | 'rerank_unavailable';

export interface DisambiguationCandidate {
  readonly kind: 'conversation' | 'folder' | 'person' | 'item';
  readonly id: string;
  readonly title: string;
  readonly source?: string;
  readonly detail?: string;
  readonly possibly_same?: boolean;
}

export interface ApprovalPromptRef {
  readonly approval_id: string;
  readonly approval_url: string;
  readonly expires_at: number;
  readonly summary: string;
}

/**
 * Metadata summary of a child item (e.g. an email attachment) returned on `read`
 * and batched store attachment reads (L0 Amendment 4).
 * Names and kinds are metadata and show at any minted scope; content stays under the scope.
 */
export interface AttachmentSummary {
  readonly item_id: string;
  readonly title: string | null;
  readonly media_kind: MediaKind;
  readonly extract_status: ExtractStatus;
  readonly secure: boolean;
}

// --- Verb 1: list ---

export type ListKind = 'items' | 'conversations' | 'folders' | 'count';
export type ListGroupBy = 'source' | 'folder' | 'chat' | 'person' | 'year';
export type ListSort = 'newest_saved' | 'newest_authored' | 'oldest_authored';

export interface ListInput extends ItemFilter {
  kind?: ListKind;
  group_by?: ListGroupBy;
  sort?: ListSort;
  limit?: number;
  cursor?: string;
  call_id?: string;
}

export interface ItemCard {
  readonly item_id: string;
  readonly source: string;
  readonly part: string;
  readonly account_id: string;
  readonly media_kind: MediaKind;
  readonly message_kind: MessageKind;
  readonly title: string | null;
  readonly parent_item_id: string | null;
  readonly parent_title: string | null;
  readonly attachment_count: number;
  readonly sender: ResolvedSender | null;
  readonly conversation_id: string | null;
  readonly conversation_title: string | null;
  readonly folder_names: readonly string[];
  readonly canonical_url: string | null;
  readonly authored_at: number | null;
  readonly saved_at: number;
  readonly saved_at_estimated: boolean;
  readonly secure: boolean;
  readonly tier_source: TierSource;
  readonly extract_status: ExtractStatus;
  readonly preview: string | null;
  /**
   * Present whenever `preview` is null and the reason is one of `OmittedReason`.
   * A Secure item's card never has a preview, at any scope, and says `secure_withheld`.
   */
  readonly omitted_reason?: OmittedReason;
}

export interface ConversationCard {
  readonly conversation_id: string;
  readonly account_id: string;
  readonly source: string;
  readonly kind: ConversationKind;
  readonly title: string;
  readonly parent_conversation_id: string | null;
  readonly last_item_at: number | null;
  readonly item_count: number;
}

export interface FolderCard {
  readonly folder_id: string;
  readonly account_id: string;
  readonly source: string;
  readonly grouping_kind: GroupingKind;
  readonly name: string;
  readonly path: string | null;
  readonly parent_folder_id: string | null;
  readonly sync_mode: SyncMode | null;
  readonly item_count: number;
}

export interface CountBucket {
  readonly key: string;
  readonly label: string;
  readonly count: number;
}

export interface ListResult {
  readonly kind: ListKind;
  readonly items?: readonly ItemCard[];
  readonly conversations?: readonly ConversationCard[];
  readonly folders?: readonly FolderCard[];
  readonly counts?: readonly CountBucket[];
  readonly total_matching: TotalMatching;
  readonly exact_count?: number;
  readonly next_cursor: string | null;
  readonly candidates?: readonly DisambiguationCandidate[];
  readonly omitted_secure_count?: number;
  readonly freshness?: FreshnessReport;
}

// --- Verb 2: read ---

export interface ReadSpan {
  readonly item_id: string;
  readonly start_char: number;
  readonly end_char: number;
  readonly widen?: 'none' | 'section';
}

export type ReadOrder = 'newest_first' | 'oldest_first';

/**
 * A read names its items one way (L0 Amendment 30): exactly one of `span`, `item_ids`,
 * `conversation_id`, `filter`. None, or more than one, is refused as invalid input, and the
 * refusal names the fields given. No form outranks another. `item_ids` holds at most
 * READ_MAX_ITEMS; an empty one names nothing and returns nothing.
 */
export interface ReadInput {
  item_ids?: readonly string[];
  conversation_id?: string;
  last_n?: number;
  /** Filtered message read (by chat, sender, person, date range, etc.) returned in `messages` up to window/text limits (freeze review section L). */
  filter?: ItemFilter;
  /** Ordering for filtered `read` calls (`'newest_first' | 'oldest_first'`). */
  order?: ReadOrder;
  /** Continuation cursor returned by a prior filtered `read` call. */
  cursor?: string;
  span?: ReadSpan;
  send_to_owner?: boolean;
  call_id?: string;
}

export interface ReadItemPayload {
  readonly item_id: string;
  readonly source: string;
  readonly part: string;
  readonly media_kind: MediaKind;
  readonly title: string | null;
  readonly parent_item_id: string | null;
  readonly parent_title: string | null;
  readonly attachments: readonly AttachmentSummary[];
  readonly sender: ResolvedSender | null;
  readonly authored_at: number | null;
  readonly saved_at: number;
  readonly canonical_url: string | null;
  readonly secure: boolean;
  readonly verbatim: boolean;
  readonly text: string | null;
  readonly start_char: number;
  readonly end_char: number;
  readonly total_chars: number;
  readonly heading: string | null;
  readonly omitted_reason?: OmittedReason;
  readonly exact_text_url?: string | null;
}

/** Exact agent-facing receipt returned when send_to_owner delivers directly (Plan 6, R18). */
export interface DirectSendReceipt {
  readonly sent: true;
  readonly chars: number;
  readonly parts: number;
}

/** Single formatted message part for host-only durable direct send (Plan 6, P8, P11). */
export interface DirectSendPart {
  readonly index: number;
  readonly total: number;
  readonly text: string;
}

/** Attachment payload when inline parts exceed DIRECT_SEND_MAX_INLINE_PARTS. */
export interface DirectSendAttachment {
  readonly filename: string;
  readonly mime_type: 'text/plain';
  readonly content: string;
}

/**
 * Host-only direct-send handoff produced by the engine from policy.json's owner target
 * (L0 Amendments 40, 46).
 * In a read reply that carries `direct_send_handoff`, the handed-over items' entries say
 * `send_not_confirmed` and the reply has no `direct_send` receipt. The surface sends,
 * acknowledges via `/v1/delivery/:delivery_id/ack` and gives the model the acknowledgement's
 * `result`, or, when it cannot acknowledge, the read's reply with this field removed; it composes
 * nothing (Amendment 40 stands). The model never sees `owner_target` or `parts`.
 */
export interface DirectSendHandoff {
  readonly delivery_id: string;
  readonly owner_target: string;
  readonly mode: 'inline_parts' | 'text_attachment';
  readonly parts: readonly DirectSendPart[];
  readonly attachment?: DirectSendAttachment;
}

export interface SecureUnitRef {
  /** `secureUnitKey` of the rows it stands for. */
  readonly unit: string;
  /** The chat's title for a chat, else the item's title. Metadata. */
  readonly title: string | null;
}

/**
 * `items` and `messages` hold one entry for every item the read resolved, at every scope and in
 * every delivery mode; an entry has its text or says why not (`omitted_reason`) (L0 Amendment 40).
 * In a read reply that carries `direct_send_handoff`, the handed-over items' entries say
 * `send_not_confirmed` and `direct_send` is absent; for a confirmed direct send, the
 * acknowledgement's `result` carries those entries at `sent_to_owner` with `direct_send`
 * (L0 Amendment 46, part 3).
 */
export interface ReadResult {
  readonly items: readonly ReadItemPayload[];
  readonly messages?: readonly import('./types.ts').FormattedMessage[];
  /** Absent when no further messages remain for a filtered `read` (freeze review section L). */
  readonly next_cursor?: string;
  readonly direct_send?: DirectSendReceipt;
  readonly secure_marker?: string;
  readonly omitted_secure_count: number;
  readonly approval_required?: ApprovalPromptRef;
  readonly denied_reason?: string;
  /** Present only on a probe: the distinct units of the rows above Private that the input resolves to, in the result's order of first appearance. */
  readonly secure_units?: readonly SecureUnitRef[];
  readonly freshness?: FreshnessReport;
}

// --- Verb 3: search ---

export type SearchSort = 'relevance' | 'newest';

export interface SearchInput {
  query: string;
  filter?: ItemFilter;
  /** `'newest'` orders the reranker's kept set by date, newest first. Defaults to `'relevance'`. */
  sort?: SearchSort;
  limit?: number;
  cursor?: string;
  call_id?: string;
}

export interface CitationSpan {
  readonly item_id: string;
  readonly start_char: number;
  readonly end_char: number;
  readonly canonical_url?: string | null;
}

export interface SearchFacetBucket {
  readonly key: string;
  readonly label: string;
  readonly count: TotalMatching;
}

export interface SearchFacets {
  readonly by_source: readonly SearchFacetBucket[];
  readonly by_year: readonly SearchFacetBucket[];
  readonly by_person: readonly SearchFacetBucket[];
  readonly by_folder: readonly SearchFacetBucket[];
}

export interface ReplyContext {
  readonly direction: 'parent' | 'reply';
  readonly item_id: string;
  readonly title: string | null;
  readonly sender: ResolvedSender | null;
  readonly authored_at: number | null;
  readonly secure: boolean;
  readonly snippet: string | null;
}

export type PersonMatchTag = 'sent_by' | 'mentions' | 'possibly_about';

export interface SearchHit {
  readonly item_id: string;
  readonly chunk_id: string | null;
  readonly score: number;
  readonly source: string;
  readonly part: string;
  readonly media_kind: MediaKind;
  readonly title: string | null;
  readonly parent_item_id: string | null;
  readonly parent_title: string | null;
  readonly attachment_count: number;
  readonly sender: ResolvedSender | null;
  readonly conversation_id: string | null;
  readonly conversation_title: string | null;
  readonly authored_at: number | null;
  readonly saved_at: number;
  readonly canonical_url: string | null;
  readonly secure: boolean;
  readonly snippet: string | null;
  /** Present whenever `snippet` is null and the reason is one of `OmittedReason`. */
  readonly omitted_reason?: OmittedReason;
  readonly span: CitationSpan;
  readonly heading: string | null;
  readonly replies_to: readonly ReplyContext[];
  readonly person_tag?: PersonMatchTag;
}

export interface SearchResult {
  readonly hits: readonly SearchHit[];
  /** The items whose text or name holds the query's words under the filter, from `Store.countSearchMatches`. */
  readonly total_matching: TotalMatching;
  readonly facets: SearchFacets;
  /** Absent when no further hits remain. */
  readonly next_cursor?: string;
  /**
   * True when the text pool or the name pool was full. The meaning pool is always full on a real
   * archive and is never the reason. False means every item whose text or name holds the words is
   * in the result, over its pages.
   */
  readonly pool_capped: boolean;
  /**
   * A configured `embed` or `rerank` job answered `unavailable`. The words search still answered.
   * Absent when nothing was degraded. An unconfigured job is not a degradation; any other failure
   * throws.
   */
  readonly degraded?: readonly SearchDegradation[];
  readonly candidates?: readonly DisambiguationCandidate[];
  readonly freshness?: FreshnessReport;
}

// --- Verb 4: answer ---

/**
 * An answer names its items one way (L0 Amendment 30): at most one of `item_ids`,
 * `conversation_id`, `filter`; none means everything. More than one is refused as invalid
 * input, and the refusal names the fields given. A chat with other conditions is written
 * inside `filter`. `item_ids` holds at most READ_MAX_ITEMS.
 */
export interface AnswerInput {
  question: string;
  item_ids?: readonly string[];
  filter?: ItemFilter;
  conversation_id?: string;
  deep_read?: boolean;
  call_id?: string;
}

export interface AnswerCitation {
  readonly item_id: string;
  readonly start_char: number;
  readonly end_char: number;
  readonly canonical_url: string | null;
  readonly title: string | null;
  readonly secure: boolean;
}

export interface StaleAccountRef {
  readonly account_id: string;
  readonly source: string;
  readonly display_name: string;
  readonly status: AccountStatus;
  readonly last_success_at: number | null;
}

export interface AnswerCoverage {
  readonly searched_sources: readonly string[];
  readonly items_considered: number;
  readonly pending_extract_count: number;
  readonly pending_judge_count: number;
  readonly parked_failure_count: number;
  readonly unreadable_count: number;
  readonly partial_extract_count: number;
  /** Items that matched by name and have no text because their folder is stored by name only. */
  readonly names_only_count: number;
  readonly stale_accounts: readonly StaleAccountRef[];
  readonly deep_read_sections_read?: number;
  readonly deep_read_truncated?: boolean;
  readonly omitted_secure_count?: number;
  /**
   * A configured `embed` or `rerank` job answered `unavailable`. The words search still answered.
   * Absent when nothing was degraded. An unconfigured job is not a degradation; any other failure
   * throws.
   */
  readonly degraded?: readonly SearchDegradation[];
}

export interface AnswerResult {
  readonly answer: string;
  readonly citations: readonly AnswerCitation[];
  readonly coverage: AnswerCoverage;
  readonly model_used: string;
  readonly secure: boolean;
  readonly secure_marker?: string;
  readonly truncated_at_turn_cap?: boolean;
  readonly continuation_hint?: string;
  readonly approval_required?: ApprovalPromptRef;
  readonly freshness?: FreshnessReport;
}
