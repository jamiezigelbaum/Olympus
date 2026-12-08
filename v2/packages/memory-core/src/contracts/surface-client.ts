// SurfaceClient contract (Plan 4.2, 6, 11.8, R18, R27, R37).
// Interfaces only. Implemented by surface adapters (L5a OpenClaw, L5b MCP/CLI, M4 dashboard, M5 relay).

import type {
  AnswerInput,
  AnswerResult,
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

export interface ScheduledJobContext {
  readonly job_id: string;
  readonly instructions_hash: string;
}

export interface CallerContext {
  readonly surface: SurfaceKind;
  readonly surface_token_id: string;
  readonly session_id: string;
  readonly turn_id?: string;
  readonly session_kind: SessionKind;
  readonly sender_is_owner: boolean;
  readonly is_secure_model_agent: boolean;
  readonly scheduled_job?: ScheduledJobContext | null;
  readonly supports_direct_send: boolean;
  readonly approval_channel: ApprovalChannel;
}

export interface SurfaceHealth {
  readonly reachable: boolean;
  readonly engine_version?: string;
  readonly status?: 'ok' | 'degraded' | 'starting';
  readonly message?: string;
}

export interface SurfaceClient {
  readonly surfaceKind: SurfaceKind;
  health(): Promise<SurfaceHealth>;
  list(input: ListInput, caller: CallerContext): Promise<VerbOutcome<ListResult>>;
  read(input: ReadInput, caller: CallerContext): Promise<VerbOutcome<ReadResult>>;
  search(input: SearchInput, caller: CallerContext): Promise<VerbOutcome<SearchResult>>;
  answer(input: AnswerInput, caller: CallerContext): Promise<VerbOutcome<AnswerResult>>;
}
