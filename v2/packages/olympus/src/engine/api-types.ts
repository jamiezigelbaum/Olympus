// Engine local loopback HTTP API types (`/v1/*`, Plan 5.2, 6, 11.8, 11.10, 11.11, Amendments 44, 46).

import type {
  AccountStatus,
  AnswerInput,
  AnswerResult,
  ApprovalDecisionChannel,
  ApprovalPromptRef,
  AttachmentSummary,
  DirectSendHandoff,
  DisambiguationCandidate,
  ExtractorDoctorSnapshot,
  IngestionAuditReport,
  IngestEnvelope,
  ItemFilter,
  JudgePriorityTarget,
  Level,
  LimitName,
  LimitsResponse,
  ListInput,
  ListResult,
  ModelJobAssignment,
  NormalizedBatch,
  OwnerRule,
  OwnerRuleTargetKind,
  ReadInput,
  ReadOrder,
  ReadResult,
  ReconcileIngestionResult,
  ResolvedLimitEntry,
  SearchInput,
  SearchResult,
  SurfaceKind,
  SurfaceTokenRecord,
  SyncMode,
  TurnFacts,
  VerbOutcome,
} from '@olympus/memory-core';

import type { SecureSendMode } from '../contracts.ts';

export type {
  ApprovalDecisionChannel,
  AttachmentSummary,
  ItemFilter,
  LimitsResponse,
  ReadOrder,
  SecureSendMode,
};

// --- Canonical /v1 route paths ---

export const ENGINE_V1_ROUTES = {
  verbList: '/v1/verbs/list',
  verbRead: '/v1/verbs/read',
  verbSearch: '/v1/verbs/search',
  verbAnswer: '/v1/verbs/answer',
  itemOriginal: '/v1/items/:item_id/original',
  manage: '/v1/manage',
  approvals: '/v1/approvals',
  approvalCheck: '/v1/approvals/check',
  approvalById: '/v1/approvals/:approval_id',
  approvalDecide: '/v1/approvals/:approval_id/decide',
  deliveryAck: '/v1/delivery/:delivery_id/ack',
  ingest: '/v1/ingest',
  limits: '/v1/limits',
  status: '/v1/status',
  health: '/v1/health',
  unlockStatus: '/v1/unlock/status',
  unlockChallenge: '/v1/unlock/challenge',
  unlockVerifyPasskey: '/v1/unlock/verify-passkey',
  unlockVerifyPhrase: '/v1/unlock/verify-phrase',
  unlockRedeemLink: '/v1/unlock/redeem-link',
  unlockRevoke: '/v1/unlock/revoke',
  signInOpen: '/v1/sign-in/open',
  signInCallback: '/v1/sign-in/callback',
  signInCallbackRelay: '/oauth/callback/:source',
  signInSecret: '/v1/sign-in/secret',
  tokensList: '/v1/tokens',
  tokensIssue: '/v1/tokens',
  tokenRevoke: '/v1/tokens/:token_id/revoke',
} as const;

// --- Shared error envelope ---

export type ApiErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'bad_request'
  | 'unlock_required'
  | 'fresh_touch_required'
  | 'approval_required'
  | 'spending_cap_reached'
  | 'rate_limited'
  | 'model_error'
  | 'engine_unavailable'
  | 'internal_error';

export interface ApiErrorResponse {
  readonly ok: false;
  readonly error: {
    readonly code: ApiErrorCode;
    readonly message: string;
    readonly detail?: Readonly<Record<string, unknown>>;
  };
}

// --- /v1/verbs/{list,read,search,answer} ---

export interface VerbListRequest {
  readonly input: ListInput;
  readonly turn: TurnFacts;
}
export type VerbListResponse = VerbOutcome<ListResult>;

export interface VerbReadRequest {
  readonly input: ReadInput;
  readonly turn: TurnFacts;
}
export interface EngineReadResult extends ReadResult {
  readonly direct_send_handoff?: DirectSendHandoff;
}
export type VerbReadResponse = VerbOutcome<EngineReadResult>;

export interface VerbSearchRequest {
  readonly input: SearchInput;
  readonly turn: TurnFacts;
}
export type VerbSearchResponse = VerbOutcome<SearchResult>;

export interface VerbAnswerRequest {
  readonly input: AnswerInput;
  readonly turn: TurnFacts;
}

export interface ItemOriginalRequest {
  readonly turn: TurnFacts;
}
export type VerbAnswerResponse = VerbOutcome<AnswerResult>;

// --- /v1/manage/* (Plan 5.2: single tagged union for both Arm A and Arm B of M0 test 6) ---

export type ManageStatusOp = {
  readonly action: 'status';
  readonly detail?: 'summary' | 'full';
};

export type ManageDoctorOp = {
  readonly action: 'doctor';
  readonly fix?: boolean;
  readonly ingestion?: boolean;
};

export type ManageSetupOp = {
  readonly action: 'setup';
  readonly op:
    | 'connect_source'
    | 'disconnect_source'
    | 'delete_source'
    | 'rename_source'
    | 'set_folder_sync_mode'
    | 'list_folder_tree'
    | 'prune_filtered'
    | 'sync_now'
    | 'open_dashboard_link'
    | 'set_limit'
    | 'set_policy'
    | 'continue_spending_cap'
    | 'check_update'
    | 'update_now'
    | 'backup'
    | 'export_all'
    | 'prioritize_judge'
    | 'tunnel_info';
  readonly source?: string;
  readonly account_id?: string;
  readonly conversation_id?: string;
  readonly conversation?: string;
  readonly display_name?: string;
  readonly remove_accounts?: boolean;
  readonly limit_name?: LimitName;
  readonly limit_value?: number;
  readonly policy_prompt?: string;
  readonly secure_send_mode?: SecureSendMode;
  readonly bucket?: string;
  readonly new_daily_cap_microusd?: number;
  readonly output_path?: string;
  readonly out_dir?: string;
  readonly passphrase?: string;
  readonly include_media?: boolean;
  readonly include_credentials?: boolean;
  readonly ssh_host?: string;
  readonly local_port?: number;
  readonly folder_id?: string;
  readonly parent_folder_id?: string;
  readonly folder?: string;
  readonly sync_mode?: SyncMode | 'inherit';
  readonly include_junk?: boolean;
  readonly include_skipped_folders?: boolean;
  readonly dry_run?: boolean;
  readonly max_items?: number;
  readonly limit?: number;
  readonly after?: number;
  readonly before?: number;
  readonly top_level_only?: boolean;
  readonly clear?: boolean;
};

export type ManagePeopleOp = {
  readonly action: 'people';
  readonly op: 'list' | 'rename' | 'merge';
  readonly person_id?: string;
  readonly person?: string;
  readonly other_person_id?: string;
  readonly other_person?: string;
  readonly display_name?: string;
  readonly limit?: number;
};

export type ManagePrivacyOp = {
  readonly action: 'privacy';
  readonly op: 'set_item_level' | 'set_rule' | 'remove_rule' | 'inspect_item' | 'list_rules';
  readonly item_id?: string;
  readonly item?: string;
  readonly level?: Level;
  readonly target_kind?: OwnerRuleTargetKind;
  readonly target_id?: string;
  readonly target?: string;
  readonly rule_id?: string;
  readonly exclude_source_origin?: string;
  readonly limit?: number;
  readonly cursor?: string;
};

export type ManageUndoOp = {
  readonly action: 'undo';
  readonly change_id?: string;
};

export type ManageOperation =
  | ManageStatusOp
  | ManageDoctorOp
  | ManageSetupOp
  | ManagePrivacyOp
  | ManagePeopleOp
  | ManageUndoOp;

export type ManageAction = ManageOperation['action'];

export interface ManageRequest {
  readonly operation: ManageOperation;
  readonly turn: TurnFacts;
  readonly call_id?: string;
}

export interface DoctorCheck {
  readonly name: string;
  readonly status: 'ok' | 'warn' | 'fail';
  readonly message: string;
}

export interface DoctorExtractorEntry {
  readonly name: string;
  readonly capability_version: string;
  readonly supported_mime_count: number;
  readonly doctor?: ExtractorDoctorSnapshot;
}

export interface DoctorIngestionReport extends IngestionAuditReport {
  readonly extractors: readonly DoctorExtractorEntry[];
  readonly see_model_configured: boolean;
  readonly transcribe_model_configured: boolean;
  readonly reconciled?: ReconcileIngestionResult;
}

export type SignInStep =
  | { readonly kind: 'open_address'; readonly address: string }
  | { readonly kind: 'show_code'; readonly form: 'qr' | 'code'; readonly code: string }
  | { readonly kind: 'owner_step'; readonly step: 'app_registration_at_terminal' }
  | { readonly kind: 'done' };

export type ManageResult =
  | {
      readonly action: 'status';
      readonly summary: string;
      readonly data: StatusResponse;
    }
  | {
      readonly action: 'doctor';
      readonly summary: string;
      readonly checks: readonly DoctorCheck[];
      readonly passkeys: readonly PasskeySummary[];
      readonly ingestion?: DoctorIngestionReport;
    }
  | {
      readonly action: 'setup';
      readonly summary: string;
      readonly change_id?: string;
      readonly dashboard_url?: string;
      readonly approval_required?: ApprovalPromptRef;
      readonly candidates?: readonly DisambiguationCandidate[];
      readonly sign_in?: SignInStep;
      readonly detail?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly action: 'privacy';
      readonly summary: string;
      readonly change_id?: string;
      readonly rules?: readonly OwnerRule[];
      readonly next_cursor?: string;
      readonly approval_required?: ApprovalPromptRef;
      readonly candidates?: readonly DisambiguationCandidate[];
      readonly detail?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly action: 'people';
      readonly summary: string;
      readonly candidates?: readonly DisambiguationCandidate[];
      readonly detail?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly action: 'undo';
      readonly summary: string;
      readonly undone_change_id?: string;
      readonly approval_required?: ApprovalPromptRef;
    };

export type ManageResponse = VerbOutcome<ManageResult>;

// --- /v1/approvals/* (Plan 6, 11.8, 11.11, R18) ---

export type ApprovalKind =
  | 'send_secure'
  | 'lower_level'
  | 'connect_source'
  | 'delete_source'
  | 'continue_spending_cap'
  | 'raise_privacy_limit'
  | 'scheduled_job_grant'
  | 'switch_to_send_it'
  | 'update_now'
  | 'backup'
  | 'export_all';

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

export interface ApprovalRecord {
  readonly approval_id: string;
  readonly kind: ApprovalKind;
  readonly status: ApprovalStatus;
  readonly request_hash: string;
  readonly caller_label: string;
  readonly summary: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly created_at: number;
  readonly expires_at: number;
  readonly decided_at: number | null;
  readonly decided_by?: ApprovalDecisionChannel;
}

export interface ListApprovalsResponse {
  readonly approvals: readonly ApprovalRecord[];
}

export interface GetApprovalResponse {
  readonly approval: ApprovalRecord;
}

export interface DecideApprovalRequest {
  readonly decision: 'approve' | 'deny';
  readonly channel: ApprovalDecisionChannel;
  readonly turn?: TurnFacts;
}

export interface DecideApprovalResponse {
  readonly approval: ApprovalRecord;
}

export type ApprovalCheckRequest =
  | { readonly verb: 'read'; readonly input: ReadInput; readonly turn: TurnFacts }
  | { readonly verb: 'answer'; readonly input: AnswerInput; readonly turn: TurnFacts }
  | { readonly verb: 'manage'; readonly operation: ManageOperation; readonly turn: TurnFacts };

export interface ApprovalCheckResponse {
  readonly approval_required?: ApprovalPromptRef;
}

// --- /v1/delivery/:delivery_id/ack (Plan 6, P8, P11, L0 Amendment 46, part 3) ---

export interface DeliveryAckRequest {
  readonly status: 'sent' | 'failed';
  readonly error?: string;
  readonly parts_sent?: number;
  readonly turn?: TurnFacts;
}

export const DELIVERY_ACK_REFUSAL_CODES = {
  unknown_delivery: 'the gate holds no pending delivery record for this id',
  expired: 'the delivery record window has passed',
  caller_mismatch: 'the caller token does not match the token that received the handoff',
} as const;
export type DeliveryAckRefusalCode = keyof typeof DELIVERY_ACK_REFUSAL_CODES;

export interface DeliveryAckResponse {
  readonly acknowledged: true;
  readonly result: ReadResult;
}

// --- /v1/ingest (Plan 11.8, 11.10, R31, L0 Amendment 21) ---

export type {
  IngestEnvelope,
  IngestHandler,
  IngestItemError,
  IngestResponse,
} from '@olympus/memory-core';

export interface IngestRequest extends IngestEnvelope {
  readonly batch: NormalizedBatch;
}

// --- /v1/limits (L0 Amendment 46, part 1) ---

// --- /v1/status (Plan 5.2, 10, 11.8, 13, L0 Amendment 46, part 2) ---

export type NeedsYouKind =
  | 'reconnect_source'
  | 'pending_approval'
  | 'spending_cap'
  | 'retry_model_download';

export interface NeedsYouItem {
  readonly id: string;
  readonly kind: NeedsYouKind;
  readonly title: string;
  readonly detail: string;
  readonly action_label: string;
  readonly target_id: string;
}

export interface StatusSourceEntry {
  readonly account_id: string;
  readonly source: string;
  readonly part: string;
  readonly display_name: string;
  readonly status: AccountStatus;
  readonly last_success_at: number | null;
  readonly item_count: number;
  readonly pending_extract: number;
  readonly pending_judge: number;
  readonly parked_failures: number;
  readonly oldest_authored_at?: number | null;
  readonly newest_authored_at?: number | null;
  readonly has_conversations?: boolean;
  readonly has_folders?: boolean;
}

export interface StatusSpendingEntry {
  readonly bucket: string;
  readonly day_utc: string;
  readonly spent_microusd: number;
  readonly cap_microusd: number | null;
  readonly cap_reached: boolean;
}

export interface StatusInProgress {
  readonly extracting: number;
  readonly judging: number;
  readonly embedding: number;
  readonly downloading_models: number;
  readonly estimated_remaining_ms: number | null;
  readonly extract_per_min?: number | null;
  readonly judge_per_min?: number | null;
  readonly embed_per_min?: number | null;
  readonly total_per_min?: number | null;
  readonly judge_priority?: readonly JudgePriorityTarget[];
}

export interface StatusAvailableConnector {
  readonly source_id: string;
  readonly display_name: string;
  readonly auth_kind: string;
  readonly connected_count: number;
  readonly push_supported?: boolean;
  readonly auth_label?: string;
  readonly auth_help_url?: string;
}

export interface StatusModelProviderEntry {
  readonly id: string;
  readonly display_name: string;
  readonly trust_label: string;
  readonly configured: boolean;
  readonly help_url?: string;
}

export interface StatusModelConfig {
  readonly providers: readonly StatusModelProviderEntry[];
  readonly local_first: boolean;
}

export interface StatusResponse {
  readonly engine_version: string;
  readonly uptime_ms: number;
  readonly summary_line: string;
  readonly sources: readonly StatusSourceEntry[];
  readonly available_connectors?: readonly StatusAvailableConnector[];
  readonly needs_you: readonly NeedsYouItem[];
  readonly in_progress: StatusInProgress;
  readonly spending: readonly StatusSpendingEntry[];
  readonly models: readonly ModelJobAssignment[];
  readonly model_config?: StatusModelConfig;
  readonly limits: readonly ResolvedLimitEntry[];
  readonly unapproved_limit_raises?: readonly LimitName[];
}

// --- /v1/health (Plan 11.8, P16) ---

export const ENGINE_PARTS = ['queue'] as const;
export type EnginePart = (typeof ENGINE_PARTS)[number];

export interface HealthResponse {
  readonly status: 'ok' | 'degraded' | 'starting';
  readonly ready_for_reads: boolean;
  readonly engine_version: string;
  readonly uptime_ms: number;
  readonly pid: number;
  readonly started_at: number;
  readonly failed_parts?: readonly EnginePart[];
}

// --- /v1/unlock/* (Plan 11.11, engine side only) ---

export type UnlockMethod = 'passkey' | 'phrase';

export interface PasskeySummary {
  readonly credential_id: string;
  readonly rp_id: string;
  readonly label: string;
  readonly created_at: number;
  readonly last_used_at: number | null;
}

export interface UnlockStatusResponse {
  readonly claimed: boolean;
  readonly unlocked: boolean;
  readonly fresh_touch: boolean;
  readonly session_expires_at: number | null;
  readonly fresh_touch_expires_at: number | null;
  readonly methods: readonly UnlockMethod[];
  readonly passkeys: readonly PasskeySummary[];
}

export interface UnlockChallengeRequest {
  readonly purpose: 'register' | 'authenticate' | 'fresh_touch';
  readonly origin: string;
  readonly label?: string;
}

export interface UnlockChallengeResponse {
  readonly challenge_id: string;
  readonly challenge: string;
  readonly rp_id: string;
  readonly options_json: string;
  readonly expires_at: number;
}

export interface UnlockVerifyPasskeyRequest {
  readonly challenge_id: string;
  readonly response_json: string;
  readonly label?: string;
}

export interface UnlockVerifyPhraseRequest {
  readonly purpose: 'setup' | 'authenticate' | 'fresh_touch';
  readonly phrase: string;
}

export interface RedeemOneTimeLinkRequest {
  readonly token: string;
}

export interface RedeemOneTimeLinkResponse {
  readonly valid: boolean;
  readonly target_path?: string;
  readonly unlocked: boolean;
  readonly fresh_touch_required: boolean;
  readonly expires_at?: number;
}

export interface UnlockSessionResponse {
  readonly method: UnlockMethod;
  readonly created_at: number;
  readonly expires_at: number;
  readonly last_touch_at: number;
  readonly fresh_touch_expires_at: number;
}

export interface UnlockRevokeRequest {
  readonly all?: boolean;
}

export interface UnlockRevokeResponse {
  readonly revoked: boolean;
}

// --- /v1/sign-in/* (L0 Amendments 44, 46) ---

export type SignInSecretRequest =
  | {
      readonly kind: 'oauth_app';
      readonly source: string;
      readonly client_id: string;
      readonly client_secret?: string;
    }
  | {
      readonly kind: 'api_key';
      readonly source: string;
      readonly api_key: string;
      readonly display_name?: string;
      readonly account_id?: string;
    }
  | {
      readonly kind: 'model_provider_key';
      readonly provider: string;
      readonly api_key: string;
    }
  | {
      readonly kind: 'model_preference';
      readonly local_first: boolean;
    };

export interface SignInSecretResponse {
  readonly ok: true;
}

// --- /v1/tokens (per-agent & per-surface bearer token management) ---

export type IssuableTokenSurface = Exclude<SurfaceKind, 'dashboard' | 'cli'>;

export interface TokensListResponse {
  readonly tokens: readonly SurfaceTokenRecord[];
}

export interface IssueTokenRequest {
  readonly surface: IssuableTokenSurface;
  readonly label: string;
  readonly is_secure_model_agent?: boolean;
}

export interface IssueTokenResponse {
  readonly token: string;
  readonly record: SurfaceTokenRecord;
}

export interface RevokeTokenResponse {
  readonly revoked: boolean;
  readonly token_id: string;
}
