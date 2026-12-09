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

const BACKGROUND_KINDS = new Set(['subagent', 'acp', 'hook', 'hooks']);
const JOB_KINDS = new Set(['cron', 'heartbeat']);
const OWNER_KINDS = new Set(['owner_dm', 'local_mcp', 'cli']);
const OTHER_KINDS = new Set(['group', 'channel']);

export type AskerKind = 'nobody' | 'background' | 'owner_job' | 'owner_turn' | 'owner_at_dashboard';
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

const perm = (
  browse: ScopeRight,
  read: ScopeRight,
  readCapped: boolean,
  readFollowsSetting: boolean,
  manage: boolean,
  decide: ApprovalDecisionRight,
  directSend: boolean,
): AskerPermissions =>
  Object.freeze({ browse, read, readCapped, readFollowsSetting, manage, decide, directSend });

export const ASKER_PERMISSIONS: Readonly<Record<AskerColumn, AskerPermissions>> = Object.freeze({
  nobody: perm('none', 'none', false, false, false, 'none', false),
  background: perm('private', 'private', false, false, false, 'none', false),
  owner_job_private: perm('private', 'secure', true, false, false, 'none', false),
  owner_turn_private: perm('private', 'secure', true, true, true, 'held_channel', true),
  owner_job_secure: perm('secure', 'secure', false, false, false, 'none', false),
  owner_turn_secure: perm('secure', 'secure', false, false, true, 'held_channel', true),
  owner_at_dashboard: perm('private', 'private', false, false, true, 'fresh_touch', false),
});

export interface Asker {
  readonly kind: AskerKind;
  readonly freshTouch: boolean;
  readonly permissions: AskerPermissions;
  readonly context: CallerContext;
  readonly callerLabel: string;
  readonly tokenId: string;
  readonly tokenRevoked: boolean;
  readonly approvalChannels: readonly ApprovalDecisionChannel[];
  readonly dashboardUnlocked: boolean;
}

const nonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function sanitizeJob(raw: unknown): ScheduledJobContext | null {
  if (!raw || typeof raw !== 'object') return null;
  const { job_id, instructions_hash } = raw as Record<string, unknown>;
  return nonEmptyStr(job_id) && nonEmptyStr(instructions_hash)
    ? Object.freeze({ job_id, instructions_hash })
    : null;
}

function sanitizeSessionKind(raw: unknown): SessionKind | null {
  if (typeof raw !== 'string') return null;
  if (
    OWNER_KINDS.has(raw) ||
    JOB_KINDS.has(raw) ||
    BACKGROUND_KINDS.has(raw) ||
    OTHER_KINDS.has(raw) ||
    raw === 'dashboard'
  ) {
    return (raw === 'hooks' ? 'hook' : raw) as SessionKind;
  }
  return null;
}

/** Sole reader of `caller.token`, `caller.turn`, and `caller.unlock` (Wall 1). */
export function whoAsks(
  caller: GateCaller,
  grants: StandingJobGrantStore,
  turnFromRequest?: TurnFacts | null,
): Asker {
  const { token, turn: callerTurn, unlock } = caller;
  const tokenRevoked = token.revoked_at !== null;
  const isDashboard = token.surface === 'dashboard';
  const dashboardUnlocked = unlock.unlocked === true;
  const turn = callerTurn !== null ? callerTurn : isDashboard ? null : (turnFromRequest ?? null);
  const scheduledJob = turn ? sanitizeJob(turn.scheduled_job) : null;

  let kind: AskerKind = 'nobody';
  let secureAgent = false;
  let column: AskerColumn = 'nobody';
  let freshTouch = false;

  if (!tokenRevoked) {
    if (isDashboard) {
      if (dashboardUnlocked && (turn === null || turn.session_kind === 'dashboard')) {
        kind = 'owner_at_dashboard';
        column = 'owner_at_dashboard';
        freshTouch = unlock.fresh_touch === true;
      }
    } else if (
      turn !== null &&
      token.may_vouch_owner_turn === true &&
      turn.sender_is_owner === true &&
      nonEmptyStr(turn.session_id)
    ) {
      const rawKind = turn.session_kind as string;
      if (OWNER_KINDS.has(rawKind)) {
        kind = 'owner_turn';
        secureAgent = token.is_secure_model_agent;
        column = secureAgent ? 'owner_turn_secure' : 'owner_turn_private';
      } else if (JOB_KINDS.has(rawKind)) {
        if (token.is_secure_model_agent) {
          kind = 'owner_job';
          secureAgent = true;
          column = 'owner_job_secure';
        } else if (
          scheduledJob &&
          grants.isGranted(scheduledJob.job_id, scheduledJob.instructions_hash)
        ) {
          kind = 'owner_job';
          column = 'owner_job_private';
        } else {
          kind = 'background';
          column = 'background';
        }
      } else if (BACKGROUND_KINDS.has(rawKind)) {
        kind = 'background';
        column = 'background';
      }
    }
  }

  const sessionKind: SessionKind =
    kind === 'owner_at_dashboard'
      ? 'dashboard'
      : (sanitizeSessionKind(turn?.session_kind) ?? 'group');
  const sessionId =
    kind === 'owner_at_dashboard'
      ? nonEmptyStr(turn?.session_id)
        ? turn.session_id
        : 'dashboard'
      : typeof turn?.session_id === 'string'
        ? turn.session_id
        : 'anonymous';
  const ch = turn?.approval_channel;
  const context: CallerContext = Object.freeze({
    session_id: sessionId,
    ...(nonEmptyStr(turn?.turn_id) ? { turn_id: turn.turn_id } : {}),
    session_kind: sessionKind,
    sender_is_owner: kind !== 'nobody',
    scheduled_job: scheduledJob,
    supports_direct_send: turn?.supports_direct_send === true,
    approval_channel:
      ch === 'openclaw_card' || ch === 'mcp_elicitation' || ch === 'approval_page'
        ? ch
        : 'approval_page',
    surface: token.surface,
    surface_token_id: token.id,
    is_secure_model_agent: secureAgent,
  });

  return Object.freeze({
    kind,
    freshTouch,
    permissions: ASKER_PERMISSIONS[column],
    context,
    callerLabel: token.label,
    tokenId: token.id,
    tokenRevoked,
    approvalChannels: Object.freeze([...token.approval_channels]),
    dashboardUnlocked,
  });
}

/** Single positive owner check for `CallerContext` callers (e.g. `OwnerRuleWriter.apply`). */
export const isOwnerContext = (caller: CallerContext): boolean =>
  caller.sender_is_owner &&
  (OWNER_KINDS.has(caller.session_kind) || caller.session_kind === 'dashboard');

/** Single positive owner-door check for state-mutating Gate methods (`decideApproval`, `acknowledgeDelivery`). */
export function assertOwnerDoor(
  asker: Asker,
  door: 'direct_send' | 'decide_approval',
  channel?: ApprovalDecisionChannel,
): void {
  if (asker.tokenRevoked) {
    throw new EngineApiError('unauthorized', 'Bearer token has been revoked.');
  }
  if (door === 'direct_send') {
    if (!asker.permissions.directSend) {
      throw new EngineApiError(
        'forbidden',
        'Only a host-vouched owner turn may acknowledge delivery.',
      );
    }
    return;
  }
  if (!channel || !asker.approvalChannels.includes(channel)) {
    throw new EngineApiError('forbidden', 'Token is not authorized for this approval channel.');
  }
  if (channel === 'dashboard_touch') {
    if (asker.permissions.decide !== 'fresh_touch') {
      const needsUnlock = asker.context.surface === 'dashboard' && !asker.dashboardUnlocked;
      throw new EngineApiError(
        needsUnlock ? 'unlock_required' : 'forbidden',
        needsUnlock
          ? 'Dashboard unlock is required to approve.'
          : 'Only an unlocked dashboard session may decide approvals via dashboard_touch.',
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
