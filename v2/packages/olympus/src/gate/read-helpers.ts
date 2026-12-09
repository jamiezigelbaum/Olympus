// Read-path helpers: Secure unit grouping, partial-cap reads, and delivery finalization.

import {
  LEVEL_PRIVATE,
  type AnswerInput,
  type AnswerResult,
  type CallerContext,
  type Limits,
  type ReadInput,
  type ReadItemPayload,
  type ReadResult,
  type ReadScope,
  type Store,
  type VerbOutcome,
  type Verbs,
} from '@olympus/memory-core';
import type { GateCaller, PolicyReader } from '../contracts.ts';
import {
  ANSWER_TURN_CAP_HINT,
  applyReadDelivery,
  FOURTH_ITEM_REFUSAL,
  SECURE_SENT_MARKER,
  type AuditLogger,
} from '../delivery/index.ts';
import type { EngineReadResult } from '../engine/api-types.ts';
import { callerBindingKey, hashGateRequest, type ApprovalStore } from './approvals.ts';
import type { TurnCapTracker } from './caps.ts';
import { mintCallerScope } from './scope.ts';

export interface SecureUnitsResult {
  readonly unitByItemId: ReadonlyMap<string, string>;
  readonly units: readonly string[];
  readonly titles: readonly string[];
}

export async function collectSecureUnits(params: {
  readonly probe: ReadResult;
  readonly input: ReadInput;
  readonly callerId: string;
  readonly store?: Store;
}): Promise<SecureUnitsResult> {
  const { probe, input, callerId, store } = params;
  const unitByItemId = new Map<string, string>();
  const unitSet = new Set<string>();
  const titles: string[] = [];
  const secureIds = Array.from(
    new Set([
      ...probe.items.filter((i) => i.secure).map((i) => i.item_id),
      ...(probe.messages ?? []).filter((m) => m.secure).map((m) => m.item_id),
    ]),
  );
  const convById = new Map<string, string>();
  if (store && secureIds.length > 0) {
    const rows = await store.getItems(mintCallerScope(callerId, LEVEL_PRIVATE), secureIds);
    for (const row of rows) {
      if (row.conversation_id) convById.set(row.id, row.conversation_id);
    }
  }
  const fallbackConv = input.conversation_id ?? input.filter?.conversation_id ?? null;
  for (const item of probe.items) {
    if (!item.secure) continue;
    const convId = convById.get(item.item_id) ?? fallbackConv;
    const unitKey = convId ? `conv:${convId}` : `item:${item.item_id}`;
    unitByItemId.set(item.item_id, unitKey);
    unitSet.add(unitKey);
    if (item.title) titles.push(item.title);
  }
  for (const msg of probe.messages ?? []) {
    if (!msg.secure) continue;
    const convId = convById.get(msg.item_id) ?? fallbackConv;
    const unitKey = convId ? `conv:${convId}` : `item:${msg.item_id}`;
    unitByItemId.set(msg.item_id, unitKey);
    unitSet.add(unitKey);
  }
  return { unitByItemId, units: Array.from(unitSet), titles };
}

export async function executePartialRead(params: {
  readonly verbs: Verbs;
  readonly secureScope: ReadScope;
  readonly input: ReadInput;
  readonly probe: ReadResult;
  readonly unitByItemId: ReadonlyMap<string, string>;
  readonly allowedUnits: ReadonlySet<string>;
}): Promise<VerbOutcome<ReadResult>> {
  const { verbs, secureScope, input, probe, unitByItemId, allowedUnits } = params;
  if (probe.items.length > 0) {
    const allowedIds = probe.items
      .filter((i) => !i.secure || allowedUnits.has(unitByItemId.get(i.item_id)!))
      .map((i) => i.item_id);
    const partial = await verbs.read(secureScope, {
      item_ids: allowedIds,
      send_to_owner: input.send_to_owner,
      call_id: input.call_id,
    });
    if (partial.status !== 'done') return partial;
    const byId = new Map<string, ReadItemPayload>(partial.items.map((i) => [i.item_id, i]));
    let omitted = partial.omitted_secure_count;
    const merged = probe.items.map((stub) => {
      const hit = byId.get(stub.item_id);
      if (hit) return hit;
      if (stub.secure) omitted += 1;
      return stub;
    });
    return {
      ...partial,
      status: 'done',
      items: merged,
      omitted_secure_count: omitted,
      denied_reason: FOURTH_ITEM_REFUSAL,
    };
  }

  const probeMessages = probe.messages ?? [];
  const allowedMsgIds = probeMessages
    .filter((m) => m.secure && allowedUnits.has(unitByItemId.get(m.item_id)!))
    .map((m) => m.item_id);
  const partial =
    allowedMsgIds.length > 0
      ? await verbs.read(secureScope, { item_ids: allowedMsgIds, call_id: input.call_id })
      : { status: 'done' as const, items: [], omitted_secure_count: 0 };
  if (partial.status !== 'done') return partial;
  const byId = new Map<string, ReadItemPayload>(partial.items.map((i) => [i.item_id, i]));
  let omitted = 0;
  const messages = probeMessages.map((stub) => {
    const hit = byId.get(stub.item_id);
    if (hit && hit.text !== null) {
      return {
        ...stub,
        text: hit.text,
        formatted_line: stub.formatted_line ?? `${stub.sender.display_name}: ${hit.text}`,
        omitted_reason: undefined,
      };
    }
    if (stub.secure && stub.text === null) omitted += 1;
    return stub;
  });
  return {
    ...probe,
    status: 'done',
    messages,
    omitted_secure_count: omitted,
    denied_reason: FOURTH_ITEM_REFUSAL,
  };
}

export async function finalizeReadDelivery(params: {
  readonly context: CallerContext;
  readonly input: ReadInput;
  readonly result: ReadResult;
  readonly isOwnerTurn: boolean;
  readonly secureIds: readonly string[];
  readonly skipMarker: boolean;
  readonly policy: PolicyReader;
  readonly limits: Limits;
  readonly dashboardBaseUrl: string;
  readonly audit: AuditLogger;
  readonly nowMs: () => number;
}): Promise<VerbOutcome<EngineReadResult>> {
  const { context, input, result, isOwnerTurn, secureIds, skipMarker, policy, limits, audit } =
    params;
  const marked =
    secureIds.length > 0 && !skipMarker ? { ...result, secure_marker: SECURE_SENT_MARKER } : result;
  const delivered = applyReadDelivery({
    result: marked,
    sendToOwner: input.send_to_owner === true,
    supportsDirectSend: context.supports_direct_send,
    ownerDirectSendTarget: policy.get().owner_direct_send_target,
    limits,
    dashboardBaseUrl: params.dashboardBaseUrl,
    isOwnerTurn,
  });
  const mode = policy.get().secure_send_mode;
  const handoff = delivered.result.direct_send_handoff;
  if (handoff) {
    audit.registerDelivery(handoff.delivery_id, {
      surfaceTokenId: context.surface_token_id,
      surface: context.surface,
      sessionId: context.session_id,
      turnId: context.turn_id ?? null,
      itemIds: secureIds,
      chars: handoff.receipt.chars,
      mode,
    });
  }
  if (secureIds.length > 0) {
    const chars = handoff
      ? handoff.receipt.chars
      : delivered.result.items.reduce((s, i) => s + (i.secure && i.text ? i.text.length : 0), 0) +
        (delivered.result.messages ?? []).reduce(
          (s, m) => s + (m.secure && m.text ? m.text.length : 0),
          0,
        );
    await audit.record({
      ts: params.nowMs(),
      event: handoff ? 'secure_direct_send' : 'secure_read',
      item_ids: secureIds,
      chars,
      mode,
      surface: context.surface,
      surface_token_id: context.surface_token_id,
      session_id: context.session_id,
      turn_id: context.turn_id ?? null,
      delivery_id: handoff?.delivery_id,
    });
  }
  return { status: 'done', ...delivered.result };
}

export async function finalizeSecureAnswer(params: {
  readonly caller: GateCaller;
  readonly context: CallerContext;
  readonly input: AnswerInput;
  readonly outcome: { readonly status: 'done' } & AnswerResult;
  readonly skipCaps: boolean;
  readonly skipMarker: boolean;
  readonly requiresApprovalMode: boolean;
  readonly policy: PolicyReader;
  readonly limits: Limits;
  readonly caps: TurnCapTracker;
  readonly approvals: ApprovalStore;
  readonly audit: AuditLogger;
  readonly nowMs: () => number;
}): Promise<VerbOutcome<AnswerResult>> {
  const { caller, context, input, outcome, skipCaps, skipMarker, requiresApprovalMode } = params;
  const { policy, limits, caps, approvals, audit } = params;
  const now = params.nowMs();
  const mode = policy.get().secure_send_mode;
  const recordAudit = (chars: number) =>
    audit.record({
      ts: now,
      event: 'secure_answer',
      item_ids: outcome.citations.filter((c) => c.secure).map((c) => c.item_id),
      chars,
      mode,
      surface: context.surface,
      surface_token_id: context.surface_token_id,
      session_id: context.session_id,
      turn_id: context.turn_id ?? null,
    });

  if (skipCaps) {
    await recordAudit(outcome.answer.length);
    return outcome;
  }
  const remaining = caps.getRemainingAnswerChars(context, now);
  if (remaining === 0) {
    return {
      ...outcome,
      answer: ANSWER_TURN_CAP_HINT,
      truncated_at_turn_cap: true,
      continuation_hint: ANSWER_TURN_CAP_HINT,
      secure_marker: skipMarker ? undefined : SECURE_SENT_MARKER,
    };
  }
  const effectiveLen = Math.min(outcome.answer.length, remaining);
  if (requiresApprovalMode && effectiveLen > limits.PRIVATE_MODEL_ANSWER_FLOW_CHARS) {
    const callerKey = callerBindingKey(context);
    const requestHash = hashGateRequest('answer', input);
    const approved = approvals.findApprovedUnconsumed(callerKey, requestHash, now);
    if (!approved) {
      const pending = approvals.getOrCreatePending({
        callerKey,
        callerLabel: caller.token.label,
        requestHash,
        kind: 'send_secure',
        summary: `Send Secure-derived answer (${effectiveLen} chars) to private model`,
        metadata: { chars: effectiveLen },
        nowMs: now,
      });
      return {
        status: 'done',
        answer: '',
        citations: [],
        coverage: outcome.coverage,
        model_used: outcome.model_used,
        secure: true,
        approval_required: approvals.toPromptRef(pending),
      };
    }
    approvals.consumeApproved(approved.approval_id);
  }
  caps.commitAnswerChars(context, effectiveLen, now);
  await recordAudit(effectiveLen);
  if (outcome.answer.length > remaining) {
    return {
      ...outcome,
      answer: `${outcome.answer.slice(0, remaining)}\n${ANSWER_TURN_CAP_HINT}`,
      truncated_at_turn_cap: true,
      continuation_hint: ANSWER_TURN_CAP_HINT,
      secure_marker: skipMarker ? undefined : SECURE_SENT_MARKER,
    };
  }
  return skipMarker ? outcome : { ...outcome, secure_marker: SECURE_SENT_MARKER };
}
