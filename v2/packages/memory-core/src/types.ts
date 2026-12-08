// Core data types, numeric privacy levels, branded ReadScope, schema row types,
// ItemFilter, the four verbs' inputs/results, async wait shape (R36), and sender format (R42).

// --- Privacy levels (R6, R40, R45) ---

export const LEVEL_PRIVATE = 0 as const;
export const LEVEL_SECURE = 10 as const;
export const LEVEL_RESERVED_LOCAL = 20 as const;
export const LEVEL_SECRET = 30 as const;

export const LEVELS = {
  Private: LEVEL_PRIVATE,
  Secure: LEVEL_SECURE,
  ReservedLocal: LEVEL_RESERVED_LOCAL,
  Secret: LEVEL_SECRET,
} as const;

export type Level =
  | typeof LEVEL_PRIVATE
  | typeof LEVEL_SECURE
  | typeof LEVEL_RESERVED_LOCAL
  | typeof LEVEL_SECRET;

export type ReadableLevel =
  | typeof LEVEL_PRIVATE
  | typeof LEVEL_SECURE
  | typeof LEVEL_RESERVED_LOCAL;

export type LevelName = 'Private' | 'Secure' | 'Secret';

export function isLevel(value: unknown): value is Level {
  return (
    value === LEVEL_PRIVATE ||
    value === LEVEL_SECURE ||
    value === LEVEL_RESERVED_LOCAL ||
    value === LEVEL_SECRET
  );
}

export function levelLabel(level: Level): LevelName | 'Reserved' {
  switch (level) {
    case LEVEL_PRIVATE:
      return 'Private';
    case LEVEL_SECURE:
      return 'Secure';
    case LEVEL_RESERVED_LOCAL:
      return 'Reserved';
    case LEVEL_SECRET:
      return 'Secret';
  }
}

// --- Branded ReadScope (R15, check-boundaries rule 3) ---

declare const READ_SCOPE_BRAND: unique symbol;

export interface ReadScope {
  readonly [READ_SCOPE_BRAND]: true;
  readonly maxLevel: ReadableLevel;
  readonly callerId: string;
  readonly reason?: string;
}

/**
 * Constructs a Private-only (level 0) ReadScope. Any caller may construct one.
 */
export function createPrivateReadScope(callerId: string): ReadScope {
  if (!callerId.trim()) {
    throw new Error('ReadScope requires a non-empty callerId');
  }
  return Object.freeze({
    maxLevel: LEVEL_PRIVATE,
    callerId,
  }) as ReadScope;
}

/**
 * Sole constructor for a ReadScope with maxLevel > 0.
 * Enforced by check-boundaries rule 3: only `olympus/src/gate/**` may call this.
 * Secret (30) is never readable and is rejected at runtime.
 */
export function createElevatedReadScope(params: {
  readonly maxLevel: ReadableLevel;
  readonly callerId: string;
  readonly reason: string;
}): ReadScope {
  if (!params.callerId.trim()) {
    throw new Error('ReadScope requires a non-empty callerId');
  }
  if (!params.reason.trim()) {
    throw new Error('Elevated ReadScope requires a non-empty reason');
  }
  if (
    params.maxLevel !== LEVEL_PRIVATE &&
    params.maxLevel !== LEVEL_SECURE &&
    params.maxLevel !== LEVEL_RESERVED_LOCAL
  ) {
    throw new Error(`Invalid readable maxLevel for ReadScope: ${String(params.maxLevel)}`);
  }
  return Object.freeze({
    maxLevel: params.maxLevel,
    callerId: params.callerId,
    reason: params.reason,
  }) as ReadScope;
}

// --- Schema row types (Plan section 3.1, 0001_initial.sql) ---

export type AccountStatus =
  | 'active'
  | 'paused'
  | 'auth_error'
  | 'rate_limited'
  | 'needs_owner'
  | 'stale'
  | 'error';

export interface Account {
  readonly id: string;
  readonly source: string;
  readonly part: string;
  readonly external_account_id: string;
  readonly display_name: string;
  readonly status: AccountStatus;
  readonly cursor_json: string;
  readonly config_json: string;
  readonly last_success_at: number | null;
  readonly last_attempt_at: number | null;
  readonly next_attempt_at: number | null;
  readonly consecutive_failures: number;
  readonly last_error: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

export type ConversationKind = 'dm' | 'group' | 'channel' | 'thread' | 'topic';

export interface Conversation {
  readonly id: string;
  readonly account_id: string;
  readonly external_id: string;
  readonly parent_conversation_id: string | null;
  readonly kind: ConversationKind;
  readonly title: string;
  readonly last_item_at: number | null;
  readonly metadata_json: string;
}

export type GroupingKind = 'folder' | 'label' | 'tag' | 'notebook';
export type SyncMode = 'full' | 'names_only' | 'skip';

export interface Folder {
  readonly id: string;
  readonly account_id: string;
  readonly external_id: string;
  readonly grouping_kind: GroupingKind;
  readonly name: string;
  readonly parent_folder_id: string | null;
  readonly path: string | null;
  readonly sync_mode: SyncMode | null;
  readonly metadata_json: string;
}

export interface Person {
  readonly id: string;
  readonly display_name: string;
  readonly is_owner: boolean;
  readonly is_exchanged: boolean;
  readonly created_at: number;
  readonly updated_at: number;
}

export type IdentityKind = 'phone' | 'email' | 'handle' | 'provider_id' | (string & {});
export type IdentityNameSource = 'contact' | 'profile' | 'raw';

export interface Identity {
  readonly id: string;
  readonly person_id: string;
  readonly kind: IdentityKind;
  readonly value_norm: string;
  readonly display_name: string | null;
  readonly name_source: IdentityNameSource;
  readonly is_shared: boolean;
  readonly link_reason: string;
  readonly source: string;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface PeopleExclusion {
  readonly person_a_id: string;
  readonly person_b_id: string;
  readonly created_at: number;
}

export type MediaKind =
  | 'text'
  | 'audio'
  | 'image'
  | 'document'
  | 'bookmark'
  | 'email'
  | 'video';

export type MessageKind = 'message' | 'reaction' | 'edit' | 'system';
export type ItemStatus = 'live' | 'superseded' | 'deleted';
export type TierSource = 'pending' | 'owner_rule' | 'judge' | 'manual' | 'secret_screen';
export type ExtractStatus = 'pending' | 'ready' | 'failed' | 'skipped';

export interface Item {
  readonly id: string;
  readonly account_id: string;
  readonly source: string;
  readonly part: string;
  readonly external_id: string;
  readonly parent_item_id: string | null;
  readonly conversation_id: string | null;
  readonly media_kind: MediaKind;
  readonly message_kind: MessageKind;
  readonly title: string | null;
  readonly sender_identity_id: string | null;
  readonly is_from_me: boolean;
  readonly forwarded_from: string | null;
  readonly quoted_author: string | null;
  readonly canonical_url: string | null;
  readonly body_text: string | null;
  readonly body_hash: string | null;
  readonly authored_at: number | null;
  readonly saved_at: number;
  readonly saved_at_estimated: boolean;
  readonly updated_at: number;
  readonly status: ItemStatus;
  readonly superseded_by: string | null;
  readonly deleted_at: number | null;
  readonly tier: Level;
  readonly tier_source: TierSource;
  readonly tier_model: string | null;
  readonly judge_version: string | null;
  readonly judged_hash: string | null;
  readonly judged_at: number | null;
  readonly screened_hash: string | null;
  readonly extract_status: ExtractStatus;
  readonly extract_partial: boolean;
  readonly extract_model: string | null;
  readonly extract_error: string | null;
  readonly metadata_json: string;
}

export interface ItemFolder {
  readonly item_id: string;
  readonly folder_id: string;
  readonly added_at: number;
}

export type ItemPersonRole = 'sender' | 'recipient' | 'participant' | 'owner_tagged';

export interface ItemPerson {
  readonly item_id: string;
  readonly person_id: string;
  readonly role: ItemPersonRole;
  readonly created_at: number;
}

export interface Chunk {
  readonly id: string;
  readonly item_id: string;
  readonly last_item_id: string | null;
  readonly chunk_index: number;
  readonly start_char: number;
  readonly end_char: number;
  readonly heading: string | null;
  readonly text: string;
  readonly text_hash: string;
  readonly media_path: string | null;
  readonly media_sha256: string | null;
  readonly embedding: Uint8Array | null;
  readonly embedding_model: string | null;
  readonly embedding_dim: number | null;
  readonly index_version: string;
  readonly created_at: number;
}

export type EdgeKind = 'replies_to';

export interface Edge {
  readonly src_id: string;
  readonly account_id: string;
  readonly dst_external_id: string;
  readonly dst_id: string | null;
  readonly kind: EdgeKind;
  readonly created_at: number;
}

export type OwnerRuleTargetKind =
  | 'source'
  | 'account'
  | 'folder'
  | 'conversation'
  | 'label'
  | 'tag'
  | 'notebook'
  | 'person'
  | 'item';

export type OwnerRuleKind = 'tier' | 'person_about' | 'person_correction';
export type OwnerRuleOrigin = 'dashboard' | 'agent' | 'migrator';

export interface OwnerRule {
  readonly id: string;
  readonly target_kind: OwnerRuleTargetKind;
  readonly target_id: string;
  readonly rule_kind: OwnerRuleKind;
  readonly tier: Level | null;
  readonly value_json: string;
  readonly source_origin: OwnerRuleOrigin;
  readonly created_at: number;
  readonly updated_at: number;
}

export type WorkStage = 'extract' | 'screen' | 'judge' | 'embed';

export interface WorkFailure {
  readonly item_id: string;
  readonly stage: WorkStage;
  readonly attempts: number;
  readonly next_attempt_at: number;
  readonly last_error: string;
  readonly parked: boolean;
}

export type ChangeActor = 'owner_agent' | 'owner_dashboard' | 'owner_cli';

export interface Change {
  readonly id: string;
  readonly actor: ChangeActor;
  readonly op: string;
  readonly target_kind: string;
  readonly target_id: string;
  readonly before_json: string;
  readonly after_json: string;
  readonly undone_at: number | null;
  readonly created_at: number;
}

export type SpendingJob =
  | 'sync'
  | 'sort'
  | 'answer'
  | 'embed'
  | 'rerank'
  | 'transcribe'
  | 'see';

export interface Spending {
  readonly id: string;
  readonly bucket: string;
  readonly job: SpendingJob | null;
  readonly model_short_name: string | null;
  readonly day_utc: string;
  readonly cost_microusd: number;
  readonly units: number;
  readonly created_at: number;
}

// --- Shared filter (Plan section 5.1) ---

export interface ItemFilter {
  source?: string | string[];
  account_id?: string;
  conversation_id?: string;
  conversation_query?: string;
  folder?: string;
  person?: string;
  author?: string;
  media_kind?: MediaKind | MediaKind[];
  date_field?: 'authored_at' | 'saved_at';
  after?: number;
  before?: number;
}

// --- Message format with senders (R42) ---

export interface ResolvedSender {
  readonly person_id: string | null;
  readonly identity_id: string | null;
  readonly is_from_me: boolean;
  readonly display_name: string;
  readonly name_source: IdentityNameSource | 'owner' | 'fallback';
  readonly forwarded_from?: string | null;
  readonly quoted_author?: string | null;
}

export interface FormattedMessage {
  readonly item_id: string;
  readonly timestamp_ms: number;
  readonly sender: ResolvedSender;
  readonly message_kind: MessageKind;
  readonly formatted_line: string | null;
  readonly text: string | null;
  readonly secure: boolean;
  readonly omitted_reason?: 'secure_withheld' | 'pending_extract' | 'deleted';
}

// --- Uniform async wait shape (R36) ---

export interface RunningResult {
  readonly status: 'running';
  readonly call_id: string;
  readonly stage?: string;
  readonly message?: string;
}

export type VerbOutcome<T> = ({ readonly status: 'done' } & T) | RunningResult;

// --- Four verbs: list, read, search, answer (Plan 5.1, 11.9) ---

export type TotalMatching = number | '1000+';

export interface DisambiguationCandidate {
  readonly kind: 'conversation' | 'folder' | 'person';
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
}

export interface ReadSpan {
  readonly item_id: string;
  readonly start_char: number;
  readonly end_char: number;
  readonly widen?: 'none' | 'section';
}

export interface ReadInput {
  item_ids?: readonly string[];
  conversation_id?: string;
  last_n?: number;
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
  readonly omitted_reason?: 'secure_withheld' | 'pending_extract' | 'truncated_to_link';
  readonly exact_text_url?: string | null;
}

export interface DirectSendReceipt {
  readonly sent: true;
  readonly chars: number;
  readonly parts: number;
}

export interface ReadResult {
  readonly items: readonly ReadItemPayload[];
  readonly messages?: readonly FormattedMessage[];
  readonly direct_send?: DirectSendReceipt;
  readonly secure_marker?: string;
  readonly omitted_secure_count: number;
  readonly approval_required?: ApprovalPromptRef;
  readonly denied_reason?: string;
}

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
  readonly sender: ResolvedSender | null;
  readonly conversation_id: string | null;
  readonly conversation_title: string | null;
  readonly authored_at: number | null;
  readonly saved_at: number;
  readonly canonical_url: string | null;
  readonly secure: boolean;
  readonly snippet: string | null;
  readonly span: CitationSpan;
  readonly heading: string | null;
  readonly replies_to: readonly ReplyContext[];
  readonly person_tag?: PersonMatchTag;
}

export interface SearchResult {
  readonly hits: readonly SearchHit[];
  readonly total_matching: TotalMatching;
  readonly facets: SearchFacets;
  /** Absent when no further hits remain. */
  readonly next_cursor?: string;
  /** True when a candidate pool was full, so "everything" cannot be promised. */
  readonly pool_capped: boolean;
  readonly candidates?: readonly DisambiguationCandidate[];
}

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
  readonly stale_accounts: readonly StaleAccountRef[];
  readonly deep_read_sections_read?: number;
  readonly deep_read_truncated?: boolean;
  readonly omitted_secure_count?: number;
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
}
