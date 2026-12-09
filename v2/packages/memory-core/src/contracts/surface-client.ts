// SurfaceClient contract (Plan 4.2, 6, 11.8, R18, R27, R37, freeze review section C).
// Interfaces only. Implemented by surface adapters (L5a OpenClaw, L5b MCP/CLI, M4 dashboard, M5 relay).

import type {
  AnswerInput,
  AnswerResult,
  ApprovalPromptRef,
  ListInput,
  ListResult,
  ReadInput,
  ReadResult,
  SearchInput,
  SearchResult,
  VerbOutcome,
} from '../types.ts';

export type SurfaceKind = 'openclaw' | 'mcp' | 'cli' | 'dashboard' | 'relay';

export type SessionKind =
  | 'owner_dm'
  | 'group'
  | 'channel'
  | 'cron'
  | 'subagent'
  | 'acp'
  | 'hook'
  | 'heartbeat'
  | 'local_mcp'
  | 'cli'
  | 'dashboard';

export type ApprovalChannel = 'openclaw_card' | 'mcp_elicitation' | 'approval_page';

export type ApprovalDecisionChannel = 'openclaw' | 'mcp_elicitation' | 'dashboard_touch';

export interface ScheduledJobContext {
  readonly job_id: string;
  readonly instructions_hash: string;
}

/**
 * Facts a surface may report about the current turn (freeze review C.1).
 * Never carries surface identity, token id, or secure-agent status.
 */
export interface TurnFacts {
  readonly session_id: string;
  readonly turn_id?: string;
  readonly session_kind: SessionKind;
  readonly sender_is_owner: boolean;
  readonly scheduled_job?: ScheduledJobContext | null;
  readonly supports_direct_send: boolean;
  readonly approval_channel: ApprovalChannel;
}

/**
 * Authenticated caller context built exclusively by the engine's gate (freeze review C.2).
 * Combines verified token registration fields with sanitized TurnFacts.
 */
export interface CallerContext extends TurnFacts {
  readonly surface: SurfaceKind;
  readonly surface_token_id: string;
  readonly is_secure_model_agent: boolean;
}

/**
 * Registered per-surface or per-secure-agent bearer token metadata (freeze review C.3).
 * The engine ignores `sender_is_owner: true` when `may_vouch_owner_turn` is false,
 * and refuses approval decisions whose `channel` is not in `approval_channels`.
 */
export interface SurfaceTokenRecord {
  readonly id: string;
  readonly surface: SurfaceKind;
  readonly label: string;
  readonly is_secure_model_agent: boolean;
  readonly may_vouch_owner_turn: boolean;
  readonly approval_channels: readonly ApprovalDecisionChannel[];
  readonly created_at: number;
  readonly revoked_at: number | null;
}

export interface SurfaceHealth {
  readonly reachable: boolean;
  readonly engine_version?: string;
  readonly status?: 'ok' | 'degraded' | 'starting';
  readonly message?: string;
}

export interface SurfaceManageInput {
  readonly action: string;
  readonly op?: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface SurfaceManageResult {
  readonly action: string;
  readonly summary: string;
  readonly change_id?: string;
  readonly approval_required?: ApprovalPromptRef;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface SurfaceApprovalDecisionInput {
  readonly approval_id: string;
  readonly decision: 'approve' | 'deny';
  readonly channel: ApprovalDecisionChannel;
}

export interface SurfaceApprovalDecisionResult {
  readonly approval_id: string;
  readonly status: 'pending' | 'approved' | 'denied' | 'expired';
}

export interface SurfaceDeliveryAckInput {
  readonly delivery_id: string;
  readonly status: 'sent' | 'failed';
  readonly error?: string;
  readonly parts_sent?: number;
}

/** The call a surface is about to make, passed to `SurfaceClient.checkApproval` (Amendment 13). */
export type SurfaceApprovalCheck<TManageOp = SurfaceManageInput> =
  | { readonly verb: 'read'; readonly input: ReadInput }
  | { readonly verb: 'answer'; readonly input: AnswerInput }
  | { readonly verb: 'manage'; readonly operation: TManageOp };

/**
 * Surface adapter client interface (Amendment 13 adds `TReadRes` and optional `checkApproval`).
 * A surface that shows approval cards implements `checkApproval`; one that only links to the
 * approval page need not.
 */
export interface SurfaceClient<
  TManageOp = SurfaceManageInput,
  TManageRes = SurfaceManageResult,
  TReadRes extends ReadResult = ReadResult,
> {
  readonly surfaceKind: SurfaceKind;
  health(): Promise<SurfaceHealth>;
  list(input: ListInput, turn: TurnFacts): Promise<VerbOutcome<ListResult>>;
  /** Returns the client's own read result, so a host surface's client can carry the direct-send hand-off. */
  read(input: ReadInput, turn: TurnFacts): Promise<VerbOutcome<TReadRes>>;
  search(input: SearchInput, turn: TurnFacts): Promise<VerbOutcome<SearchResult>>;
  answer(input: AnswerInput, turn: TurnFacts): Promise<VerbOutcome<AnswerResult>>;
  manage(operation: TManageOp, turn: TurnFacts, callId?: string): Promise<VerbOutcome<TManageRes>>;
  checkApproval?(
    check: SurfaceApprovalCheck<TManageOp>,
    turn: TurnFacts,
  ): Promise<ApprovalPromptRef | null>;
  decideApproval(input: SurfaceApprovalDecisionInput): Promise<SurfaceApprovalDecisionResult>;
  acknowledgeDirectSend?(input: SurfaceDeliveryAckInput): Promise<{ readonly acknowledged: true }>;
}
