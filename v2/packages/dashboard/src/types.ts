// Public types and structural /v1/* contracts for @olympus/dashboard (Plan 10, 11.11, R39).
// Keeps @olympus/dashboard decoupled from @olympus/olympus internals so the composition root
// (packages/olympus/src/engine/main.ts) can wire it cleanly without workspace cycles.

import type {
  AccountStatus,
  ApprovalDecisionChannel,
  ApprovalPromptRef,
  DisambiguationCandidate,
  FolderTreeBreadcrumb,
  FolderTreeException,
  FolderTreeLevel,
  FolderTreeNode,
  ItemFilter,
  Level,
  LimitName,
  ListInput,
  ListResult,
  ModelJobAssignment,
  OwnerRule,
  OwnerRuleTargetKind,
  ReadInput,
  ReadResult,
  ResolvedLimitEntry,
  SearchInput,
  SearchResult,
  TurnFacts,
  VerbOutcome,
} from '@olympus/memory-core';

export interface DashboardRequestContext {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly cookies: Readonly<Record<string, string>>;
  readJsonBody(maxBytes: number): Promise<unknown>;
}

export interface DashboardResponseSpec {
  readonly status: number;
  readonly body?: unknown;
  readonly html?: string;
  readonly binary?: { readonly bytes: Uint8Array; readonly contentType: string };
  readonly headers?: Readonly<Record<string, string | readonly string[]>>;
  readonly closeConnection?: boolean;
}

export type DashboardHttpHandler = (
  req: DashboardRequestContext,
) => Promise<DashboardResponseSpec | null>;

export type DashboardTab = 'home' | 'sources' | 'privacy' | 'settings' | 'advanced';

export type UnlockMethod = 'passkey' | 'phrase';

export interface PasskeySummary {
  readonly credential_id: string;
  readonly rp_id: string;
  readonly label: string;
  readonly created_at: number;
  readonly last_used_at: number | null;
}

export interface SurfaceTokenSummary {
  readonly id: string;
  readonly surface: 'openclaw' | 'mcp' | 'relay' | 'dashboard' | 'cli';
  readonly label: string;
  readonly is_secure_model_agent: boolean;
  readonly created_at: number;
  readonly revoked_at: number | null;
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

export interface UnlockChallengeResponse {
  readonly challenge_id: string;
  readonly challenge: string;
  readonly rp_id: string;
  readonly options_json: string;
  readonly expires_at: number;
}

export interface UnlockSessionResponse {
  readonly method: UnlockMethod;
  readonly created_at: number;
  readonly expires_at: number;
  readonly last_touch_at: number;
  readonly fresh_touch_expires_at: number;
}

export interface RedeemOneTimeLinkResponse {
  readonly valid: boolean;
  readonly target_path?: string;
  readonly unlocked: boolean;
  readonly fresh_touch_required: boolean;
  readonly expires_at?: number;
}

export interface NeedsYouItem {
  readonly id: string;
  readonly kind: 'reconnect_source' | 'pending_approval' | 'spending_cap' | 'retry_model_download';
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

export interface PersonIdentitySummary {
  readonly kind: string;
  readonly value: string;
  readonly display_name: string | null;
  readonly source: string;
}

export interface PersonListEntry {
  readonly person_id: string;
  readonly display_name: string;
  readonly is_owner: boolean;
  readonly item_count: number;
  readonly sources: readonly string[];
  readonly identities: readonly PersonIdentitySummary[];
}

export interface RuleTargetInfo {
  readonly label: string;
  readonly subtitle?: string;
  readonly source?: string;
  readonly viewable?: boolean;
}

export interface DoctorCheck {
  readonly name: string;
  readonly status: 'ok' | 'warn' | 'fail';
  readonly message: string;
}

export interface ApprovalRecord {
  readonly approval_id: string;
  readonly kind: string;
  readonly status: 'pending' | 'approved' | 'denied' | 'expired';
  readonly request_hash: string;
  readonly caller_label: string;
  readonly summary: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly created_at: number;
  readonly expires_at: number;
  readonly decided_at: number | null;
  readonly decided_by?: ApprovalDecisionChannel;
}

export interface DashboardAuditEntry {
  readonly ts: number;
  readonly mode: string;
  readonly surface: string;
  readonly event: string;
  readonly item_ids?: readonly string[];
  readonly chars?: number;
}

export interface DashboardPolicySnapshot {
  readonly secure_send_mode: 'ask_me_first' | 'send_it';
  readonly policy_prompt: string;
}

export type ManageOpPayload = Readonly<Record<string, unknown>>;

export interface ManageOutcomeData {
  readonly status: string;
  readonly action?: string;
  readonly summary?: string;
  readonly data?: StatusResponse;
  readonly checks?: readonly DoctorCheck[];
  readonly passkeys?: readonly PasskeySummary[];
  readonly rules?: readonly OwnerRule[];
  readonly next_cursor?: string;
  readonly change_id?: string;
  readonly undone_change_id?: string;
  readonly dashboard_url?: string;
  readonly approval_required?: ApprovalPromptRef;
  readonly candidates?: readonly DisambiguationCandidate[];
  readonly sign_in?: Readonly<Record<string, unknown>>;
  readonly detail?: Readonly<Record<string, unknown>>;
}

export interface ApiResult<T> {
  readonly ok: boolean;
  readonly status: number;
  readonly data?: T;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly errorDetail?: Readonly<Record<string, unknown>>;
  readonly setCookie?: readonly string[];
}

export interface BinaryExportResult {
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly filename: string;
  readonly sha256: string;
  readonly secure: boolean;
}

export interface DashboardHandlerOptions {
  /** Base URL of the local engine HTTP API (e.g. http://127.0.0.1:18760). */
  readonly getEngineUrl: () => string;
  /** Returns the engine-registered bearer token for surface === 'dashboard'. */
  readonly getDashboardToken: () => Promise<string> | string;
  /** Optional policy snapshot reader for Privacy -> Rules view. */
  readonly getPolicySnapshot?: () => DashboardPolicySnapshot;
  /** Optional read-only audit log reader for Privacy -> What AI apps received. */
  readonly readAuditEntries?: (limit: number) => Promise<readonly DashboardAuditEntry[]>;
  /** Optional clock override for deterministic tests. */
  readonly nowMs?: () => number;
}

export type {
  ApprovalDecisionChannel,
  ApprovalPromptRef,
  DisambiguationCandidate,
  FolderTreeBreadcrumb,
  FolderTreeException,
  FolderTreeLevel,
  FolderTreeNode,
  ItemFilter,
  Level,
  ListInput,
  ListResult,
  OwnerRule,
  OwnerRuleTargetKind,
  ReadInput,
  ReadResult,
  SearchInput,
  SearchResult,
  TurnFacts,
  VerbOutcome,
};
