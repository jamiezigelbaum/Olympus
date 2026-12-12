// Host-fact extraction for OpenClaw turns (Plan 6, R18, freeze review C, M0 test 3).
// Two separate derivations — one for OpenClawPluginToolContext, one for PluginHookToolContext —
// sharing only the session-key kind table; never caches or borrows context across calls.

import { createHash } from 'node:crypto';
import type { ScheduledJobContext, SessionKind, TurnFacts } from '@olympus/memory-core';
import { sanitizeTurnFacts } from '../http-client.ts';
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

export { sanitizeTurnFacts };

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const asObj = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

function isLoopbackProviderUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

export function extractAgentId(
  ctx: { readonly agentId?: unknown; readonly sessionKey?: unknown } | undefined,
): string | undefined {
  const direct = nonEmpty(typeof ctx?.agentId === 'string' ? ctx.agentId : undefined);
  if (direct) return direct;
  const key = nonEmpty(typeof ctx?.sessionKey === 'string' ? ctx.sessionKey : undefined);
  if (!key) return undefined;
  const parts = key.split(':');
  if (parts[0]?.toLowerCase() === 'agent' && parts[1]?.trim()) return parts[1].trim();
  return undefined;
}

function findAgentConfig(openClawConfig: unknown, agentId: string): Record<string, unknown> | null {
  const root = asObj(openClawConfig);
  const agents = asObj(root?.agents);
  if (!agents) return null;
  const entries = asObj(agents.entries);
  if (entries && Object.hasOwn(entries, agentId)) {
    return asObj(entries[agentId]);
  }
  if (Array.isArray(agents.list)) {
    for (const raw of agents.list) {
      const rec = asObj(raw);
      if (rec && rec.id === agentId) return rec;
    }
  }
  return null;
}

function collectModelSlotRefs(slot: unknown): string[] | null {
  if (typeof slot === 'string') return slot.trim() ? [slot.trim()] : null;
  const obj = asObj(slot);
  if (!obj) return null;
  if (typeof obj.primary !== 'string' || !obj.primary.trim()) return null;
  const out = [obj.primary.trim()];
  if (obj.fallbacks !== undefined) {
    if (!Array.isArray(obj.fallbacks)) return null;
    for (const fb of obj.fallbacks) {
      if (typeof fb !== 'string' || !fb.trim()) return null;
      out.push(fb.trim());
    }
  }
  return out;
}

/**
 * Verifies every configured model slot and modelPolicy.allow entry for `agentId` resolves
 * strictly to loopback-backed providers (local inference or local verified-enclave proxies).
 * Fails closed on any missing policy, missing provider, or non-loopback endpoint (R21).
 */
export function verifyOpenClawAgentSecureSlots(
  openClawConfig: unknown,
  agentId?: string,
): boolean {
  const id = nonEmpty(agentId);
  if (!id) return false;
  const agent = findAgentConfig(openClawConfig, id);
  if (!agent) return false;
  const providers = asObj(asObj(asObj(openClawConfig)?.models)?.providers);
  if (!providers) return false;

  const policy = asObj(agent.modelPolicy);
  const allow = policy?.allow;
  if (!Array.isArray(allow) || allow.length === 0) return false;

  const refs: string[] = [];
  for (const item of allow) {
    if (typeof item !== 'string' || !item.trim()) return false;
    refs.push(item.trim());
  }

  const primaryRefs = collectModelSlotRefs(agent.model);
  if (!primaryRefs) return false;
  refs.push(...primaryRefs);

  if (agent.utilityModel !== undefined) {
    const utilRefs = collectModelSlotRefs(agent.utilityModel);
    if (!utilRefs) return false;
    refs.push(...utilRefs);
  }

  const agentModels = asObj(agent.models);
  if (agentModels) {
    for (const key of Object.keys(agentModels)) refs.push(key.trim());
  }

  for (const ref of refs) {
    const slash = ref.indexOf('/');
    if (slash <= 0) return false;
    const providerId = ref.slice(0, slash);
    if (providerId === '*') return false;
    const provider = asObj(providers[providerId]);
    if (!provider || !isLoopbackProviderUrl(provider.baseUrl)) return false;
    const modelPart = ref.slice(slash + 1);
    if (modelPart && modelPart !== '*' && Array.isArray(provider.models)) {
      const matched = provider.models
        .map(asObj)
        .find((m) => m !== null && m.id === modelPart);
      if (matched && matched.baseUrl !== undefined && !isLoopbackProviderUrl(matched.baseUrl)) {
        return false;
      }
    }
  }
  return true;
}

/** Unidentified models count as private (R18, R21). */
export function isPrivateModelAgent(
  openClawConfig?: unknown,
  verifySecureModelSlots?: (cfg: unknown, agentId?: string) => boolean,
  agentId?: string,
): boolean {
  try {
    if (verifySecureModelSlots) {
      return verifySecureModelSlots(openClawConfig, agentId) !== true;
    }
    if (agentId !== undefined) {
      return verifyOpenClawAgentSecureSlots(openClawConfig, agentId) !== true;
    }
    return true;
  } catch {
    return true;
  }
}
