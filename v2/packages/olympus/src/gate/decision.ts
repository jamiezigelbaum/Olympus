// Unified read, manage, and checkApproval execution (A13, A24, A40, Walls 1-2).

import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  type ApprovalPromptRef,
  type ReadInput,
  type ReadResult,
  type ReadScope,
  type SecureUnitRef,
  type VerbCallOptions,
  type VerbOutcome,
  type Verbs,
} from '@olympus/memory-core';
import { EngineApiError, type ManageExecutor } from '../contracts.ts';
import { FOURTH_ITEM_REFUSAL } from '../delivery/index.ts';
import type {
  ApprovalCheckRequest,
  ApprovalKind,
  EngineReadResult,
  ManageOperation,
  ManageResult,
} from '../engine/api-types.ts';
import {
  approvedUnitsOf,
  callerBindingKey,
  hashGateRequest,
  sanitizeAnswerInput,
  sanitizeReadInput,
} from './approvals.ts';
import { attachResolvedLabels, resolveManageTargets } from './manage-names.ts';
import { resolveImportArchivePath, resolveRequiredTapFromTable } from './ops.ts';
import { deliverRead, emptyManage, type ResponseDeps } from './responses.ts';
import { mintCallerScope, mintMetadataScope } from './scope.ts';
import type { Asker } from './turn.ts';

/** Sole call site for `verbs.read` inside `gate/` (L12 step-back structural invariant). */
const invokeVerbsRead = (
  verbs: Verbs,
  scope: ReadScope,
  input: ReadInput,
  opts?: VerbCallOptions,
) => verbs.read(scope, input, opts);

export interface GateHandlerDeps extends ResponseDeps {
  readonly verbs: Verbs;
  readonly importRoot?: string;
  readonly findExecutor: (op: ManageOperation) => ManageExecutor;
}

interface ScopedReadPlan {
  readonly scope: ReadScope;
  readonly secure?: boolean;
  readonly skipMarker?: boolean;
  readonly deniedReason?: string;
  readonly prompt?: ApprovalPromptRef;
  readonly jobGrant?: boolean;
}

function summarizeUnits(probe: readonly SecureUnitRef[], allowed: ReadonlySet<string>): string {
  const titles = probe.flatMap((e) => (allowed.has(e.unit) && e.title ? [e.title] : []));
  return titles.length > 0 ? titles.join(', ') : `${allowed.size} Secure item(s)`;
}

export function createGateHandlers(deps: GateHandlerDeps) {
  const { verbs, policy, limits, nowMs, importRoot, approvals, caps, findExecutor } = deps;

  const needsInteractiveApproval = (asker: Asker): boolean =>
    asker.permissions.readFollowsSetting &&
    (policy.get().secure_send_mode === 'ask_me_first' || asker.context.surface === 'cli');

  const maybeCreateJobGrant = (
    asker: Asker,
    omittedSecure: number,
  ): ApprovalPromptRef | undefined => {
    const job = asker.context.scheduled_job;
    if (
      omittedSecure <= 0 ||
      !job ||
      (asker.context.session_kind !== 'cron' && asker.context.session_kind !== 'heartbeat')
    ) {
      return undefined;
    }
    const { job_id, instructions_hash } = job;
    return approvals.toPromptRef(
      approvals.getOrCreatePending({
        callerKey: callerBindingKey(asker.context),
        callerLabel: asker.callerLabel,
        requestHash: hashGateRequest('owner_rule', {
          kind: 'scheduled_job_grant',
          job_id,
          instructions_hash,
        }),
        kind: 'scheduled_job_grant',
        summary: `Allow scheduled job ${job_id} to read Secure items`,
        metadata: { job_id, instructions_hash },
        nowMs: nowMs(),
      }),
    );
  };

  async function executeScopedRead(
    asker: Asker,
    input: ReadInput,
    plan: ScopedReadPlan,
  ): Promise<VerbOutcome<EngineReadResult>> {
    const readOutcome = await invokeVerbsRead(verbs, plan.scope, input);
    if (readOutcome.status !== 'done') return readOutcome;
    const { status: _done, ...readBody } = readOutcome;
    const prompt =
      plan.prompt ??
      (plan.jobGrant ? maybeCreateJobGrant(asker, readBody.omitted_secure_count) : undefined);
    const result: ReadResult = {
      ...readBody,
      ...(plan.deniedReason ? { denied_reason: readBody.denied_reason ?? plan.deniedReason } : {}),
      ...(prompt ? { approval_required: prompt } : {}),
    };
    const entries = [...result.items, ...(result.messages ?? [])];
    const secureIds = plan.secure
      ? entries.filter((e) => e.secure && e.text !== null).map((e) => e.item_id)
      : [];
    return deliverRead(
      deps,
      asker,
      input,
      result,
      secureIds,
      !plan.secure || Boolean(plan.skipMarker),
    );
  }

  async function planInteractiveRead(asker: Asker, input: ReadInput, mode: 'execute' | 'check') {
    const { callerId, context } = asker;
    const privScope = () => mintCallerScope(callerId, LEVEL_PRIVATE);
    const probeOutcome = await invokeVerbsRead(verbs, mintMetadataScope(callerId), input, {
      probe: true,
    });
    const probeUnits = probeOutcome.status === 'done' ? (probeOutcome.secure_units ?? []) : [];
    if (probeUnits.length === 0) {
      return mode === 'check' ? null : ({ scope: privScope(), jobGrant: true } as ScopedReadPlan);
    }
    const now = nowMs();
    const units = probeUnits.map((entry) => entry.unit);
    const planReserved = (targetUnits: readonly string[], extraBlocked = false): ScopedReadPlan => {
      const reserved = caps.reserveReadUnits(asker, targetUnits, now);
      if (reserved.allowedUnits.size === 0)
        return { scope: privScope(), deniedReason: FOURTH_ITEM_REFUSAL };
      return {
        scope: mintCallerScope(
          callerId,
          LEVEL_SECURE,
          'owner-authorized secure read',
          reserved.allowedUnits,
        ),
        secure: true,
        deniedReason:
          reserved.blockedUnits.size > 0 || extraBlocked ? FOURTH_ITEM_REFUSAL : undefined,
      };
    };

    if (!needsInteractiveApproval(asker)) return mode === 'check' ? null : planReserved(units);

    const callerKey = callerBindingKey(context);
    const requestHash = hashGateRequest('read', input);
    const preview = caps.inspectReadUnits(asker, units, now);
    const makePrompt = (): ApprovalPromptRef =>
      approvals.toPromptRef(
        approvals.getOrCreatePending({
          callerKey,
          callerLabel: asker.callerLabel,
          requestHash,
          kind: 'send_secure',
          summary: `Send Secure content (${summarizeUnits(probeUnits, preview.allowedUnits)}) to private model`,
          metadata: { item_count: preview.allowedUnits.size },
          units: Array.from(preview.allowedUnits),
          nowMs: now,
        }),
      );

    if (mode === 'check') {
      if (approvals.findApprovedUnconsumed(callerKey, requestHash, now)) return null;
      return preview.allowedUnits.size === 0 ? null : makePrompt();
    }
    if (preview.allowedUnits.size === 0) {
      return { scope: privScope(), deniedReason: FOURTH_ITEM_REFUSAL };
    }
    const claimed = approvals.claimApproved(callerKey, requestHash, now);
    if (!claimed) return { scope: privScope(), prompt: makePrompt() };
    const namedSet = new Set(approvedUnitsOf(claimed) ?? []);
    const candidateUnits = units.filter((unit) => namedSet.has(unit));
    return candidateUnits.length === 0
      ? { scope: privScope(), jobGrant: true }
      : planReserved(candidateUnits, preview.blockedUnits.size > 0);
  }

  async function runManage(
    asker: Asker,
    rawOp: ManageOperation,
    mode: 'execute' | 'check',
    callId?: string,
  ): Promise<ApprovalPromptRef | null | VerbOutcome<ManageResult>> {
    if (!asker.permissions.manage) {
      return mode === 'check'
        ? null
        : emptyManage(rawOp.action, 'Management requires an owner turn.');
    }
    const { context } = asker;
    let resolved: Awaited<ReturnType<typeof resolveManageTargets>>;
    let operation: ManageOperation;
    let executor: ManageExecutor;
    try {
      resolved = await resolveManageTargets(rawOp, verbs, mintMetadataScope(asker.callerId));
      if (resolved.status === 'ambiguous') {
        return mode === 'check' ? null : { status: 'done', ...resolved.result };
      }
      operation = resolved.operation;
      const rawOperation = operation as Record<string, unknown>;
      if (rawOperation.action === 'setup' && rawOperation.op === 'import_archive') {
        const archivePath =
          typeof rawOperation.archive_path === 'string' ? rawOperation.archive_path : undefined;
        operation = {
          ...rawOperation,
          archive_path: await resolveImportArchivePath(archivePath, importRoot),
        } as unknown as ManageOperation;
      }
      executor = findExecutor(operation);
    } catch (err) {
      if (mode === 'check' && err instanceof EngineApiError) return null;
      throw err;
    }

    const now = nowMs();
    const callerKey = callerBindingKey(context);
    const requestHash = hashGateRequest('manage', operation);
    const tableTap = resolveRequiredTapFromTable(operation, limits);

    const holdTap = (req: {
      readonly kind: ApprovalKind;
      readonly summary: string;
      readonly metadata?: Readonly<Record<string, unknown>>;
    }) => {
      const metadata: Record<string, unknown> = { ...(req.metadata ?? {}) };
      if (
        operation.action === 'setup' &&
        operation.op === 'set_policy' &&
        operation.policy_prompt !== undefined &&
        metadata['policy_prompt'] === undefined
      ) {
        metadata['policy_prompt'] = operation.policy_prompt;
      }
      const missing = resolved.resolvedLabels.filter((l) => !req.summary.includes(l));
      const summary = missing.length > 0 ? `${req.summary} (${missing.join(', ')})` : req.summary;
      const pending = approvals.getOrCreatePending({
        callerKey,
        callerLabel: asker.callerLabel,
        requestHash,
        kind: req.kind,
        summary,
        metadata,
        nowMs: now,
      });
      return { summary, prompt: approvals.toPromptRef(pending) };
    };

    if (mode === 'check') {
      if (asker.freshTouch || approvals.findApprovedUnconsumed(callerKey, requestHash, now)) {
        return null;
      }
      if (tableTap) return holdTap(tableTap).prompt;
      const checkRes = await executor.execute(operation, context, 'check', callId);
      return checkRes.status === 'needs_tap' ? holdTap(checkRes).prompt : null;
    }

    const heldOutcome = (req: Parameters<typeof holdTap>[0]) => {
      const { summary, prompt } = holdTap(req);
      return emptyManage(operation.action, summary, prompt);
    };
    const tapGiven =
      asker.freshTouch || approvals.claimApproved(callerKey, requestHash, now) !== null;
    if (tableTap && !tapGiven) return heldOutcome(tableTap);
    const execRes = await executor.execute(operation, context, tapGiven ? 'given' : 'none', callId);
    if (execRes.status === 'needs_tap') return heldOutcome(execRes);
    if (execRes.status === 'no_tap_needed') {
      return emptyManage(operation.action, 'No change applied.');
    }
    return execRes.outcome.status !== 'done'
      ? execRes.outcome
      : { ...attachResolvedLabels(execRes.outcome, resolved.resolvedLabels), status: 'done' };
  }

  return {
    needsInteractiveApproval,
    maybeCreateJobGrant,
    async read(asker: Asker, rawInput: ReadInput): Promise<VerbOutcome<EngineReadResult>> {
      const input = sanitizeReadInput(rawInput);
      const { callerId, context, permissions } = asker;
      if (permissions.read === 'none') {
        return { status: 'done', items: [], omitted_secure_count: 0 };
      }
      if (input.send_to_owner === true && context.supports_direct_send && !permissions.directSend) {
        return {
          status: 'done',
          items: [],
          omitted_secure_count: 0,
          denied_reason: 'Direct send requires an owner turn.',
        };
      }
      if (permissions.read === 'private') {
        return executeScopedRead(asker, input, {
          scope: mintCallerScope(callerId, LEVEL_PRIVATE),
          jobGrant: true,
        });
      }
      if (!permissions.readCapped) {
        return executeScopedRead(asker, input, {
          scope: mintCallerScope(callerId, LEVEL_SECURE, 'secure-model agent read'),
          secure: true,
          skipMarker: true,
        });
      }
      return caps.withLive('raw', asker, nowMs, async () =>
        executeScopedRead(
          asker,
          input,
          (await planInteractiveRead(asker, input, 'execute')) as ScopedReadPlan,
        ),
      );
    },
    manage: (asker: Asker, operation: ManageOperation, callId?: string) =>
      runManage(asker, operation, 'execute', callId) as Promise<VerbOutcome<ManageResult>>,
    async checkApproval(
      asker: Asker,
      request: ApprovalCheckRequest,
    ): Promise<ApprovalPromptRef | null> {
      if (asker.kind === 'nobody') return null;
      if (request.verb === 'read') {
        const input = sanitizeReadInput(request.input);
        const blockedDirect =
          input.send_to_owner === true &&
          asker.context.supports_direct_send &&
          !asker.permissions.directSend;
        if (asker.permissions.read !== 'secure' || !asker.permissions.readCapped || blockedDirect) {
          return null;
        }
        return (await planInteractiveRead(asker, input, 'check')) as ApprovalPromptRef | null;
      }
      if (request.verb === 'answer') {
        if (asker.permissions.read !== 'secure' || !asker.permissions.readFollowsSetting) {
          return null;
        }
        const existing = approvals.findExistingPending(
          callerBindingKey(asker.context),
          hashGateRequest('answer', sanitizeAnswerInput(request.input)),
          nowMs(),
        );
        return existing ? approvals.toPromptRef(existing) : null;
      }
      return (await runManage(asker, request.operation, 'check')) as ApprovalPromptRef | null;
    },
  };
}
