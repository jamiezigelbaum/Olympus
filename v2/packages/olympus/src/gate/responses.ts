// Read/answer response finalization, empty non-owner builders, and delivery notices (Plan 6, R18, R20).

import type {
  AnswerInput,
  AnswerResult,
  ApprovalPromptRef,
  Limits,
  ListInput,
  ListResult,
  ReadInput,
  ReadResult,
  SearchResult,
  VerbOutcome,
} from '@olympus/memory-core';
import type { PolicyReader } from '../contracts.ts';
import {
  ANSWER_TURN_CAP_HINT,
  applyReadDelivery,
  SECURE_SENT_MARKER,
  type AuditLogger,
} from '../delivery/index.ts';
import type { EngineReadResult, ManageOperation, ManageResult } from '../engine/api-types.ts';
import { callerBindingKey, hashGateRequest, type ApprovalStore } from './approvals.ts';
import type { TurnCapTracker } from './caps.ts';
import type { Asker } from './turn.ts';

export function emptyList(input: ListInput): VerbOutcome<ListResult> {
  const kind = input.kind ?? 'items';
  return {
    status: 'done',
    kind,
    items: kind === 'items' ? [] : undefined,
    conversations: kind === 'conversations' ? [] : undefined,
    folders: kind === 'folders' ? [] : undefined,
    counts: kind === 'count' ? [] : undefined,
    total_matching: 0,
    exact_count: kind === 'count' ? 0 : undefined,
    next_cursor: null,
  };
}

export const emptySearch = (): VerbOutcome<SearchResult> => ({
  status: 'done',
  hits: [],
  total_matching: 0,
  facets: { by_source: [], by_year: [], by_person: [], by_folder: [] },
  pool_capped: false,
});

export const emptyAnswer = (): VerbOutcome<AnswerResult> => ({
  status: 'done',
  answer: '',
  citations: [],
  coverage: {
    searched_sources: [],
    items_considered: 0,
    pending_extract_count: 0,
    pending_judge_count: 0,
    parked_failure_count: 0,
    unreadable_count: 0,
    partial_extract_count: 0,
    names_only_count: 0,
    stale_accounts: [],
  },
  model_used: 'none',
  secure: false,
});

export function emptyManage(
  action: ManageOperation['action'],
  summary: string,
  approval_required?: ApprovalPromptRef,
): VerbOutcome<ManageResult> {
  if (action === 'status') {
    return {
      status: 'done',
      action: 'status',
      summary,
      data: {
        engine_version: '2.0.0',
        uptime_ms: 0,
        summary_line: summary,
        sources: [],
        needs_you: [],
        in_progress: {
          extracting: 0,
          judging: 0,
          embedding: 0,
          downloading_models: 0,
          estimated_remaining_ms: null,
        },
        spending: [],
        models: [],
        limits: [],
      },
    };
  }
  if (action === 'doctor') return { status: 'done', action, summary, checks: [], passkeys: [] };
  if (action === 'models')
    return { status: 'done', action, summary, assignments: [], approval_required };
  return { status: 'done', action, summary, approval_required };
}

export const withNotice = <T extends object>(
  outcome: VerbOutcome<T>,
  notice?: string,
): VerbOutcome<T> =>
  notice && outcome.status === 'done'
    ? ({ ...outcome, delivery_notice: notice } as VerbOutcome<T>)
    : outcome;

export interface ResponseDeps {
  readonly policy: PolicyReader;
  readonly limits: Limits;
  readonly dashboardBaseUrl: string;
  readonly audit: AuditLogger;
  readonly caps: TurnCapTracker;
  readonly approvals: ApprovalStore;
  readonly nowMs: () => number;
}

/** Single delivery door for every `read` outcome (Round 4 finding #6). */
export async function deliverRead(
  deps: ResponseDeps,
  asker: Asker,
  input: ReadInput,
  result: ReadResult,
  secureIds: readonly string[],
  skipMarker: boolean,
): Promise<VerbOutcome<EngineReadResult>> {
  const { context } = asker;
  const marked =
    secureIds.length > 0 && !skipMarker ? { ...result, secure_marker: SECURE_SENT_MARKER } : result;
  const delivered = applyReadDelivery({
    result: marked,
    sendToOwner: input.send_to_owner === true,
    supportsDirectSend: context.supports_direct_send,
    ownerDirectSendTarget: deps.policy.get().owner_direct_send_target,
    limits: deps.limits,
    dashboardBaseUrl: deps.dashboardBaseUrl,
    isOwnerTurn: asker.permissions.directSend,
  });
  const now = deps.nowMs();
  const mode = deps.policy.get().secure_send_mode;
  const handoff = delivered.result.direct_send_handoff;
  if (handoff) {
    const itemIds = result.items.filter((i) => i.text !== null).map((i) => i.item_id);
    const msgIds =
      itemIds.length > 0
        ? []
        : (result.messages ?? []).filter((m) => m.text !== null).map((m) => m.item_id);
    deps.audit.registerDelivery(handoff.delivery_id, {
      surfaceTokenId: context.surface_token_id,
      surface: context.surface,
      sessionId: context.session_id,
      turnId: context.turn_id ?? null,
      itemIds: itemIds.length > 0 ? itemIds : msgIds,
      chars: handoff.receipt.chars,
      mode,
      createdAt: now,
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
    await deps.audit.record({
      ts: now,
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

export async function finalizeAnswer(
  deps: ResponseDeps,
  asker: Asker,
  input: AnswerInput,
  outcome: { readonly status: 'done' } & AnswerResult,
  opts: {
    readonly skipCaps: boolean;
    readonly skipMarker: boolean;
    readonly requiresApprovalMode: boolean;
  },
): Promise<VerbOutcome<AnswerResult>> {
  const { context } = asker;
  const now = deps.nowMs();
  const mode = deps.policy.get().secure_send_mode;
  const recordAudit = (chars: number) =>
    deps.audit.record({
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
  if (opts.skipCaps) {
    await recordAudit(outcome.answer.length);
    return outcome;
  }
  const remaining = deps.caps.getRemainingAnswerChars(context, now);
  if (remaining === 0) {
    return {
      ...outcome,
      answer: ANSWER_TURN_CAP_HINT,
      truncated_at_turn_cap: true,
      continuation_hint: ANSWER_TURN_CAP_HINT,
      secure_marker: opts.skipMarker ? undefined : SECURE_SENT_MARKER,
    };
  }
  const effectiveLen = Math.min(outcome.answer.length, remaining);
  if (opts.requiresApprovalMode && effectiveLen > deps.limits.PRIVATE_MODEL_ANSWER_FLOW_CHARS) {
    const callerKey = callerBindingKey(context);
    const requestHash = hashGateRequest('answer', input);
    if (!deps.approvals.claimApproved(callerKey, requestHash, now)) {
      const pending = deps.approvals.getOrCreatePending({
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
        approval_required: deps.approvals.toPromptRef(pending),
      };
    }
  }
  deps.caps.commitAnswerChars(context, effectiveLen, now);
  await recordAudit(effectiveLen);
  if (outcome.answer.length > remaining) {
    return {
      ...outcome,
      answer: `${outcome.answer.slice(0, remaining)}\n${ANSWER_TURN_CAP_HINT}`,
      truncated_at_turn_cap: true,
      continuation_hint: ANSWER_TURN_CAP_HINT,
      secure_marker: opts.skipMarker ? undefined : SECURE_SENT_MARKER,
    };
  }
  return opts.skipMarker ? outcome : { ...outcome, secure_marker: SECURE_SENT_MARKER };
}
