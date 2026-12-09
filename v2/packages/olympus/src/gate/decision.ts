// Single gate decision function shared by read, answer, manage, and checkApproval (Amendment 13).

import {
  LEVEL_PRIVATE,
  type AnswerInput,
  type ApprovalPromptRef,
  type CallerContext,
  type Limits,
  type ReadInput,
  type ReadResult,
  type Store,
  type VerbOutcome,
  type Verbs,
} from '@olympus/memory-core';
import {
  EngineApiError,
  type GateCaller,
  type ManageExecutor,
  type PolicyReader,
  type TapProof,
} from '../contracts.ts';
import { FOURTH_ITEM_REFUSAL } from '../delivery/index.ts';
import type { ManageOperation, ManageResult } from '../engine/api-types.ts';
import { callerBindingKey, hashGateRequest, type ApprovalStore } from './approvals.ts';
import type { TurnCapTracker } from './caps.ts';
import { attachResolvedLabels, resolveManageTargets } from './manage-names.ts';
import { resolveImportArchivePath } from './ops.ts';
import { collectSecureUnits } from './read-helpers.ts';
import { mintCallerScope } from './scope.ts';
import {
  classifyCaller,
  isFreshDashboardTouch,
  type StandingJobGrantStore,
  type TurnClassification,
} from './turn.ts';

export type DecisionRequest =
  | { readonly verb: 'read'; readonly input: ReadInput }
  | { readonly verb: 'answer'; readonly input: AnswerInput }
  | { readonly verb: 'manage'; readonly operation: ManageOperation; readonly callId?: string };

export type GateDecision =
  | { readonly kind: 'other_person' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'refuse_direct_send'; readonly reason: string }
  | { readonly kind: 'no_tap_needed' }
  | {
      readonly kind: 'flow_private';
      readonly context: CallerContext;
      readonly classification: TurnClassification;
      readonly probe?: ReadResult;
    }
  | { readonly kind: 'running'; readonly outcome: VerbOutcome<ReadResult> }
  | {
      readonly kind: 'refuse_cap';
      readonly context: CallerContext;
      readonly probe: ReadResult;
      readonly reason: string;
    }
  | {
      readonly kind: 'needs_approval';
      readonly context: CallerContext;
      readonly prompt: ApprovalPromptRef;
      readonly probe?: ReadResult;
      readonly action?: ManageOperation['action'];
      readonly summary?: string;
    }
  | {
      readonly kind: 'flow_secure';
      readonly context: CallerContext;
      readonly classification: TurnClassification;
      readonly skipCaps: boolean;
      readonly skipMarker: boolean;
      readonly requiresApprovalMode: boolean;
      readonly probe?: ReadResult;
      readonly unitByItemId?: ReadonlyMap<string, string>;
      readonly allowedUnits?: ReadonlySet<string>;
      readonly blockedUnits?: ReadonlySet<string>;
      readonly approvedId?: string;
    }
  | { readonly kind: 'ambiguous'; readonly result: ManageResult }
  | { readonly kind: 'settled'; readonly outcome: VerbOutcome<ManageResult> };

export function callerIdLabel(context: CallerContext): string {
  return `${context.surface}:${context.surface_token_id}:${context.session_id}`;
}

export interface GateDecisionDeps {
  readonly verbs: Verbs;
  readonly policy: PolicyReader;
  readonly limits: Limits;
  readonly nowMs: () => number;
  readonly store?: Store;
  readonly importRoot?: string;
  readonly approvals: ApprovalStore;
  readonly caps: TurnCapTracker;
  readonly standingGrants: StandingJobGrantStore;
  readonly findExecutor: (op: ManageOperation) => ManageExecutor;
}

export interface GateDecisionEngine {
  decide(
    caller: GateCaller,
    request: DecisionRequest,
    mode: 'execute' | 'check',
  ): Promise<GateDecision>;
  maybeCreateJobGrant(
    caller: GateCaller,
    context: CallerContext,
    omittedSecureCount: number,
  ): ApprovalPromptRef | undefined;
}

export function createGateDecisionEngine(deps: GateDecisionDeps): GateDecisionEngine {
  const { verbs, policy, nowMs, store, importRoot, approvals, caps, standingGrants, findExecutor } =
    deps;

  const needsInteractiveApproval = (
    context: CallerContext,
    classification: TurnClassification,
  ): boolean =>
    classification === 'owner_turn' &&
    !context.is_secure_model_agent &&
    (policy.get().secure_send_mode === 'ask_me_first' || context.surface === 'cli');

  const decideRead = async (
    caller: GateCaller,
    context: CallerContext,
    classification: TurnClassification,
    input: ReadInput,
    mode: 'execute' | 'check',
  ): Promise<GateDecision> => {
    if (
      input.send_to_owner === true &&
      context.supports_direct_send &&
      classification !== 'owner_turn'
    ) {
      return mode === 'check'
        ? { kind: 'refused' }
        : { kind: 'refuse_direct_send', reason: 'Direct send requires an owner turn.' };
    }
    if (classification === 'background') {
      return mode === 'check'
        ? { kind: 'no_tap_needed' }
        : { kind: 'flow_private', context, classification };
    }
    if (context.is_secure_model_agent) {
      return mode === 'check'
        ? { kind: 'no_tap_needed' }
        : {
            kind: 'flow_secure',
            context,
            classification,
            skipCaps: true,
            skipMarker: true,
            requiresApprovalMode: false,
          };
    }

    const requiresApprovalMode = needsInteractiveApproval(context, classification);
    const now = nowMs();
    const callerKey = callerBindingKey(context);
    const requestHash = hashGateRequest('read', input);
    if (mode === 'check') {
      if (!requiresApprovalMode) return { kind: 'no_tap_needed' };
      if (approvals.findApprovedUnconsumed(callerKey, requestHash, now)) {
        return { kind: 'no_tap_needed' };
      }
    }

    const callerId = callerIdLabel(context);
    const probeOutcome = await verbs.read(mintCallerScope(callerId, LEVEL_PRIVATE), input);
    if (probeOutcome.status !== 'done') {
      return mode === 'check'
        ? { kind: 'no_tap_needed' }
        : { kind: 'running', outcome: probeOutcome };
    }
    const { unitByItemId, units, titles } = await collectSecureUnits({
      probe: probeOutcome,
      input,
      callerId,
      store,
    });
    if (units.length === 0) {
      return mode === 'check'
        ? { kind: 'no_tap_needed' }
        : { kind: 'flow_private', context, classification, probe: probeOutcome };
    }

    const budget = caps.inspectReadUnits(context, units, now);
    if (budget.allowedUnits.size === 0) {
      return {
        kind: 'refuse_cap',
        context,
        probe: probeOutcome,
        reason: FOURTH_ITEM_REFUSAL,
      };
    }

    let approvedId: string | undefined;
    if (requiresApprovalMode) {
      const approved = approvals.findApprovedUnconsumed(callerKey, requestHash, now);
      if (!approved) {
        const label =
          titles.length > 0 ? titles.join(', ') : `${budget.allowedUnits.size} Secure item(s)`;
        const pending = approvals.getOrCreatePending({
          callerKey,
          callerLabel: caller.token.label,
          requestHash,
          kind: 'send_secure',
          summary: `Send Secure content (${label}) to private model`,
          metadata: { item_count: budget.allowedUnits.size },
          nowMs: now,
        });
        return {
          kind: 'needs_approval',
          context,
          probe: probeOutcome,
          prompt: approvals.toPromptRef(pending),
        };
      }
      approvedId = approved.approval_id;
    }

    return {
      kind: 'flow_secure',
      context,
      classification,
      skipCaps: false,
      skipMarker: false,
      requiresApprovalMode,
      probe: probeOutcome,
      unitByItemId,
      allowedUnits: budget.allowedUnits,
      blockedUnits: budget.blockedUnits,
      approvedId,
    };
  };

  const decideManage = async (
    caller: GateCaller,
    context: CallerContext,
    classification: TurnClassification,
    rawOp: ManageOperation,
    mode: 'execute' | 'check',
    callId?: string,
  ): Promise<GateDecision> => {
    if (classification !== 'owner_turn') return { kind: 'other_person' };
    let resolved: Awaited<ReturnType<typeof resolveManageTargets>>;
    let operation: ManageOperation;
    let executor: ManageExecutor;
    try {
      resolved = await resolveManageTargets(
        rawOp,
        verbs,
        mintCallerScope(callerIdLabel(context), LEVEL_PRIVATE),
      );
      if (resolved.status === 'ambiguous') {
        return { kind: 'ambiguous', result: resolved.result };
      }
      operation = resolved.operation;
      if (operation.action === 'setup' && operation.op === 'import_archive') {
        operation = {
          ...operation,
          archive_path: await resolveImportArchivePath(operation.archive_path, importRoot),
        };
      }
      executor = findExecutor(operation);
    } catch (err) {
      if (mode === 'check' && err instanceof EngineApiError) return { kind: 'refused' };
      throw err;
    }

    const now = nowMs();
    const callerKey = callerBindingKey(context);
    const requestHash = hashGateRequest('manage', operation);
    const freshTouch = isFreshDashboardTouch(caller);
    const approved = freshTouch
      ? null
      : approvals.findApprovedUnconsumed(callerKey, requestHash, now);

    if (mode === 'check' && (freshTouch || approved !== null)) {
      return { kind: 'no_tap_needed' };
    }
    const tap: TapProof =
      mode === 'check' ? 'check' : freshTouch || approved !== null ? 'given' : 'none';
    const execRes = await executor.execute(operation, context, tap, callId);
    if (execRes.status === 'needs_tap') {
      const metadata: Record<string, unknown> = { ...(execRes.metadata ?? {}) };
      if (
        operation.action === 'setup' &&
        operation.op === 'set_policy' &&
        operation.policy_prompt !== undefined &&
        metadata['policy_prompt'] === undefined
      ) {
        metadata['policy_prompt'] = operation.policy_prompt;
      }
      const missingLabels = resolved.resolvedLabels.filter((l) => !execRes.summary.includes(l));
      const summary =
        missingLabels.length > 0
          ? `${execRes.summary} (${missingLabels.join(', ')})`
          : execRes.summary;
      const pending = approvals.getOrCreatePending({
        callerKey,
        callerLabel: caller.token.label,
        requestHash,
        kind: execRes.kind,
        summary,
        metadata,
        nowMs: now,
      });
      return {
        kind: 'needs_approval',
        context,
        action: operation.action,
        summary,
        prompt: approvals.toPromptRef(pending),
      };
    }
    if (mode === 'execute' && approved !== null) approvals.consumeApproved(approved.approval_id);
    if (execRes.status === 'no_tap_needed') return { kind: 'no_tap_needed' };
    const outcome =
      execRes.outcome.status === 'done'
        ? {
            ...attachResolvedLabels(execRes.outcome, resolved.resolvedLabels),
            status: 'done' as const,
          }
        : execRes.outcome;
    return { kind: 'settled', outcome };
  };

  return {
    async decide(caller, request, mode) {
      const { context, classification } = classifyCaller(caller, standingGrants);
      if (classification === 'other_person') return { kind: 'other_person' };
      if (request.verb === 'read') {
        return decideRead(caller, context, classification, request.input, mode);
      }
      if (request.verb === 'answer') {
        if (classification === 'background') {
          return mode === 'check'
            ? { kind: 'no_tap_needed' }
            : { kind: 'flow_private', context, classification };
        }
        if (mode === 'check') {
          if (classification !== 'owner_turn' || context.is_secure_model_agent) {
            return { kind: 'no_tap_needed' };
          }
          const existing = approvals.findExistingPending(
            callerBindingKey(context),
            hashGateRequest('answer', request.input),
            nowMs(),
          );
          return existing
            ? { kind: 'needs_approval', context, prompt: approvals.toPromptRef(existing) }
            : { kind: 'no_tap_needed' };
        }
        return {
          kind: 'flow_secure',
          context,
          classification,
          skipCaps: context.is_secure_model_agent,
          skipMarker: context.is_secure_model_agent,
          requiresApprovalMode: needsInteractiveApproval(context, classification),
        };
      }
      return decideManage(caller, context, classification, request.operation, mode, request.callId);
    },

    maybeCreateJobGrant(caller, context, omittedSecureCount) {
      const job = context.scheduled_job;
      if (
        omittedSecureCount <= 0 ||
        !job ||
        (context.session_kind !== 'cron' && context.session_kind !== 'heartbeat')
      ) {
        return undefined;
      }
      const pending = approvals.getOrCreatePending({
        callerKey: callerBindingKey(context),
        callerLabel: caller.token.label,
        requestHash: hashGateRequest('owner_rule', {
          kind: 'scheduled_job_grant',
          job_id: job.job_id,
          instructions_hash: job.instructions_hash,
        }),
        kind: 'scheduled_job_grant',
        summary: `Allow scheduled job ${job.job_id} to read Secure items`,
        metadata: { job_id: job.job_id, instructions_hash: job.instructions_hash },
        nowMs: nowMs(),
      });
      return approvals.toPromptRef(pending);
    },
  };
}
