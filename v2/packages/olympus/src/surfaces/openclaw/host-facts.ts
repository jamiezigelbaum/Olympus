// Host-fact extraction for OpenClaw turns (Plan 6, R18, freeze review C, M0 test 3).
// Reads host-vouched fields only, never tool arguments or model text; emits strict TurnFacts.

import { createHash } from 'node:crypto';
import type { ScheduledJobContext, SessionKind, TurnFacts } from '@olympus/memory-core';
import type { OpenClawCronJob, OpenClawCronService, OpenClawToolContext } from './types.ts';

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

function classifySession(ctx: OpenClawToolContext | undefined): {
  kind: SessionKind;
  validDirectKey: boolean;
} {
  if (!ctx) return { kind: 'owner_dm', validDirectKey: false };

  const chatType = (nonEmpty(ctx.chatType) ?? nonEmpty(ctx.conversationType))?.toLowerCase();
  if (ctx.isGroup === true || chatType === 'group') {
    return { kind: 'group', validDirectKey: false };
  }
  if (chatType === 'channel') {
    return { kind: 'channel', validDirectKey: false };
  }

  const key = nonEmpty(ctx.sessionKey)?.toLowerCase();
  const keyValid = Boolean(key && key !== 'global' && key !== 'unknown');
  if (keyValid && key) {
    for (const seg of key.split(':')) {
      const segKind = SEGMENT_KINDS[seg];
      if (segKind) return { kind: segKind, validDirectKey: false };
    }
  }

  const triggerKind = TRIGGER_KINDS[nonEmpty(ctx.trigger)?.toLowerCase() ?? ''];
  if (triggerKind) return { kind: triggerKind, validDirectKey: false };

  const provKind = nonEmpty(ctx.inputProvenance?.kind)?.toLowerCase();
  const sourceTool = nonEmpty(ctx.inputProvenance?.sourceTool)?.toLowerCase();
  if (provKind === 'inter_session') {
    return { kind: 'subagent', validDirectKey: false };
  }
  if (provKind === 'internal_system') {
    if (sourceTool === 'heartbeat') return { kind: 'heartbeat', validDirectKey: false };
    if (sourceTool === 'cron' || nonEmpty(ctx.inputProvenance?.jobId)) {
      return { kind: 'cron', validDirectKey: false };
    }
    return { kind: 'hook', validDirectKey: false };
  }

  return { kind: 'owner_dm', validDirectKey: keyValid };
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

/** Maps OpenClaw tool context to strict TurnFacts; missing fields never guess owner status. */
export async function extractTurnFacts(
  ctx: OpenClawToolContext | undefined,
  cronService?: OpenClawCronService,
): Promise<TurnFacts> {
  const { kind, validDirectKey } = classifySession(ctx);
  const ownerFlag = Boolean(
    ctx &&
      ctx.senderIsOwner !== false &&
      ctx.requester?.senderIsOwner !== false &&
      (ctx.senderIsOwner === true || ctx.requester?.senderIsOwner === true),
  );
  const ownerTurn =
    kind === 'owner_dm' &&
    validDirectKey &&
    ownerFlag &&
    nonEmpty(ctx?.inputProvenance?.kind)?.toLowerCase() === 'external_user';

  const scheduledJob =
    kind === 'cron' || kind === 'heartbeat'
      ? await resolveScheduledJob(ctx?.inputProvenance?.jobId, cronService)
      : null;
  const turnId = nonEmpty(ctx?.turnId) ?? nonEmpty(ctx?.runId);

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

/** Merges hook context with factory-bound turn context (id first, then sessionKey). */
export function mergeFactoryContext(
  hookCtx: OpenClawToolContext | undefined,
  factoryContexts: ReadonlyMap<string, OpenClawToolContext>,
): OpenClawToolContext | undefined {
  const byId = hookCtx?.sessionId ? factoryContexts.get(`id:${hookCtx.sessionId}`) : undefined;
  const byKey = hookCtx?.sessionKey ? factoryContexts.get(`key:${hookCtx.sessionKey}`) : undefined;
  const factoryCtx = byId ?? byKey;
  if (!factoryCtx) return hookCtx;
  if (!hookCtx) return factoryCtx;
  return {
    ...factoryCtx,
    ...hookCtx,
    senderIsOwner: hookCtx.senderIsOwner ?? factoryCtx.senderIsOwner,
    requester: hookCtx.requester ?? factoryCtx.requester,
    inputProvenance: hookCtx.inputProvenance ?? factoryCtx.inputProvenance,
    trigger: hookCtx.trigger ?? factoryCtx.trigger,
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
