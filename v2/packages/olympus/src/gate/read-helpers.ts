// Read-path helpers: Secure unit grouping, partial-cap reads, and delivery finalization.

import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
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
import type { PolicyReader } from '../contracts.ts';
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
import type { Asker } from './turn.ts';

export interface SecureUnitsResult {
  readonly unitByItemId: ReadonlyMap<string, string>;
  readonly units: readonly string[];
  readonly titles: readonly string[];
}

/**
 * Inspects which Secure units a read request would touch using metadata only.
 * Never calls `verbs.read` and never retains or returns item text (Amendment 13 rule 2).
 */
export async function inspectSecureReadMetadata(params: {
  readonly input: ReadInput;
  readonly callerId: string;
  readonly limits: Limits;
  readonly verbs: Verbs;
  readonly store?: Store;
}): Promise<SecureUnitsResult> {
  const { input, callerId, limits, verbs, store } = params;
  const unitByItemId = new Map<string, string>();
  const unitSet = new Set<string>();
  const titles: string[] = [];
  const privateScope = mintCallerScope(callerId, LEVEL_PRIVATE);
  const fallbackConv = input.conversation_id ?? input.filter?.conversation_id ?? null;

  const recordUnit = (itemId: string, convId: string | null, title: string | null): void => {
    const resolvedConv = convId ?? fallbackConv;
    const unitKey = resolvedConv ? `conv:${resolvedConv}` : `item:${itemId}`;
    unitByItemId.set(itemId, unitKey);
    unitSet.add(unitKey);
    if (title) titles.push(title);
  };

  if (store) {
    let rows: readonly {
      readonly id: string;
      readonly tier: number;
      readonly conversation_id: string | null;
      readonly title: string | null;
    }[] = [];
    if (input.item_ids && input.item_ids.length > 0) {
      rows = await store.getItems(privateScope, input.item_ids);
    } else if (input.span) {
      const single = await store.getItem(privateScope, input.span.item_id);
      rows = single ? [single] : [];
    } else if (input.conversation_id) {
      rows = await store.getConversationWindow(
        privateScope,
        input.conversation_id,
        input.last_n ?? limits.READ_DEFAULT_WINDOW_MESSAGES,
      );
    } else if (input.filter) {
      const listed = await store.listItems(privateScope, {
        filter: input.filter,
        limit: input.last_n ?? limits.READ_DEFAULT_WINDOW_MESSAGES,
      });
      rows = listed.items;
    }
    for (const row of rows) {
      if (row.tier >= LEVEL_SECURE) {
        recordUnit(row.id, row.conversation_id, row.title);
      }
    }
    return { unitByItemId, units: Array.from(unitSet), titles };
  }

  const listQuery = input.conversation_id
    ? {
        kind: 'items' as const,
        conversation_id: input.conversation_id,
        limit: input.last_n ?? limits.READ_DEFAULT_WINDOW_MESSAGES,
      }
    : input.filter
      ? {
          kind: 'items' as const,
          ...input.filter,
          limit: input.last_n ?? limits.READ_DEFAULT_WINDOW_MESSAGES,
        }
      : { kind: 'items' as const, limit: limits.LIST_MAX_LIMIT };
  const listed = await verbs.list(privateScope, listQuery);
  if (listed.status !== 'done' || !listed.items) {
    return { unitByItemId, units: [], titles };
  }
  const wantedIds =
    input.item_ids && input.item_ids.length > 0
      ? new Set(input.item_ids)
      : input.span
        ? new Set([input.span.item_id])
        : null;
  for (const card of listed.items) {
    if (wantedIds && !wantedIds.has(card.item_id)) continue;
    if (card.secure) {
      recordUnit(card.item_id, card.conversation_id, card.title);
    }
  }
  return { unitByItemId, units: Array.from(unitSet), titles };
}

/**
 * Ensures a Secure read returns only items/messages whose units were reserved by the gate.
 */
export function restrictReadToAllowedUnits(params: {
  readonly result: ReadResult;
  readonly unitByItemId: ReadonlyMap<string, string>;
  readonly allowedUnits: ReadonlySet<string>;
  readonly fallbackConv: string | null;
}): ReadResult {
  const { result, unitByItemId, allowedUnits, fallbackConv } = params;
  let extraOmitted = 0;
  const isAllowed = (itemId: string): boolean => {
    const unitKey =
      unitByItemId.get(itemId) ?? (fallbackConv ? `conv:${fallbackConv}` : `item:${itemId}`);
    return allowedUnits.has(unitKey);
  };
  const items = result.items.map((item) => {
    if (!item.secure || item.text === null || isAllowed(item.item_id)) return item;
    extraOmitted += 1;
    return {
      ...item,
      text: null,
      end_char: item.start_char,
      total_chars: 0,
      omitted_reason: 'secure_withheld' as const,
    };
  });
  const messages = result.messages?.map((msg) => {
    if (!msg.secure || msg.text === null || isAllowed(msg.item_id)) return msg;
    extraOmitted += 1;
    return {
      ...msg,
      text: null,
      formatted_line: null,
      omitted_reason: 'secure_withheld' as const,
    };
  });
  if (extraOmitted === 0) return result;
  return {
    ...result,
    items,
    messages,
    omitted_secure_count: result.omitted_secure_count + extraOmitted,
    denied_reason: result.denied_reason ?? FOURTH_ITEM_REFUSAL,
  };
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
  readonly asker: Asker;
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
  const { asker, input, outcome, skipCaps, skipMarker, requiresApprovalMode } = params;
  const { context } = asker;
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
    const claimed = approvals.claimApproved(callerKey, requestHash, now);
    if (!claimed) {
      const pending = approvals.getOrCreatePending({
        callerKey,
        callerLabel: asker.callerLabel,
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
