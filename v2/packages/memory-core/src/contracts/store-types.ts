// Store contract input, query, and result types (Plan 3.1, 3.2, R8, R9, R10, R15, P10, P17, P21).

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
  ConversationParticipant,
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
  ParticipantRole,
  ParticipantSource,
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

export interface ChunkMemberInput {
  readonly item_id: string;
  readonly body_hash: string;
}

export type ChunkWriteRefusal =
  | 'stale_body'
  | 'stale_member'
  | 'member_not_eligible'
  | 'member_outside_conversation';

export interface UpsertChunkInput {
  readonly id?: string;
  readonly last_item_id?: string | null;
  readonly chunk_index: number;
  readonly start_char: number;
  readonly end_char: number;
  readonly heading?: string | null;
  readonly text: string;
  readonly text_hash: string;
  readonly media_sha256?: string | null;
  readonly embedding?: Uint8Array | null;
  readonly embedding_model?: string | null;
  readonly embedding_dim?: number | null;
  readonly index_version: string;
  readonly members?: readonly ChunkMemberInput[];
}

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

export interface UpsertItemInput {
  readonly account_id: string;
  readonly source: string;
  readonly part?: string;
  readonly external_id: string;
  readonly parent_item_id?: string | null;
  readonly conversation_id?: string | null;
  readonly media_kind: MediaKind;
  readonly message_kind?: MessageKind;
  readonly title?: string | null;
  readonly sender_identity_id?: string | null;
  readonly is_from_me?: boolean;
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
  readonly extract_error?: ExtractErrorCode | null;
  readonly metadata_json?: string;
  readonly folder_ids?: readonly string[];
  readonly people?: readonly { readonly person_id: string; readonly role: ItemPersonRole }[];
  readonly reply_to_external_ids?: readonly string[];
  readonly chunks?: readonly UpsertChunkInput[];
  readonly original?: ItemOriginal | null;
}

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
  readonly original: 'local' | 'remote' | null;
}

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

export interface RecordExtractResultInput {
  readonly item_id: string;
  readonly extract_status: ExtractStatus;
  readonly body_text?: string | null;
  readonly body_hash?: string | null;
  readonly extract_partial?: boolean;
  readonly extract_model?: string | null;
  readonly extract_error?: ExtractErrorCode | null;
  readonly chunks?: readonly UpsertChunkInput[];
}

export interface ImportSettledItemInput extends UpsertItemInput {
  readonly settled_tier: Level;
  readonly settled_tier_source: TierSource;
  readonly tier_model?: string | null;
  readonly judge_version?: string | null;
  readonly judged_hash?: string | null;
  readonly judged_at?: number | null;
  readonly screened_hash?: string | null;
}

export type ImportKeptByRule =
  | { readonly reason: 'would_lower'; readonly rule_id: string }
  | { readonly reason: 'no_deciding_rule' };

export interface ImportSettledItemResult extends UpsertItemResult {
  readonly kept_by_rule: ImportKeptByRule | null;
}

export interface ImportedItemKey {
  readonly account_id: string;
  readonly source: string;
  readonly part?: string;
  readonly external_id: string;
}

export interface ImportedItemInspection {
  readonly item_id: string;
  readonly tier: Level;
  readonly status: ItemStatus;
  readonly holds: {
    readonly text: boolean;
    readonly pieces: boolean;
    readonly vectors: boolean;
    readonly vector_count: number;
    readonly search_rows: boolean;
  };
}

export interface ItemLevelReason {
  readonly item_id: string;
  readonly status: ItemStatus;
  readonly tier: Level;
  readonly tier_source: TierSource;
  readonly rule: OwnerRule | null;
  readonly tier_model: string | null;
  readonly judge_version: string | null;
}

export interface ReplaceChunksInput {
  readonly item_id: string;
  readonly expected_body_hash: string;
  readonly chunks: readonly UpsertChunkInput[];
}

export interface ReplaceChunksResult {
  readonly applied: boolean;
  readonly reason?: ChunkWriteRefusal;
}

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
  readonly content_withheld: boolean;
  readonly body_chars: number;
  readonly resolved_sender: ResolvedSender | null;
  readonly conversation_title: string | null;
  readonly folder_names: readonly string[];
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
  readonly include_participants?: boolean;
  readonly limit: number;
  readonly cursor?: string;
}

export interface UpsertConversationParticipantsInput {
  readonly conversation_id: string;
  readonly participants: readonly {
    readonly person_id: string;
    readonly role?: ParticipantRole;
    readonly joined_at?: number | null;
  }[];
  readonly source: ParticipantSource;
  readonly replace_roster?: boolean;
  readonly updated_at?: number;
}

export interface StoreListParticipantsQuery {
  readonly filter?: ItemFilter;
  readonly limit: number;
  readonly cursor?: string;
}

export interface StoreListParticipantsResult {
  readonly participants: readonly ConversationParticipant[];
  readonly roster_complete?: boolean;
  readonly roster_synced_at?: number | null;
  readonly total_matching: TotalMatching;
  readonly next_cursor: string | null;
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

export interface StoreChunkWindow {
  readonly from_char?: number;
  readonly to_char?: number;
  readonly limit: number;
}

export interface StoreTitleQuery {
  readonly query: string;
  readonly filter?: ItemFilter;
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
  readonly match_any?: boolean;
}

export interface StoreFtsHit {
  readonly item_id: string;
  readonly chunk_id: string;
  readonly rank: number;
  readonly start_char: number;
  readonly end_char: number;
  readonly heading: string | null;
  readonly tier: Level;
  readonly content_withheld: boolean;
  readonly snippet: string | null;
}

export interface StoreFtsResult {
  readonly hits: readonly StoreFtsHit[];
  readonly next_cursor?: string;
}

export interface StoreVectorQuery {
  readonly vector: Float32Array;
  readonly limit: number;
  readonly filter?: ItemFilter;
  readonly signal?: AbortSignal;
  readonly maxDurationMs?: number;
}

export interface StoreVectorHit {
  readonly item_id: string;
  readonly chunk_id: string;
  readonly score: number;
  readonly start_char: number;
  readonly end_char: number;
  readonly heading: string | null;
  readonly tier: Level;
  readonly content_withheld: boolean;
  readonly snippet: string | null;
}

export interface StoreVectorResult {
  readonly hits: readonly StoreVectorHit[];
  readonly truncated?: boolean;
}

export interface ScopedEdge {
  readonly src_id: string;
  readonly dst_id: string;
  readonly kind: 'replies_to';
  readonly effective_tier: Level;
  readonly content_withheld: boolean;
}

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
  readonly alias_external_ids?: readonly string[];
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
  readonly default_sync_mode?: SyncMode | null;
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
  readonly source: string;
}

export type JoinPeopleResult =
  | { readonly status: 'joined'; readonly affected_item_count: number }
  | { readonly status: 'same' }
  | { readonly status: 'refused'; readonly reason: 'excluded' | 'not_found' | 'from_is_owner' };

export interface UpsertOwnerRuleInput {
  readonly id?: string;
  readonly target_kind: OwnerRuleTargetKind;
  readonly target_id: string;
  readonly rule_kind: OwnerRuleKind;
  readonly tier?: Level | null;
  readonly value_json?: string;
  readonly source_origin: OwnerRuleOrigin;
  readonly change?: { readonly actor: ChangeActor; readonly op: string };
}

export interface SetOwnerRuleChange {
  readonly kind: 'set_rule';
  readonly rule: UpsertOwnerRuleInput;
  readonly summary?: string;
}

export interface DeleteOwnerRuleChange {
  readonly kind: 'delete_rule';
  readonly rule_id: string;
  readonly summary?: string;
}

export interface UndoOwnerRuleChange {
  readonly kind: 'undo';
  readonly change_id?: string;
  readonly summary?: string;
}

export type OwnerRuleChange = SetOwnerRuleChange | DeleteOwnerRuleChange | UndoOwnerRuleChange;

export interface OwnerRuleChangeCheck {
  readonly found: boolean;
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

export type JudgeWorkLane = 'short' | 'long';
export type ExtractWorkLane = 'fast' | 'media';

export const JUDGE_SHORT_ITEM_MAX_CHARS = 2_000; // number-ok: short single-window item threshold for judge lane & batching

export interface PendingJudgeScope {
  readonly source?: string;
  readonly account_id?: string;
  readonly conversation_id?: string;
}

export interface NextPendingWorkOptions {
  readonly limit: number;
  readonly now_ms: number;
  readonly priority_item_ids?: readonly string[];
  readonly source?: string;
  readonly account_id?: string;
  readonly conversation_id?: string;
  readonly lane?: JudgeWorkLane;
  readonly extract_lane?: ExtractWorkLane;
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
  readonly original?: ItemOriginal;
}

export interface RecordWorkFailureInput {
  readonly item_id: string;
  readonly stage: WorkStage;
  readonly error: WorkFailureCode;
  readonly now_ms: number;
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

export interface ApplyFolderMembersInput {
  readonly account_id: string;
  readonly folder_external_id: string;
  readonly part: string;
  readonly item_external_ids: readonly string[];
  readonly listing: string;
  readonly last: boolean;
}

export interface ApplyFolderMembersResult {
  readonly stamped: number;
  readonly skipped: number;
  readonly removed: number;
}

export interface IngestionSourceSummary {
  readonly source: string;
  readonly total: number;
  readonly ready: number;
  readonly pending: number;
  readonly skipped: number;
  readonly failed: number;
  readonly parked: number;
}

export interface IngestionReasonBucket {
  readonly reason: string | null;
  readonly source: string;
  readonly media_kind: MediaKind;
  readonly has_original: boolean;
  readonly count: number;
}

export interface IngestionParkedBucket {
  readonly stage: WorkStage;
  readonly last_error: WorkFailureCode;
  readonly source: string;
  readonly media_kind: MediaKind;
  readonly count: number;
  readonly max_requeue_count: number;
}

export interface ReconcileIngestionResult {
  readonly extractor_version: string;
  readonly previous_extractor_version: string | null;
  readonly reconciler_version: number;
  readonly version_changed: boolean;
  readonly reconciled_at: number;
  readonly silent_skips_labeled_names_only: number;
  readonly silent_skips_requeued: number;
  readonly silent_skips_labeled_typed: number;
  readonly promoted_names_only_requeued: number;
  readonly mismapped_skips_requeued: number;
  readonly sandbox_failures_requeued: number;
  readonly parked_unparked: number;
  readonly parked_skipped_unsupported: number;
  readonly version_upgrade_requeued: number;
  readonly work_owed_repaired: number;
  readonly total_requeued: number;
}

export interface ReconcileIngestionInput {
  readonly extractor_version: string;
  readonly now_ms: number;
  readonly sandbox_available: boolean;
  readonly transcribe_available: boolean;
  readonly see_available: boolean;
  readonly supports?: (mimeType: string, filename?: string) => boolean;
  readonly can_fetch_original_source?: (source: string) => boolean;
  readonly force?: boolean;
}

export interface IngestionReconcileState {
  readonly extractor_version: string;
  readonly reconciler_version: number;
  readonly last_reconciled_at: number | null;
  readonly last_summary: ReconcileIngestionResult | null;
}

export interface IngestionAuditReport {
  readonly total_live_items: number;
  readonly by_status: {
    readonly ready: number;
    readonly pending: number;
    readonly skipped: number;
    readonly failed: number;
  };
  readonly accounting_balanced: boolean;
  readonly silent_skip_count: number;
  readonly skipped_with_original_unexplained_count: number;
  readonly recoverable_failed_count: number;
  readonly parked_failure_count: number;
  readonly pending_not_in_work_owed: number;
  readonly work_owed_not_pending: number;
  readonly by_source: readonly IngestionSourceSummary[];
  readonly skip_reasons: readonly IngestionReasonBucket[];
  readonly failure_reasons: readonly IngestionReasonBucket[];
  readonly parked_failures: readonly IngestionParkedBucket[];
  readonly reconcile_state: IngestionReconcileState;
}

export interface PruneFilteredItemsInput {
  readonly source?: string;
  readonly account_id?: string;
  readonly folder_id?: string;
  readonly include_junk?: boolean;
  readonly include_skipped_folders?: boolean;
  readonly dry_run?: boolean;
  readonly max_items?: number;
}

export interface PruneFilteredItemsResult {
  readonly dry_run: boolean;
  readonly matched_junk_items: number;
  readonly matched_skipped_folder_items: number;
  readonly deleted_items: number;
  readonly has_more: boolean;
  readonly originals_owed: number;
  readonly media_owed: number;
  readonly clear_owed_since: number | null;
}

export interface FolderTreeNode {
  readonly folder_id: string;
  readonly external_id: string;
  readonly grouping_kind: GroupingKind;
  readonly name: string;
  readonly path: string | null;
  readonly parent_folder_id: string | null;
  readonly has_children: boolean;
  readonly direct_item_count: number;
  readonly subtree_item_count: number;
  readonly sync_mode: SyncMode | null;
  readonly effective_sync_mode: SyncMode | null;
  readonly inherited_sync_mode: SyncMode | null;
  readonly inherited_from_name: string | null;
  readonly has_mixed_descendants: boolean;
}

export interface FolderTreeBreadcrumb {
  readonly folder_id: string;
  readonly name: string;
  readonly path: string | null;
}

export interface FolderTreeException {
  readonly folder_id: string;
  readonly name: string;
  readonly path: string | null;
  readonly sync_mode: SyncMode;
  readonly parent_folder_id: string | null;
}

export interface FolderTreeLevelInput {
  readonly account_id: string;
  readonly parent_folder_id?: string | null;
  readonly limit?: number;
}

export interface FolderTreeLevel {
  readonly account_id: string;
  readonly hierarchical: boolean;
  readonly current_folder: FolderTreeNode | null;
  readonly breadcrumbs: readonly FolderTreeBreadcrumb[];
  readonly folders: readonly FolderTreeNode[];
  readonly exceptions: readonly FolderTreeException[];
  readonly total_children: number;
  readonly has_more: boolean;
}
