// Single caller-identity & permissions table (Wall 1, M0 test 3, freeze review C).

import type {
  ApprovalDecisionChannel,
  CallerContext,
  ScheduledJobContext,
  SessionKind,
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
const VALID_KINDS = new Set([
  ...OWNER_KINDS,
  ...JOB_KINDS,
  ...BACKGROUND_KINDS,
  'group',
  'channel',
  'dashboard',
]);

export type AskerKind = 'nobody' | 'background' | 'owner_job' | 'owner_turn' | 'owner_at_dashboard';
export type ScopeRight = 'none' | 'private' | 'secure';
type DecideRight = 'none' | 'held_channel' | 'fresh_touch';
type AskerColumn =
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
  readonly decide: DecideRight;
  readonly directSend: boolean;
}

const p = (
  browse: ScopeRight,
  read: ScopeRight,
  readCapped: boolean,
  readFollowsSetting: boolean,
  manage: boolean,
  decide: DecideRight,
  directSend: boolean,
): AskerPermissions =>
  Object.freeze({ browse, read, readCapped, readFollowsSetting, manage, decide, directSend });

export const ASKER_PERMISSIONS: Readonly<Record<AskerColumn, AskerPermissions>> = Object.freeze({
  nobody: p('none', 'none', false, false, false, 'none', false),
  background: p('private', 'private', false, false, false, 'none', false),
  owner_job_private: p('private', 'secure', true, false, false, 'none', false),
  owner_turn_private: p('private', 'secure', true, true, true, 'held_channel', true),
  owner_job_secure: p('secure', 'secure', false, false, false, 'none', false),
  owner_turn_secure: p('secure', 'secure', false, false, true, 'held_channel', true),
  owner_at_dashboard: p('private', 'private', false, false, true, 'fresh_touch', false),
});

export interface Asker {
  readonly kind: AskerKind;
  readonly freshTouch: boolean;
  readonly permissions: AskerPermissions;
  readonly context: CallerContext;
  readonly callerId: string;
  readonly callerLabel: string;
  readonly tokenId: string;
  readonly tokenRevoked: boolean;
  readonly approvalChannels: readonly ApprovalDecisionChannel[];
  readonly dashboardUnlocked: boolean;
  readonly sessionKey: string;
  readonly turnKey: string;
  readonly hasTurnId: boolean;
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function sanitizeJob(raw: unknown): ScheduledJobContext | null {
  if (!raw || typeof raw !== 'object') return null;
  const { job_id, instructions_hash } = raw as Record<string, unknown>;
  return nonEmpty(job_id) && nonEmpty(instructions_hash)
    ? Object.freeze({ job_id, instructions_hash })
    : null;
}

const sanitizeSessionKind = (raw: unknown): SessionKind =>
  typeof raw === 'string' && VALID_KINDS.has(raw)
    ? ((raw === 'hooks' ? 'hook' : raw) as SessionKind)
    : 'group';

/** Sole reader of `caller.token`, `caller.turn`, and `caller.unlock` (Wall 1). */
export function whoAsks(caller: GateCaller, grants: StandingJobGrantStore): Asker {
  const { token, turn, unlock } = caller;
  const tokenRevoked = token.revoked_at !== null;
  const dashboardUnlocked = unlock.unlocked === true;
  const scheduledJob = turn ? sanitizeJob(turn.scheduled_job) : null;

  let kind: AskerKind = 'nobody';
  let secureAgent = false;
  let column: AskerColumn = 'nobody';
  let freshTouch = false;

  if (!tokenRevoked) {
    if (token.surface === 'dashboard') {
      if (dashboardUnlocked && (turn === null || turn.session_kind === 'dashboard')) {
        kind = 'owner_at_dashboard';
        column = 'owner_at_dashboard';
        freshTouch = unlock.fresh_touch === true;
      }
    } else if (
      turn !== null &&
      token.may_vouch_owner_turn === true &&
      turn.sender_is_owner === true &&
      nonEmpty(turn.session_id)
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

  const sessionKind =
    kind === 'owner_at_dashboard' ? 'dashboard' : sanitizeSessionKind(turn?.session_kind);
  const sessionId =
    kind === 'owner_at_dashboard'
      ? nonEmpty(turn?.session_id)
        ? turn.session_id
        : 'dashboard'
      : typeof turn?.session_id === 'string'
        ? turn.session_id
        : 'anonymous';
  const turnId = nonEmpty(turn?.turn_id) ? turn.turn_id : null;
  const ch = turn?.approval_channel;
  const context: CallerContext = Object.freeze({
    session_id: sessionId,
    ...(turnId ? { turn_id: turnId } : {}),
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
  const sessionKey = `${token.id}\0${sessionId}`;

  return Object.freeze({
    kind,
    freshTouch,
    permissions: ASKER_PERMISSIONS[column],
    context,
    callerId: `${token.surface}:${token.id}:${sessionId}`,
    callerLabel: token.label,
    tokenId: token.id,
    tokenRevoked,
    approvalChannels: Object.freeze([...token.approval_channels]),
    dashboardUnlocked,
    sessionKey,
    turnKey: turnId !== null ? `${sessionKey}\0t:${turnId}` : `${sessionKey}\0w`,
    hasTurnId: turnId !== null,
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
  if (asker.tokenRevoked)
    throw new EngineApiError('unauthorized', 'Bearer token has been revoked.');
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
