// Read/answer response finalization, empty non-owner builders, and delivery notices (Plan 6, R18, R20, A40).

import type {
  AnswerInput,
  AnswerResult,
  ApprovalPromptRef,
  CallerContext,
  Limits,
  ListInput,
  ListResult,
  ReadInput,
  ReadResult,
  SearchResult,
  VerbOutcome,
} from '@olympus/memory-core';
import type { PolicyReader, SecureSendMode } from '../contracts.ts';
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

const EMPTY_COUNTS = {
  pending_extract_count: 0,
  pending_judge_count: 0,
  parked_failure_count: 0,
  unreadable_count: 0,
  partial_extract_count: 0,
  names_only_count: 0,
} as const;

export const emptyList = (input: ListInput): VerbOutcome<ListResult> => {
  const kind = input.kind ?? 'items';
  return {
    status: 'done',
    kind,
    ...(kind === 'items'
      ? { items: [] }
      : kind === 'conversations'
        ? { conversations: [] }
        : kind === 'participants'
          ? { participants: [] }
          : kind === 'folders'
            ? { folders: [] }
            : { counts: [], exact_count: 0 }),
    total_matching: 0,
    next_cursor: null,
  };
};

export const emptySearch = (): VerbOutcome<SearchResult> => ({
  status: 'done',
  hits: [],
  total_matching: 0,
  facets: { by_source: [], by_year: [], by_person: [], by_folder: [] },
  pool_capped: false,
});

export const emptyAnswer = (): { readonly status: 'done' } & AnswerResult => ({
  status: 'done',
  answer: '',
  citations: [],
  coverage: { searched_sources: [], items_considered: 0, ...EMPTY_COUNTS, stale_accounts: [] },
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
        engine_version: '2.0.1',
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
  const extra =
    action === 'doctor'
      ? { checks: [], passkeys: [] }
      : (action as string) === 'models'
        ? { assignments: [], approval_required }
        : { approval_required };
  return { status: 'done', action, summary, ...extra } as unknown as VerbOutcome<ManageResult>;
}

const auditMeta = (c: CallerContext, mode: SecureSendMode, ts: number) => ({
  ts,
  mode,
  surface: c.surface,
  surface_token_id: c.surface_token_id,
  session_id: c.session_id,
  turn_id: c.turn_id ?? null,
});

export interface ResponseDeps {
  readonly policy: PolicyReader;
  readonly limits: Limits;
  readonly dashboardBaseUrl: string;
  readonly audit: AuditLogger;
  readonly caps: TurnCapTracker;
  readonly approvals: ApprovalStore;
  readonly nowMs: () => number;
}

/** Single delivery door for every completed `read` outcome (Round 4 finding #6, A40). */
export async function deliverRead(
  deps: ResponseDeps,
  asker: Asker,
  input: ReadInput,
  result: ReadResult,
  secureIds: readonly string[],
  skipMarker: boolean,
): Promise<VerbOutcome<EngineReadResult>> {
  const { context } = asker;
  const currentPolicy = deps.policy.get();
  const direct = input.send_to_owner === true && context.supports_direct_send;
  const includeSecureMarker = secureIds.length > 0 && !skipMarker;
  const delivered = applyReadDelivery({
    result:
      !direct && includeSecureMarker ? { ...result, secure_marker: SECURE_SENT_MARKER } : result,
    sendToOwner: input.send_to_owner === true,
    supportsDirectSend: context.supports_direct_send,
    ownerDirectSendTarget: currentPolicy.owner_direct_send_target,
    limits: deps.limits,
    dashboardBaseUrl: deps.dashboardBaseUrl,
    isOwnerTurn: asker.permissions.directSend,
  });
  const now = deps.nowMs();
  const mode = currentPolicy.secure_send_mode;
  const handoff = delivered.result.direct_send_handoff;
  if (handoff && delivered.directSendReceipt) {
    const { direct_send_handoff: _omitted, ...reply } = delivered.result;
    const itemIds = [...result.items, ...(result.messages ?? [])]
      .filter((e) => e.text !== null)
      .map((e) => e.item_id);
    deps.audit.registerDelivery(handoff.delivery_id, {
      caller: context,
      itemIds,
      mode,
      createdAt: now,
      reply,
      receipt: delivered.directSendReceipt,
      includeSecureMarker,
    });
  }
  if (secureIds.length > 0) {
    const chars = handoff
      ? delivered.directSendChars
      : [...delivered.result.items, ...(delivered.result.messages ?? [])].reduce(
          (sum, e) => sum + (e.secure && e.text ? e.text.length : 0),
          0,
        );
    await deps.audit.record({
      ...auditMeta(context, mode, now),
      event: handoff ? 'secure_direct_send' : 'secure_read',
      item_ids: secureIds,
      chars,
      delivery_id: handoff?.delivery_id,
      ...(handoff ? { status: 'handed_off' as const } : {}),
    });
  }
  return { status: 'done', ...delivered.result };
}

export async function finalizeAnswer(
  deps: ResponseDeps,
  asker: Asker,
  input: AnswerInput,
  outcome: { readonly status: 'done' } & AnswerResult,
  requiresApprovalMode: boolean,
): Promise<VerbOutcome<AnswerResult>> {
  const { context, permissions } = asker;
  const now = deps.nowMs();
  const mode = deps.policy.get().secure_send_mode;
  const recordAudit = (chars: number) =>
    deps.audit.record({
      ...auditMeta(context, mode, now),
      event: 'secure_answer',
      item_ids: outcome.citations.filter((c) => c.secure).map((c) => c.item_id),
      chars,
    });
  if (!permissions.readCapped) {
    await recordAudit(outcome.answer.length);
    return outcome;
  }
  const remaining = deps.caps.getRemainingAnswerChars(asker, now);
  if (remaining === 0) {
    return {
      ...outcome,
      answer: ANSWER_TURN_CAP_HINT,
      truncated_at_turn_cap: true,
      continuation_hint: ANSWER_TURN_CAP_HINT,
      secure_marker: SECURE_SENT_MARKER,
    };
  }
  const effectiveLen = Math.min(outcome.answer.length, remaining);
  if (requiresApprovalMode && effectiveLen > deps.limits.PRIVATE_MODEL_ANSWER_FLOW_CHARS) {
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
        ...emptyAnswer(),
        coverage: outcome.coverage,
        model_used: outcome.model_used,
        secure: true,
        approval_required: deps.approvals.toPromptRef(pending),
      };
    }
  }
  deps.caps.commitAnswerChars(asker, effectiveLen, now);
  await recordAudit(effectiveLen);
  const capped = outcome.answer.length > remaining;
  return {
    ...outcome,
    ...(capped
      ? {
          answer: `${outcome.answer.slice(0, remaining)}\n${ANSWER_TURN_CAP_HINT}`,
          truncated_at_turn_cap: true,
          continuation_hint: ANSWER_TURN_CAP_HINT,
        }
      : {}),
    secure_marker: SECURE_SENT_MARKER,
  };
}
