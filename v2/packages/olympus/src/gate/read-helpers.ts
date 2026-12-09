// Read-path helpers: single verbs.read door and delivery/answer finalization (Wall 2, A24).

import type {
  AnswerInput,
  AnswerResult,
  CallerContext,
  Limits,
  ReadInput,
  ReadResult,
  ReadScope,
  VerbCallOptions,
  VerbOutcome,
  Verbs,
} from '@olympus/memory-core';
import type { PolicyReader } from '../contracts.ts';
import {
  ANSWER_TURN_CAP_HINT,
  applyReadDelivery,
  SECURE_SENT_MARKER,
  type AuditLogger,
} from '../delivery/index.ts';
import type { EngineReadResult } from '../engine/api-types.ts';
import { callerBindingKey, hashGateRequest, type ApprovalStore } from './approvals.ts';
import type { TurnCapTracker } from './caps.ts';
import type { Asker } from './turn.ts';

/** Sole call site for `verbs.read` inside `gate/` (L12 step-back structural invariant). */
export function invokeVerbsRead(
  verbs: Verbs,
  scope: ReadScope,
  input: ReadInput,
  options?: VerbCallOptions,
): Promise<VerbOutcome<ReadResult>> {
  return verbs.read(scope, input, options);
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
