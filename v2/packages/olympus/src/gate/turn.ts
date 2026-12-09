// Single caller-identity & permissions table (Wall 1, M0 test 3, freeze review C).

import type {
  ApprovalDecisionChannel,
  CallerContext,
  ScheduledJobContext,
  SessionKind,
  TurnFacts,
} from '@olympus/memory-core';
import { EngineApiError, type GateCaller } from '../contracts.ts';
import type { StandingJobGrantStore } from './standing-grants.ts';

export {
  createStandingJobGrantStore,
  STANDING_JOB_GRANTS_FILENAME,
  type StandingJobGrantStore,
} from './standing-grants.ts';

const BACKGROUND_SESSION_KINDS = new Set<string>(['subagent', 'acp', 'hook', 'hooks']);
const JOB_SESSION_KINDS = new Set<string>(['cron', 'heartbeat']);
const OWNER_INTERACTIVE_KINDS = new Set<string>(['owner_dm', 'local_mcp', 'cli']);
const OTHER_PERSON_KINDS = new Set<string>(['group', 'channel']);

export type AskerKind = 'nobody' | 'background' | 'owner_job' | 'owner_turn' | 'owner_at_dashboard';

export type AgentTrust = 'private' | 'secure';
export type ScopeRight = 'none' | 'private' | 'secure';
export type ApprovalDecisionRight = 'none' | 'held_channel' | 'fresh_touch';

export type AskerColumn =
  | 'nobody'
  | 'background'
  | 'owner_job_private'
  | 'owner_turn_private'
  | 'owner_job_secure'
  | 'owner_turn_secure'
  | 'owner_at_dashboard';

export interface AskerPermissions {
  readonly browse: ScopeRight;
  readonly read: ScopeRight;
  readonly readCapped: boolean;
  readonly readFollowsSetting: boolean;
  readonly manage: boolean;
  readonly decide: ApprovalDecisionRight;
  readonly directSend: boolean;
}

/** Single authoritative permissions table for every asker column (L12 step-back, Wall 1). */
export const ASKER_PERMISSIONS: Readonly<Record<AskerColumn, AskerPermissions>> = Object.freeze({
  nobody: Object.freeze({
    browse: 'none',
    read: 'none',
    readCapped: false,
    readFollowsSetting: false,
    manage: false,
    decide: 'none',
    directSend: false,
  }),
  background: Object.freeze({
    browse: 'private',
    read: 'private',
    readCapped: false,
    readFollowsSetting: false,
    manage: false,
    decide: 'none',
    directSend: false,
  }),
  owner_job_private: Object.freeze({
    browse: 'private',
    read: 'secure',
    readCapped: true,
    readFollowsSetting: false,
    manage: false,
    decide: 'none',
    directSend: false,
  }),
  owner_turn_private: Object.freeze({
    browse: 'private',
    read: 'secure',
    readCapped: true,
    readFollowsSetting: true,
    manage: true,
    decide: 'held_channel',
    directSend: true,
  }),
  owner_job_secure: Object.freeze({
    browse: 'secure',
    read: 'secure',
    readCapped: false,
    readFollowsSetting: false,
    manage: false,
    decide: 'none',
    directSend: false,
  }),
  owner_turn_secure: Object.freeze({
    browse: 'secure',
    read: 'secure',
    readCapped: false,
    readFollowsSetting: false,
    manage: true,
    decide: 'held_channel',
    directSend: true,
  }),
  owner_at_dashboard: Object.freeze({
    browse: 'private',
    read: 'private',
    readCapped: false,
    readFollowsSetting: false,
    manage: true,
    decide: 'fresh_touch',
    directSend: false,
  }),
});

export interface Asker {
  readonly kind: AskerKind;
  readonly agent: AgentTrust;
  readonly freshTouch: boolean;
  readonly permissions: AskerPermissions;
  readonly context: CallerContext;
  readonly callerLabel: string;
  readonly tokenId: string;
  readonly tokenRevoked: boolean;
  readonly approvalChannels: readonly ApprovalDecisionChannel[];
  readonly isDashboardSurface: boolean;
  readonly dashboardUnlocked: boolean;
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
  return Object.freeze({
    job_id: candidate.job_id,
    instructions_hash: candidate.instructions_hash,
  });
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
 * The ONE function in the gate that reads `caller.token`, `caller.turn`, and `caller.unlock` (Wall 1).
 * Builds the frozen `CallerContext` and resolves the caller's `Asker` value and permissions table entry.
 */
export function whoAsks(
  caller: GateCaller,
  grants: StandingJobGrantStore,
  turnFromRequest?: TurnFacts | null,
): Asker {
  const { token, turn: callerTurn, unlock } = caller;
  const tokenRevoked = token.revoked_at !== null;
  const isDashboardSurface = token.surface === 'dashboard';
  const dashboardUnlocked = unlock.unlocked === true;
  const turn: TurnFacts | null =
    callerTurn !== null ? callerTurn : isDashboardSurface ? null : (turnFromRequest ?? null);

  const scheduledJob = turn ? sanitizeScheduledJob(turn.scheduled_job) : null;

  let kind: AskerKind = 'nobody';
  let agent: AgentTrust = 'private';
  let column: AskerColumn = 'nobody';
  let freshTouch = false;

  if (!tokenRevoked) {
    if (isDashboardSurface) {
      if (dashboardUnlocked && (turn === null || turn.session_kind === 'dashboard')) {
        kind = 'owner_at_dashboard';
        column = 'owner_at_dashboard';
        freshTouch = unlock.fresh_touch === true;
      }
    } else if (
      turn !== null &&
      token.may_vouch_owner_turn === true &&
      turn.sender_is_owner === true &&
      typeof turn.session_id === 'string' &&
      turn.session_id.trim().length > 0
    ) {
      const rawKind = turn.session_kind as string;
      if (OWNER_INTERACTIVE_KINDS.has(rawKind)) {
        kind = 'owner_turn';
        agent = token.is_secure_model_agent ? 'secure' : 'private';
        column = agent === 'secure' ? 'owner_turn_secure' : 'owner_turn_private';
      } else if (JOB_SESSION_KINDS.has(rawKind)) {
        if (token.is_secure_model_agent) {
          kind = 'owner_job';
          agent = 'secure';
          column = 'owner_job_secure';
        } else if (
          scheduledJob !== null &&
          grants.isGranted(scheduledJob.job_id, scheduledJob.instructions_hash)
        ) {
          kind = 'owner_job';
          agent = 'private';
          column = 'owner_job_private';
        } else {
          kind = 'background';
          column = 'background';
        }
      } else if (BACKGROUND_SESSION_KINDS.has(rawKind)) {
        kind = 'background';
        column = 'background';
      }
    }
  }

  const permissions = ASKER_PERMISSIONS[column];
  const sessionKind: SessionKind =
    kind === 'owner_at_dashboard'
      ? 'dashboard'
      : (sanitizeSessionKind(turn?.session_kind) ?? 'group');
  const sessionId =
    kind === 'owner_at_dashboard'
      ? typeof turn?.session_id === 'string' && turn.session_id.trim().length > 0
        ? turn.session_id
        : 'dashboard'
      : typeof turn?.session_id === 'string'
        ? turn.session_id
        : 'anonymous';

  const context: CallerContext = Object.freeze({
    session_id: sessionId,
    ...(turn && typeof turn.turn_id === 'string' && turn.turn_id.trim().length > 0
      ? { turn_id: turn.turn_id }
      : {}),
    session_kind: sessionKind,
    sender_is_owner: kind !== 'nobody',
    scheduled_job: scheduledJob,
    supports_direct_send: turn?.supports_direct_send === true,
    approval_channel:
      turn?.approval_channel === 'openclaw_card' ||
      turn?.approval_channel === 'mcp_elicitation' ||
      turn?.approval_channel === 'approval_page'
        ? turn.approval_channel
        : 'approval_page',
    surface: token.surface,
    surface_token_id: token.id,
    is_secure_model_agent: agent === 'secure',
  });

  return Object.freeze({
    kind,
    agent,
    freshTouch,
    permissions,
    context,
    callerLabel: token.label,
    tokenId: token.id,
    tokenRevoked,
    approvalChannels: Object.freeze([...token.approval_channels]),
    isDashboardSurface,
    dashboardUnlocked,
  });
}

/** Enforces the approval-decision row of `ASKER_PERMISSIONS` without re-reading raw caller fields. */
export function assertCanDecideApproval(asker: Asker, channel: ApprovalDecisionChannel): void {
  if (asker.tokenRevoked) {
    throw new EngineApiError('unauthorized', 'Bearer token has been revoked.');
  }
  if (!asker.approvalChannels.includes(channel)) {
    throw new EngineApiError('forbidden', 'Token is not authorized for this approval channel.');
  }
  if (channel === 'dashboard_touch') {
    if (asker.permissions.decide !== 'fresh_touch') {
      if (asker.isDashboardSurface && !asker.dashboardUnlocked) {
        throw new EngineApiError('unlock_required', 'Dashboard unlock is required to approve.');
      }
      throw new EngineApiError(
        'forbidden',
        'Only an unlocked dashboard session may decide approvals via dashboard_touch.',
      );
    }
    if (!asker.freshTouch) {
      throw new EngineApiError(
        'fresh_touch_required',
        'A fresh dashboard touch is required to approve.',
      );
    }
    return;
  }
  if (asker.permissions.decide !== 'held_channel') {
    throw new EngineApiError('forbidden', 'Only a host-vouched owner turn may decide approvals.');
  }
}
