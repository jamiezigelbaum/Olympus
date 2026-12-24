// Four core verbs' inputs and results, async wait shape (R36), and direct-send shapes (Plan 5.1, 6, 11.9).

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

export type TotalMatching = number | `${number}+`;

export type OmittedReason =
  | 'secure_withheld'
  | 'pending_extract'
  | 'truncated_to_link'
  | 'names_only'
  | 'unreadable'
  | 'sent_to_owner'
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

export interface AttachmentSummary {
  readonly item_id: string;
  readonly title: string | null;
  readonly media_kind: MediaKind;
  readonly extract_status: ExtractStatus;
  readonly secure: boolean;
}

// --- Verb 1: list ---

export type ListKind = 'items' | 'conversations' | 'folders' | 'count' | 'participants';
export type ListGroupBy = 'source' | 'folder' | 'chat' | 'person' | 'year';
export type ListSort = 'newest_saved' | 'newest_authored' | 'oldest_authored';

export type ParticipantRole = 'owner' | 'admin' | 'member';
export type ParticipantSource = 'roster' | 'observed';

export interface ConversationParticipant {
  readonly person_id: string;
  readonly display_name: string;
  readonly is_owner: boolean;
  readonly role: ParticipantRole;
  readonly source: ParticipantSource;
  readonly joined_at?: number | null;
}

export interface ListInput extends ItemFilter {
  kind?: ListKind;
  group_by?: ListGroupBy;
  sort?: ListSort;
  include_participants?: boolean;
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
  readonly participant_count?: number;
  readonly roster_complete?: boolean;
  readonly roster_synced_at?: number | null;
  readonly participants?: readonly ConversationParticipant[];
  readonly participants_truncated?: boolean;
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

export type WithheldBySource = Readonly<Partial<Record<TierSource, number>>>;

export interface ListResult {
  readonly kind: ListKind;
  readonly items?: readonly ItemCard[];
  readonly conversations?: readonly ConversationCard[];
  readonly folders?: readonly FolderCard[];
  readonly participants?: readonly ConversationParticipant[];
  readonly roster_complete?: boolean;
  readonly roster_synced_at?: number | null;
  readonly counts?: readonly CountBucket[];
  readonly counts_truncated?: boolean;
  readonly total_matching: TotalMatching;
  readonly exact_count?: number;
  readonly next_cursor: string | null;
  readonly candidates?: readonly DisambiguationCandidate[];
  readonly omitted_secure_count?: number;
  readonly withheld_by_source?: WithheldBySource;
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

export interface ReadInput {
  item_ids?: readonly string[];
  conversation_id?: string;
  last_n?: number;
  filter?: ItemFilter;
  order?: ReadOrder;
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
  readonly tier_source?: TierSource;
  readonly verbatim: boolean;
  readonly text: string | null;
  readonly start_char: number;
  readonly end_char: number;
  readonly total_chars: number;
  readonly heading: string | null;
  readonly omitted_reason?: OmittedReason;
  readonly exact_text_url?: string | null;
}

export interface DirectSendReceipt {
  readonly sent: true;
  readonly chars: number;
  readonly parts: number;
}

export interface DirectSendPart {
  readonly index: number;
  readonly total: number;
  readonly text: string;
}

export interface DirectSendAttachment {
  readonly filename: string;
  readonly mime_type: 'text/plain';
  readonly content: string;
}

export interface DirectSendHandoff {
  readonly delivery_id: string;
  readonly owner_target: string;
  readonly mode: 'inline_parts' | 'text_attachment';
  readonly parts: readonly DirectSendPart[];
  readonly attachment?: DirectSendAttachment;
}

export interface SecureUnitRef {
  readonly unit: string;
  readonly title: string | null;
}

export interface ReadResult {
  readonly items: readonly ReadItemPayload[];
  readonly messages?: readonly import('./types.ts').FormattedMessage[];
  readonly next_cursor?: string;
  readonly page_capped_reason?: 'response_size_budget';
  readonly direct_send?: DirectSendReceipt;
  readonly secure_marker?: string;
  readonly omitted_secure_count: number;
  readonly withheld_by_source?: WithheldBySource;
  readonly approval_required?: ApprovalPromptRef;
  readonly denied_reason?: string;
  readonly secure_units?: readonly SecureUnitRef[];
  readonly freshness?: FreshnessReport;
}

// --- Verb 3: search ---

export type SearchSort = 'relevance' | 'newest';

export interface SearchInput {
  query: string;
  filter?: ItemFilter;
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
  readonly tier_source?: TierSource;
  readonly snippet: string | null;
  readonly omitted_reason?: OmittedReason;
  readonly notice?: string;
  readonly span: CitationSpan;
  readonly heading: string | null;
  readonly replies_to: readonly ReplyContext[];
  readonly person_tag?: PersonMatchTag;
}

export interface SearchResult {
  readonly hits: readonly SearchHit[];
  readonly total_matching: TotalMatching;
  readonly facets: SearchFacets;
  readonly next_cursor?: string;
  readonly pool_capped: boolean;
  readonly degraded?: readonly SearchDegradation[];
  readonly candidates?: readonly DisambiguationCandidate[];
  readonly withheld_by_source?: WithheldBySource;
  readonly freshness?: FreshnessReport;
}

// --- Verb 4: answer ---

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
  readonly names_only_count: number;
  readonly stale_accounts: readonly StaleAccountRef[];
  readonly deep_read_sections_read?: number;
  readonly deep_read_truncated?: boolean;
  readonly omitted_secure_count?: number;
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
