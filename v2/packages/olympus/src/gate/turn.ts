// Owner-turn, scheduled-job standing-grant, and CallerContext seam (M0 test 3, freeze review C).

import type {
  ApprovalDecisionChannel,
  CallerContext,
  ScheduledJobContext,
  SessionKind,
  TurnFacts,
} from '@olympus/memory-core';
import { EngineApiError, type GateCaller } from '../contracts.ts';

export type TurnClassification = 'other_person' | 'background' | 'owner_job' | 'owner_turn';

const BACKGROUND_SESSION_KINDS = new Set<string>(['subagent', 'acp', 'hook', 'hooks']);
const JOB_SESSION_KINDS = new Set<string>(['cron', 'heartbeat']);
const OWNER_INTERACTIVE_KINDS = new Set<string>(['owner_dm', 'local_mcp', 'cli']);
const OTHER_PERSON_KINDS = new Set<string>(['group', 'channel']);

export interface StandingJobGrantStore {
  grant(jobId: string, instructionsHash: string): void;
  revoke(jobId: string): void;
  isGranted(jobId: string, instructionsHash: string): boolean;
  list(): readonly ScheduledJobContext[];
}

export function createStandingJobGrantStore(): StandingJobGrantStore {
  const grants = new Map<string, string>();
  return {
    grant(jobId, instructionsHash) {
      if (jobId.trim().length > 0 && instructionsHash.trim().length > 0) {
        grants.set(jobId, instructionsHash);
      }
    },
    revoke(jobId) {
      grants.delete(jobId);
    },
    isGranted(jobId, instructionsHash) {
      const expected = grants.get(jobId);
      return expected !== undefined && expected === instructionsHash;
    },
    list() {
      return Array.from(grants.entries()).map(([job_id, instructions_hash]) => ({
        job_id,
        instructions_hash,
      }));
    },
  };
}

function sanitizeScheduledJob(raw: unknown): ScheduledJobContext | null {
  if (raw === null || typeof raw !== 'object') {
    return null;
  }
  const candidate = raw as { readonly job_id?: unknown; readonly instructions_hash?: unknown };
  if (
    typeof candidate.job_id !== 'string' ||
    candidate.job_id.trim().length === 0 ||
    typeof candidate.instructions_hash !== 'string' ||
    candidate.instructions_hash.trim().length === 0
  ) {
    return null;
  }
  return {
    job_id: candidate.job_id,
    instructions_hash: candidate.instructions_hash,
  };
}

function sanitizeSessionKind(raw: unknown): SessionKind | null {
  if (typeof raw !== 'string') {
    return null;
  }
  if (
    OWNER_INTERACTIVE_KINDS.has(raw) ||
    JOB_SESSION_KINDS.has(raw) ||
    BACKGROUND_SESSION_KINDS.has(raw) ||
    OTHER_PERSON_KINDS.has(raw) ||
    raw === 'dashboard'
  ) {
    return (raw === 'hooks' ? 'hook' : raw) as SessionKind;
  }
  return null;
}

/**
 * Strips any untrusted or forged fields from `TurnFacts` (freeze review C).
 * Token identity, surface kind, and secure-model status come strictly from `caller.token`.
 */
export function buildCallerContext(caller: GateCaller): CallerContext {
  const { token, turn, unlock } = caller;
  const tokenActive = token.revoked_at === null;
  if (turn === null) {
    const dashboardOwner = tokenActive && token.surface === 'dashboard' && unlock.unlocked;
    return {
      session_id: dashboardOwner ? 'dashboard' : 'anonymous',
      session_kind: dashboardOwner ? 'dashboard' : 'group',
      sender_is_owner: dashboardOwner,
      scheduled_job: null,
      supports_direct_send: false,
      approval_channel: 'approval_page',
      surface: token.surface,
      surface_token_id: token.id,
      is_secure_model_agent: tokenActive && token.is_secure_model_agent,
    };
  }

  const sessionKind = sanitizeSessionKind(turn.session_kind) ?? 'group';
  const vouchedOwner =
    tokenActive &&
    (sessionKind === 'dashboard'
      ? token.surface === 'dashboard' && unlock.unlocked
      : token.may_vouch_owner_turn && turn.sender_is_owner === true);

  return {
    session_id: typeof turn.session_id === 'string' ? turn.session_id : '',
    turn_id:
      typeof turn.turn_id === 'string' && turn.turn_id.trim().length > 0 ? turn.turn_id : undefined,
    session_kind: sessionKind,
    sender_is_owner: vouchedOwner,
    scheduled_job: sanitizeScheduledJob(turn.scheduled_job),
    supports_direct_send: turn.supports_direct_send === true,
    approval_channel:
      turn.approval_channel === 'openclaw_card' ||
      turn.approval_channel === 'mcp_elicitation' ||
      turn.approval_channel === 'approval_page'
        ? turn.approval_channel
        : 'approval_page',
    surface: token.surface,
    surface_token_id: token.id,
    is_secure_model_agent: tokenActive && token.is_secure_model_agent,
  };
}

/**
 * Single positive owner-turn predicate shared by content release and approval decisions.
 * Rejects revoked tokens, missing turns (except unlocked dashboard), groups/channels,
 * background/scheduled sessions, empty session ids, and unvouched tokens.
 */
export function isOwnerTurn(caller: GateCaller, context: CallerContext): boolean {
  if (caller.token.revoked_at !== null) {
    return false;
  }
  if (caller.turn === null) {
    return caller.token.surface === 'dashboard' && caller.unlock.unlocked;
  }
  const rawKind = caller.turn.session_kind as string;
  if (rawKind === 'dashboard') {
    return caller.token.surface === 'dashboard' && caller.unlock.unlocked;
  }
  return (
    context.sender_is_owner &&
    context.session_id.trim().length > 0 &&
    OWNER_INTERACTIVE_KINDS.has(rawKind)
  );
}

/**
 * Classifies a caller according to M0 test 3 and Jamie's privacy rule:
 * - Other people, groups, channels, revoked tokens, or unvouched turns -> `other_person` (nothing).
 * - Owner interactive turns (or unlocked dashboard) -> `owner_turn`.
 * - Scheduled jobs / heartbeats with matching standing grant (or secure-model agent) -> `owner_job`.
 * - Other background turns (subagent, acp, hook, ungranted cron/heartbeat) -> `background` (Private only).
 */
export function classifyCaller(
  caller: GateCaller,
  grants: StandingJobGrantStore,
): { readonly context: CallerContext; readonly classification: TurnClassification } {
  const context = buildCallerContext(caller);
  if (isOwnerTurn(caller, context)) {
    return { context, classification: 'owner_turn' };
  }
  if (caller.token.revoked_at !== null || caller.turn === null) {
    return { context, classification: 'other_person' };
  }

  const rawKind = caller.turn.session_kind as string;
  if (
    OTHER_PERSON_KINDS.has(rawKind) ||
    !context.sender_is_owner ||
    context.session_id.trim().length === 0
  ) {
    return { context, classification: 'other_person' };
  }
  if (JOB_SESSION_KINDS.has(rawKind)) {
    if (context.is_secure_model_agent) {
      return { context, classification: 'owner_job' };
    }
    const job = context.scheduled_job;
    if (job && grants.isGranted(job.job_id, job.instructions_hash)) {
      return { context, classification: 'owner_job' };
    }
    return { context, classification: 'background' };
  }
  if (BACKGROUND_SESSION_KINDS.has(rawKind)) {
    return { context, classification: 'background' };
  }
  return { context, classification: 'other_person' };
}

export function isFreshDashboardTouch(caller: GateCaller): boolean {
  return (
    caller.token.revoked_at === null &&
    caller.token.surface === 'dashboard' &&
    caller.unlock.unlocked &&
    caller.unlock.fresh_touch
  );
}

export function assertCanDecideApproval(
  caller: GateCaller,
  channel: ApprovalDecisionChannel,
): void {
  if (caller.token.revoked_at !== null) {
    throw new EngineApiError('unauthorized', 'Bearer token has been revoked.');
  }
  if (!caller.token.approval_channels.includes(channel)) {
    throw new EngineApiError('forbidden', 'Token is not authorized for this approval channel.');
  }
  if (channel === 'dashboard_touch') {
    if (caller.token.surface !== 'dashboard' || !caller.unlock.unlocked) {
      throw new EngineApiError('unlock_required', 'Dashboard unlock is required to approve.');
    }
    if (!caller.unlock.fresh_touch) {
      throw new EngineApiError(
        'fresh_touch_required',
        'A fresh dashboard touch is required to approve.',
      );
    }
    return;
  }
  const context = buildCallerContext(caller);
  if (caller.turn === null || !isOwnerTurn(caller, context)) {
    throw new EngineApiError('forbidden', 'Only a host-vouched owner turn may decide approvals.');
  }
}
