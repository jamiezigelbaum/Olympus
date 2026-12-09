// Host-fact extraction for OpenClaw turns (Plan 6, R18, freeze review C, M0 test 3).
// Two separate derivations — one for OpenClawPluginToolContext, one for PluginHookToolContext —
// sharing only the session-key kind table; never caches or borrows context across calls.

import { createHash } from 'node:crypto';
import type { ScheduledJobContext, SessionKind, TurnFacts } from '@olympus/memory-core';
import type {
  OpenClawCronJob,
  OpenClawCronService,
  OpenClawPluginToolContext,
  PluginHookToolContext,
} from './types.ts';

const SEGMENT_KINDS: Readonly<Record<string, SessionKind>> = {
  group: 'group',
  channel: 'channel',
  cron: 'cron',
  subagent: 'subagent',
  acp: 'acp',
  hook: 'hook',
  hooks: 'hook',
  heartbeat: 'heartbeat',
};

const TRIGGER_KINDS: Readonly<Record<string, SessionKind>> = {
  cron: 'cron',
  heartbeat: 'heartbeat',
  subagent: 'subagent',
  acp: 'acp',
  hook: 'hook',
  hooks: 'hook',
};

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function classifySessionKey(sessionKey: string | undefined): {
  readonly kind: SessionKind;
  readonly isDirect: boolean;
} {
  const key = nonEmpty(sessionKey)?.toLowerCase();
  if (!key || key === 'global' || key === 'unknown') {
    return { kind: 'owner_dm', isDirect: false };
  }
  for (const seg of key.split(':')) {
    if (Object.hasOwn(SEGMENT_KINDS, seg)) {
      return { kind: SEGMENT_KINDS[seg]!, isDirect: false };
    }
  }
  return { kind: 'owner_dm', isDirect: true };
}

function hasHostGeneratedMark(ctx: OpenClawPluginToolContext): boolean {
  if (ctx.memoryFlush !== undefined && ctx.memoryFlush !== null) return true;
  if (ctx.backgroundRun !== undefined && ctx.backgroundRun !== null) return true;
  if (ctx.inputProvenance !== undefined && ctx.inputProvenance !== null) {
    if (ctx.inputProvenance.kind !== 'external_user') return true;
  }
  return false;
}

function classifyToolSessionKind(
  keyKind: SessionKind,
  ctx: OpenClawPluginToolContext | undefined,
): SessionKind {
  if (keyKind !== 'owner_dm') return keyKind;
  const provKind = nonEmpty(ctx?.inputProvenance?.kind)?.toLowerCase();
  const sourceTool = nonEmpty(ctx?.inputProvenance?.sourceTool)?.toLowerCase();
  if (provKind === 'inter_session') return 'subagent';
  if (provKind === 'internal_system') {
    if (sourceTool === 'heartbeat') return 'heartbeat';
    if (sourceTool === 'cron' || nonEmpty(ctx?.inputProvenance?.jobId)) return 'cron';
    return 'hook';
  }
  return 'owner_dm';
}

/**
 * Resolves `instructions_hash` from `getCron().list()` using `payload.message` verbatim
 * as stored (zero trimming or normalising; never hashes the assembled prompt).
 */
export async function resolveScheduledJob(
  jobId: string | undefined,
  cronService: OpenClawCronService | undefined,
): Promise<ScheduledJobContext | null> {
  if (typeof jobId !== 'string' || jobId.length === 0 || !cronService) {
    return null;
  }

  let jobs: readonly OpenClawCronJob[];
  try {
    jobs = await cronService.list();
  } catch {
    return null;
  }
  if (!Array.isArray(jobs)) return null;

  const job = jobs.find((entry) => entry?.id === jobId || entry?.jobId === jobId);
  const rawMessage = job?.payload?.message;
  if (typeof rawMessage !== 'string') {
    return null;
  }

  const instructionsHash = createHash('sha256').update(rawMessage, 'utf8').digest('hex');
  return { job_id: jobId, instructions_hash: instructionsHash };
}

/** Derives TurnFacts solely from the host's tool factory context. */
export async function extractToolTurnFacts(
  ctx: OpenClawPluginToolContext | undefined,
  cronService?: OpenClawCronService,
): Promise<TurnFacts> {
  const keyInfo = classifySessionKey(ctx?.sessionKey);
  const kind = classifyToolSessionKind(keyInfo.kind, ctx);
  const ownerTurn = Boolean(
    ctx && ctx.senderIsOwner === true && keyInfo.isDirect && !hasHostGeneratedMark(ctx),
  );
  const scheduledJob =
    kind === 'cron' || kind === 'heartbeat'
      ? await resolveScheduledJob(ctx?.inputProvenance?.jobId, cronService)
      : null;
  const turnId = nonEmpty(ctx?.runId);

  return sanitizeTurnFacts({
    session_id: nonEmpty(ctx?.sessionId) ?? nonEmpty(ctx?.sessionKey) ?? '',
    ...(turnId ? { turn_id: turnId } : {}),
    session_kind: kind,
    sender_is_owner: ownerTurn,
    scheduled_job: scheduledJob,
    supports_direct_send: ownerTurn,
    approval_channel: 'openclaw_card',
  });
}

/** Derives TurnFacts solely from the host's before_tool_call hook context. */
export function extractHookTurnFacts(ctx: PluginHookToolContext | undefined): TurnFacts {
  const keyInfo = classifySessionKey(ctx?.sessionKey);
  const triggerKey = nonEmpty(ctx?.trigger)?.toLowerCase() ?? '';
  const kind: SessionKind =
    keyInfo.kind !== 'owner_dm'
      ? keyInfo.kind
      : Object.hasOwn(TRIGGER_KINDS, triggerKey)
        ? TRIGGER_KINDS[triggerKey]!
        : 'owner_dm';

  const ownerTurn = Boolean(
    ctx &&
      ctx.requester?.senderIsOwner === true &&
      nonEmpty(ctx.requester.senderId) !== undefined &&
      ctx.trigger === 'user' &&
      keyInfo.isDirect,
  );
  const turnId = nonEmpty(ctx?.runId);

  return sanitizeTurnFacts({
    session_id: nonEmpty(ctx?.sessionId) ?? nonEmpty(ctx?.sessionKey) ?? '',
    ...(turnId ? { turn_id: turnId } : {}),
    session_kind: kind,
    sender_is_owner: ownerTurn,
    scheduled_job: null,
    supports_direct_send: ownerTurn,
    approval_channel: 'openclaw_card',
  });
}

/** Strips any extra keys so wire requests carry strictly TurnFacts only (freeze review C.1). */
export function sanitizeTurnFacts(turn: TurnFacts): TurnFacts {
  const scheduledJob =
    turn.scheduled_job === undefined
      ? undefined
      : turn.scheduled_job === null
        ? null
        : {
            job_id: turn.scheduled_job.job_id,
            instructions_hash: turn.scheduled_job.instructions_hash,
          };

  return {
    session_id: turn.session_id,
    ...(turn.turn_id !== undefined ? { turn_id: turn.turn_id } : {}),
    session_kind: turn.session_kind,
    sender_is_owner: Boolean(turn.sender_is_owner),
    ...(scheduledJob !== undefined ? { scheduled_job: scheduledJob } : {}),
    supports_direct_send: Boolean(turn.supports_direct_send),
    approval_channel: turn.approval_channel,
  };
}

/** Unidentified models count as private (R18; M4 wires verifySecureModelSlots for R21). */
export function isPrivateModelAgent(
  openClawConfig?: unknown,
  verifySecureModelSlots?: (cfg: unknown) => boolean,
): boolean {
  if (!verifySecureModelSlots) return true;
  try {
    return verifySecureModelSlots(openClawConfig) !== true;
  } catch {
    return true;
  }
}
