// Single gate decision function shared by read, answer, manage, and checkApproval (A13, A24, Walls 1-2).

import {
  LEVEL_PRIVATE,
  type AnswerInput,
  type ApprovalPromptRef,
  type CallerContext,
  type Limits,
  type ReadInput,
  type SecureUnitRef,
  type VerbOutcome,
  type Verbs,
} from '@olympus/memory-core';
import {
  EngineApiError,
  type ManageExecutor,
  type PolicyReader,
  type TapProof,
} from '../contracts.ts';
import { FOURTH_ITEM_REFUSAL } from '../delivery/index.ts';
import type { ApprovalKind, ManageOperation, ManageResult } from '../engine/api-types.ts';
import {
  approvedUnitsOf,
  callerBindingKey,
  hashGateRequest,
  type ApprovalStore,
} from './approvals.ts';
import type { TurnCapTracker } from './caps.ts';
import { attachResolvedLabels, resolveManageTargets } from './manage-names.ts';
import { resolveImportArchivePath, resolveRequiredTapFromTable } from './ops.ts';
import { invokeVerbsRead } from './read-helpers.ts';
import { mintCallerScope } from './scope.ts';
import type { Asker } from './turn.ts';

export type DecisionRequest =
  | { readonly verb: 'read'; readonly input: ReadInput }
  | { readonly verb: 'answer'; readonly input: AnswerInput }
  | { readonly verb: 'manage'; readonly operation: ManageOperation; readonly callId?: string };

export type GateDecision =
  | { readonly kind: 'other_person' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'refuse_direct_send'; readonly reason: string }
  | { readonly kind: 'no_tap_needed' }
  | { readonly kind: 'flow_private'; readonly asker: Asker }
  | {
      readonly kind: 'refuse_cap';
      readonly asker: Asker;
      readonly reason: string;
    }
  | {
      readonly kind: 'needs_approval';
      readonly asker: Asker;
      readonly prompt: ApprovalPromptRef;
      readonly action?: ManageOperation['action'];
      readonly summary?: string;
    }
  | {
      readonly kind: 'flow_secure';
      readonly asker: Asker;
      readonly skipCaps: boolean;
      readonly skipMarker: boolean;
      readonly requiresApprovalMode: boolean;
      readonly secureUnits?: ReadonlySet<string>;
      readonly capBlocked?: boolean;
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
  readonly importRoot?: string;
  readonly approvals: ApprovalStore;
  readonly caps: TurnCapTracker;
  readonly findExecutor: (op: ManageOperation) => ManageExecutor;
}

export interface GateDecisionEngine {
  decide(asker: Asker, request: DecisionRequest, mode: 'execute' | 'check'): Promise<GateDecision>;
  maybeCreateJobGrant(asker: Asker, omittedSecureCount: number): ApprovalPromptRef | undefined;
}

function summarizeUnits(
  probeUnits: readonly SecureUnitRef[],
  allowedUnits: ReadonlySet<string>,
): string {
  const titles = probeUnits
    .filter((entry) => allowedUnits.has(entry.unit))
    .map((entry) => entry.title)
    .filter((title): title is string => title !== null && title.length > 0);
  return titles.length > 0 ? titles.join(', ') : `${allowedUnits.size} Secure item(s)`;
}

export function createGateDecisionEngine(deps: GateDecisionDeps): GateDecisionEngine {
  const { verbs, policy, nowMs, importRoot, approvals, caps, findExecutor } = deps;

  const needsInteractiveApproval = (asker: Asker): boolean =>
    asker.permissions.readFollowsSetting &&
    (policy.get().secure_send_mode === 'ask_me_first' || asker.context.surface === 'cli');

  const decideRead = async (
    asker: Asker,
    input: ReadInput,
    mode: 'execute' | 'check',
  ): Promise<GateDecision> => {
    const { context } = asker;
    if (asker.permissions.read === 'none') return { kind: 'other_person' };
    if (
      input.send_to_owner === true &&
      context.supports_direct_send &&
      !asker.permissions.directSend
    ) {
      return mode === 'check'
        ? { kind: 'refused' }
        : { kind: 'refuse_direct_send', reason: 'Direct send requires an owner turn.' };
    }
    if (asker.permissions.read === 'private') {
      return mode === 'check' ? { kind: 'no_tap_needed' } : { kind: 'flow_private', asker };
    }
    if (!asker.permissions.readCapped) {
      return mode === 'check'
        ? { kind: 'no_tap_needed' }
        : {
            kind: 'flow_secure',
            asker,
            skipCaps: true,
            skipMarker: true,
            requiresApprovalMode: false,
          };
    }

    const requiresApprovalMode = needsInteractiveApproval(asker);
    const now = nowMs();

    // Step 1: metadata-only probe at Private scope (Amendment 24, Wall 2).
    const probeOutcome = await invokeVerbsRead(
      verbs,
      mintCallerScope(callerIdLabel(context), LEVEL_PRIVATE),
      input,
      { probe: true },
    );
    if (probeOutcome.status !== 'done') {
      return mode === 'check' ? { kind: 'no_tap_needed' } : { kind: 'flow_private', asker };
    }
    const probeUnits = probeOutcome.secure_units ?? [];
    if (probeUnits.length === 0) {
      return mode === 'check' ? { kind: 'no_tap_needed' } : { kind: 'flow_private', asker };
    }
    const units = probeUnits.map((entry) => entry.unit);

    // Step 2: compute the grant from probe order, turn cap, and (in Ask-me / CLI) named approval card.
    if (!requiresApprovalMode) {
      if (mode === 'check') return { kind: 'no_tap_needed' };
      const reserved = caps.reserveReadUnits(context, units, now);
      if (reserved.allowedUnits.size === 0) {
        return { kind: 'refuse_cap', asker, reason: FOURTH_ITEM_REFUSAL };
      }
      return {
        kind: 'flow_secure',
        asker,
        skipCaps: false,
        skipMarker: false,
        requiresApprovalMode: false,
        secureUnits: reserved.allowedUnits,
        capBlocked: reserved.blockedUnits.size > 0,
      };
    }

    const callerKey = callerBindingKey(context);
    const requestHash = hashGateRequest('read', input);
    const preview = caps.inspectReadUnits(context, units, now);
    const buildPending = (): GateDecision => {
      const label = summarizeUnits(probeUnits, preview.allowedUnits);
      const pending = approvals.getOrCreatePending({
        callerKey,
        callerLabel: asker.callerLabel,
        requestHash,
        kind: 'send_secure',
        summary: `Send Secure content (${label}) to private model`,
        metadata: { item_count: preview.allowedUnits.size },
        units: Array.from(preview.allowedUnits),
        nowMs: now,
      });
      return { kind: 'needs_approval', asker, prompt: approvals.toPromptRef(pending) };
    };

    if (mode === 'check') {
      if (approvals.findApprovedUnconsumed(callerKey, requestHash, now)) {
        return { kind: 'no_tap_needed' };
      }
      return preview.allowedUnits.size === 0 ? { kind: 'refused' } : buildPending();
    }

    if (preview.allowedUnits.size === 0) {
      return { kind: 'refuse_cap', asker, reason: FOURTH_ITEM_REFUSAL };
    }
    const claimed = approvals.claimApproved(callerKey, requestHash, now);
    if (!claimed) return buildPending();

    // Release only the Secure units named on the approved card that fit under the turn cap.
    const namedSet = new Set(approvedUnitsOf(claimed) ?? []);
    const candidateUnits = units.filter((unit) => namedSet.has(unit));
    if (candidateUnits.length === 0) {
      return { kind: 'flow_private', asker };
    }
    const reserved = caps.reserveReadUnits(context, candidateUnits, now);
    if (reserved.allowedUnits.size === 0) {
      return { kind: 'refuse_cap', asker, reason: FOURTH_ITEM_REFUSAL };
    }
    return {
      kind: 'flow_secure',
      asker,
      skipCaps: false,
      skipMarker: false,
      requiresApprovalMode: true,
      secureUnits: reserved.allowedUnits,
      capBlocked: reserved.blockedUnits.size > 0 || preview.blockedUnits.size > 0,
    };
  };

  const decideManage = async (
    asker: Asker,
    rawOp: ManageOperation,
    mode: 'execute' | 'check',
    callId?: string,
  ): Promise<GateDecision> => {
    if (!asker.permissions.manage) return { kind: 'other_person' };
    const { context } = asker;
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
    const freshTouch = asker.freshTouch;
    const tableTap = resolveRequiredTapFromTable(operation, deps.limits);

    const holdTap = (req: {
      readonly kind: ApprovalKind;
      readonly summary: string;
      readonly metadata?: Readonly<Record<string, unknown>>;
    }): GateDecision => {
      const metadata: Record<string, unknown> = { ...(req.metadata ?? {}) };
      if (
        operation.action === 'setup' &&
        operation.op === 'set_policy' &&
        operation.policy_prompt !== undefined &&
        metadata['policy_prompt'] === undefined
      ) {
        metadata['policy_prompt'] = operation.policy_prompt;
      }
      const missingLabels = resolved.resolvedLabels.filter((l) => !req.summary.includes(l));
      const summary =
        missingLabels.length > 0 ? `${req.summary} (${missingLabels.join(', ')})` : req.summary;
      const pending = approvals.getOrCreatePending({
        callerKey,
        callerLabel: asker.callerLabel,
        requestHash,
        kind: req.kind,
        summary,
        metadata,
        nowMs: now,
      });
      return {
        kind: 'needs_approval',
        asker,
        action: operation.action,
        summary,
        prompt: approvals.toPromptRef(pending),
      };
    };

    if (mode === 'check') {
      if (freshTouch || approvals.findApprovedUnconsumed(callerKey, requestHash, now) !== null) {
        return { kind: 'no_tap_needed' };
      }
      if (tableTap) return holdTap(tableTap);
      const checkRes = await executor.execute(operation, context, 'check', callId);
      return checkRes.status === 'needs_tap' ? holdTap(checkRes) : { kind: 'no_tap_needed' };
    }

    const claimed = freshTouch ? null : approvals.claimApproved(callerKey, requestHash, now);
    const tapGiven = freshTouch || claimed !== null;
    if (tableTap && !tapGiven) return holdTap(tableTap);
    const tap: TapProof = tapGiven ? 'given' : 'none';
    const execRes = await executor.execute(operation, context, tap, callId);
    if (execRes.status === 'needs_tap') return holdTap(execRes);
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
    async decide(asker, request, mode) {
      if (asker.kind === 'nobody') return { kind: 'other_person' };
      if (request.verb === 'read') return decideRead(asker, request.input, mode);
      if (request.verb === 'answer') {
        if (asker.permissions.read === 'none') return { kind: 'other_person' };
        if (asker.permissions.read === 'private') {
          return mode === 'check' ? { kind: 'no_tap_needed' } : { kind: 'flow_private', asker };
        }
        if (mode === 'check') {
          if (!asker.permissions.readFollowsSetting) return { kind: 'no_tap_needed' };
          const existing = approvals.findExistingPending(
            callerBindingKey(asker.context),
            hashGateRequest('answer', request.input),
            nowMs(),
          );
          return existing
            ? { kind: 'needs_approval', asker, prompt: approvals.toPromptRef(existing) }
            : { kind: 'no_tap_needed' };
        }
        return {
          kind: 'flow_secure',
          asker,
          skipCaps: !asker.permissions.readCapped,
          skipMarker: !asker.permissions.readCapped,
          requiresApprovalMode: needsInteractiveApproval(asker),
        };
      }
      return decideManage(asker, request.operation, mode, request.callId);
    },

    maybeCreateJobGrant(asker, omittedSecureCount) {
      const { context } = asker;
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
        callerLabel: asker.callerLabel,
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
