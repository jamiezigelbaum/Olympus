// SurfaceClient contract (Plan 4.2, 6, 11.8, R18, R27, R37, freeze review C, Amendments 13, 46).

import type { ResolvedLimitEntry } from '../limits.ts';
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

export interface TurnFacts {
  readonly session_id: string;
  readonly turn_id?: string;
  readonly session_kind: SessionKind;
  readonly sender_is_owner: boolean;
  readonly scheduled_job?: ScheduledJobContext | null;
  readonly supports_direct_send: boolean;
  readonly approval_channel: ApprovalChannel;
}

export interface CallerContext extends TurnFacts {
  readonly surface: SurfaceKind;
  readonly surface_token_id: string;
  readonly is_secure_model_agent: boolean;
}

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

export interface LimitsResponse {
  readonly engine_version: string;
  readonly limits: readonly ResolvedLimitEntry[];
  readonly registered_sources?: readonly string[];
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

export type SurfaceApprovalCheck<TManageOp = SurfaceManageInput> =
  | { readonly verb: 'read'; readonly input: ReadInput }
  | { readonly verb: 'answer'; readonly input: AnswerInput }
  | { readonly verb: 'manage'; readonly operation: TManageOp };

export interface SurfaceClient<
  TManageOp = SurfaceManageInput,
  TManageRes = SurfaceManageResult,
  TReadRes extends ReadResult = ReadResult,
> {
  readonly surfaceKind: SurfaceKind;
  health(): Promise<SurfaceHealth>;
  limits(): Promise<LimitsResponse>;
  list(input: ListInput, turn: TurnFacts): Promise<VerbOutcome<ListResult>>;
  read(input: ReadInput, turn: TurnFacts): Promise<VerbOutcome<TReadRes>>;
  search(input: SearchInput, turn: TurnFacts): Promise<VerbOutcome<SearchResult>>;
  answer(input: AnswerInput, turn: TurnFacts): Promise<VerbOutcome<AnswerResult>>;
  manage(operation: TManageOp, turn: TurnFacts, callId?: string): Promise<VerbOutcome<TManageRes>>;
  checkApproval?(
    check: SurfaceApprovalCheck<TManageOp>,
    turn: TurnFacts,
  ): Promise<ApprovalPromptRef | null>;
  decideApproval(input: SurfaceApprovalDecisionInput): Promise<SurfaceApprovalDecisionResult>;
  acknowledgeDirectSend?(
    input: SurfaceDeliveryAckInput,
  ): Promise<{ readonly acknowledged: true; readonly result: ReadResult }>;
}
