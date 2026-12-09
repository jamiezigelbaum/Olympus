// Core Gate implementation (Plan 6, P6, P8, P9, P10, R15, R18, R20, R21, R38, A11, A13, A15, A22, A24).

import { isAbsolute } from 'node:path';
import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  type ApprovalDecisionChannel,
  type ApprovalPromptRef,
  type ReadResult,
  type Store,
} from '@olympus/memory-core';
import {
  EngineApiError,
  type Gate,
  type GateEngineDeps,
  type ManageExecutor,
  type OwnerRuleWriter,
} from '../contracts.ts';
import {
  createAuditLogger,
  DEFAULT_DASHBOARD_BASE_URL,
  formatFailedDeliveryNotice,
  FOURTH_ITEM_REFUSAL,
  normalizeSearchDelivery,
  type AuditLogger,
} from '../delivery/index.ts';
import type {
  ApprovalCheckRequest,
  ApprovalRecord,
  DeliveryAckRequest,
  DeliveryAckResponse,
  ManageOperation,
  NeedsYouItem,
} from '../engine/api-types.ts';
import {
  createApprovalStore,
  sanitizeAnswerInput,
  sanitizeReadInput,
  type ApprovalStore,
} from './approvals.ts';
import { createTurnCapTracker } from './caps.ts';
import { callerIdLabel, createGateDecisionEngine, invokeVerbsRead } from './decision.ts';
import {
  deliverRead,
  emptyAnswer,
  emptyList,
  emptyManage,
  emptySearch,
  finalizeAnswer,
  withNotice,
} from './responses.ts';
import { createOwnerRuleEngine } from './rules.ts';
import { mintCallerScope } from './scope.ts';
import {
  assertOwnerDoor,
  createStandingJobGrantStore,
  whoAsks,
  type Asker,
  type ScopeRight,
  type StandingJobGrantStore,
} from './turn.ts';

export interface GateExtraDeps {
  readonly store?: Store;
  readonly dataDir?: string;
  readonly importRoot?: string;
  readonly dashboardBaseUrl?: string;
  readonly executors?: readonly ManageExecutor[];
  readonly standingGrants?: StandingJobGrantStore;
}

export interface GateStatus {
  readonly approval_index_entries: number;
  readonly pending_deliveries: number;
  readonly failed_deliveries: number;
  readonly raw_turn_buckets: number;
  readonly answer_turn_buckets: number;
}

export interface GateBundle {
  readonly gate: Gate;
  readonly approvals: ApprovalStore;
  readonly standingGrants: StandingJobGrantStore;
  readonly audit: AuditLogger;
  readonly ownerRuleWriter?: OwnerRuleWriter;
  readonly listNeedsYou: () => readonly NeedsYouItem[];
  readonly status: () => GateStatus;
}

export function createGateBundle(engine: GateEngineDeps & GateExtraDeps): GateBundle {
  const { verbs, policy, settings, limits, nowMs, store, dataDir, importRoot } = engine;
  if (importRoot !== undefined && !isAbsolute(importRoot)) {
    throw new Error(`import_root must be an absolute path: ${importRoot}`);
  }
  if (dataDir !== undefined && !isAbsolute(dataDir)) {
    throw new Error(`dataDir must be an absolute path: ${dataDir}`);
  }
  const dashboardBaseUrl = engine.dashboardBaseUrl ?? DEFAULT_DASHBOARD_BASE_URL;
  const approvals = createApprovalStore({ limits, dashboardBaseUrl });
  const caps = createTurnCapTracker(limits);
  const standingGrants = engine.standingGrants ?? createStandingJobGrantStore(dataDir, nowMs);
  const audit = createAuditLogger({ dataDir, limits });
  const ruleEngine = store ? createOwnerRuleEngine({ store, approvals, limits, nowMs }) : null;
  const executors: ManageExecutor[] = [settings, ...(engine.executors ?? [])];
  if (ruleEngine) executors.push(ruleEngine.executor);

  const findExecutor = (op: ManageOperation): ManageExecutor => {
    const matched = executors.find((exec) => exec.handles(op));
    if (!matched)
      throw new EngineApiError('bad_request', `Unsupported management operation: ${op.action}`);
    return matched;
  };

  const decisions = createGateDecisionEngine({
    verbs,
    policy,
    limits,
    nowMs,
    importRoot,
    approvals,
    caps,
    findExecutor,
  });
  const responseDeps = { policy, limits, dashboardBaseUrl, audit, caps, approvals, nowMs };
  const browseScope = (asker: Asker, right: Exclude<ScopeRight, 'none'>, reason: string) =>
    mintCallerScope(
      callerIdLabel(asker.context),
      right === 'secure' ? LEVEL_SECURE : LEVEL_PRIVATE,
      reason,
    );
  const checkFailedDeliveries = async (asker: Asker): Promise<string | undefined> =>
    asker.kind === 'owner_turn'
      ? formatFailedDeliveryNotice(await audit.failStaleDeliveries(asker.context, nowMs()))
      : undefined;

  const gate: Gate = {
    async list(caller, rawInput) {
      const asker = whoAsks(caller, standingGrants);
      if (asker.permissions.browse === 'none') return emptyList(rawInput);
      const notice = await checkFailedDeliveries(asker);
      const { scope: _, ...input } = rawInput as typeof rawInput & { scope?: unknown };
      return withNotice(
        await verbs.list(
          browseScope(asker, asker.permissions.browse, 'secure-model agent list'),
          input,
        ),
        notice,
      );
    },

    async search(caller, rawInput) {
      const asker = whoAsks(caller, standingGrants);
      if (asker.permissions.browse === 'none') return emptySearch();
      const notice = await checkFailedDeliveries(asker);
      const { scope: _, ...input } = rawInput as typeof rawInput & { scope?: unknown };
      const out = await verbs.search(
        browseScope(asker, asker.permissions.browse, 'secure-model agent search'),
        input,
      );
      return withNotice(
        out.status === 'done'
          ? ({ status: 'done', ...normalizeSearchDelivery(out) } as const)
          : out,
        notice,
      );
    },

    async read(caller, rawInput) {
      const asker = whoAsks(caller, standingGrants);
      const input = sanitizeReadInput(rawInput);
      const notice = await checkFailedDeliveries(asker);
      const decision = await decisions.decide(asker, { verb: 'read', input }, 'execute');
      if (decision.kind === 'refuse_direct_send') {
        return {
          status: 'done',
          items: [],
          omitted_secure_count: 0,
          denied_reason: decision.reason,
        };
      }
      if (
        decision.kind !== 'flow_private' &&
        decision.kind !== 'flow_secure' &&
        decision.kind !== 'refuse_cap' &&
        decision.kind !== 'needs_approval'
      ) {
        return { status: 'done', items: [], omitted_secure_count: 0 };
      }

      const { context } = decision.asker;
      const scope =
        decision.kind === 'flow_secure'
          ? mintCallerScope(
              callerIdLabel(context),
              LEVEL_SECURE,
              context.is_secure_model_agent
                ? 'secure-model agent read'
                : 'owner-authorized secure read',
              decision.secureUnits,
            )
          : mintCallerScope(callerIdLabel(context), LEVEL_PRIVATE);
      const readOutcome = await invokeVerbsRead(verbs, scope, input);
      if (readOutcome.status !== 'done') return readOutcome;

      const jobPrompt =
        decision.kind === 'flow_private'
          ? decisions.maybeCreateJobGrant(decision.asker, readOutcome.omitted_secure_count)
          : undefined;
      const result: ReadResult = {
        ...readOutcome,
        ...(decision.kind === 'refuse_cap'
          ? { denied_reason: decision.reason }
          : decision.kind === 'flow_secure' && decision.capBlocked
            ? { denied_reason: readOutcome.denied_reason ?? FOURTH_ITEM_REFUSAL }
            : {}),
        ...(decision.kind === 'needs_approval'
          ? { approval_required: decision.prompt }
          : jobPrompt
            ? { approval_required: jobPrompt }
            : {}),
      };
      const secureIds =
        decision.kind === 'flow_secure'
          ? [
              ...result.items.filter((i) => i.secure && i.text !== null).map((i) => i.item_id),
              ...(result.messages ?? [])
                .filter((m) => m.secure && m.text !== null)
                .map((m) => m.item_id),
            ]
          : [];
      return withNotice(
        await deliverRead(
          responseDeps,
          decision.asker,
          input,
          result,
          secureIds,
          decision.kind !== 'flow_secure' || decision.skipMarker,
        ),
        notice,
      );
    },

    async answer(caller, rawInput) {
      const asker = whoAsks(caller, standingGrants);
      const input = sanitizeAnswerInput(rawInput);
      const notice = await checkFailedDeliveries(asker);
      const decision = await decisions.decide(asker, { verb: 'answer', input }, 'execute');
      if (decision.kind === 'flow_private') {
        const res = await verbs.answer(
          mintCallerScope(callerIdLabel(decision.asker.context), LEVEL_PRIVATE),
          input,
        );
        if (res.status !== 'done') return res;
        const jobPrompt = decisions.maybeCreateJobGrant(
          decision.asker,
          res.coverage.omitted_secure_count ?? 0,
        );
        return withNotice(jobPrompt ? { ...res, approval_required: jobPrompt } : res, notice);
      }
      if (decision.kind !== 'flow_secure') return emptyAnswer();
      const outcome = await verbs.answer(
        mintCallerScope(
          callerIdLabel(decision.asker.context),
          LEVEL_SECURE,
          'owner answer synthesis',
        ),
        input,
      );
      if (outcome.status !== 'done' || !outcome.secure) return withNotice(outcome, notice);
      return withNotice(
        await finalizeAnswer(responseDeps, decision.asker, input, outcome, decision),
        notice,
      );
    },

    async manage(caller, operation, callId) {
      const asker = whoAsks(caller, standingGrants);
      const notice = await checkFailedDeliveries(asker);
      const decision = await decisions.decide(
        asker,
        { verb: 'manage', operation, callId },
        'execute',
      );
      if (decision.kind === 'other_person') {
        return emptyManage(operation.action, 'Management requires an owner turn.');
      }
      if (decision.kind === 'ambiguous')
        return withNotice({ status: 'done', ...decision.result }, notice);
      if (decision.kind === 'needs_approval') {
        return withNotice(
          emptyManage(
            decision.action ?? operation.action,
            decision.summary ?? decision.prompt.summary,
            decision.prompt,
          ),
          notice,
        );
      }
      return withNotice(
        decision.kind === 'settled'
          ? decision.outcome
          : emptyManage(operation.action, 'No change applied.'),
        notice,
      );
    },

    async checkApproval(caller, request: ApprovalCheckRequest): Promise<ApprovalPromptRef | null> {
      const asker = whoAsks(caller, standingGrants, request.turn);
      const req =
        request.verb === 'read'
          ? { verb: 'read' as const, input: sanitizeReadInput(request.input) }
          : request.verb === 'answer'
            ? { verb: 'answer' as const, input: sanitizeAnswerInput(request.input) }
            : { verb: 'manage' as const, operation: request.operation };
      const decision = await decisions.decide(asker, req, 'check');
      return decision.kind === 'needs_approval' ? decision.prompt : null;
    },

    async listApprovals(caller): Promise<readonly ApprovalRecord[]> {
      return whoAsks(caller, standingGrants).permissions.manage ? approvals.list(nowMs()) : [];
    },

    async getApproval(caller, approvalId): Promise<ApprovalRecord | null> {
      return whoAsks(caller, standingGrants).permissions.manage
        ? approvals.get(approvalId, nowMs())
        : null;
    },

    async decideApproval(caller, approvalId, decision, channel: ApprovalDecisionChannel) {
      const asker = whoAsks(caller, standingGrants);
      assertOwnerDoor(asker, 'decide_approval', channel);
      const updated = approvals.decide(approvalId, decision, channel, nowMs());
      if (updated.kind === 'scheduled_job_grant' && decision === 'approve') {
        const { job_id, instructions_hash } = updated.metadata;
        if (typeof job_id === 'string' && typeof instructions_hash === 'string') {
          standingGrants.grant(job_id, instructions_hash);
        }
      }
      return updated;
    },

    async acknowledgeDelivery(
      caller,
      deliveryId,
      ack: DeliveryAckRequest,
    ): Promise<DeliveryAckResponse> {
      const asker = whoAsks(caller, standingGrants);
      assertOwnerDoor(asker, 'direct_send');
      const ok = await audit.acknowledgeDelivery({
        deliveryId,
        surfaceTokenId: asker.tokenId,
        ack,
        nowMs: nowMs(),
      });
      if (!ok) throw new EngineApiError('not_found', 'Pending delivery not found for this token.');
      return { acknowledged: true };
    },
  };

  return {
    gate,
    approvals,
    standingGrants,
    audit,
    ownerRuleWriter: ruleEngine?.writer,
    listNeedsYou: () => approvals.listNeedsYou(nowMs()),
    status(): GateStatus {
      const now = nowMs();
      const d = audit.counts();
      const c = caps.bucketCounts(now);
      return {
        approval_index_entries: approvals.count(now),
        pending_deliveries: d.pending,
        failed_deliveries: d.failed,
        raw_turn_buckets: c.raw,
        answer_turn_buckets: c.answer,
      };
    },
  };
}
