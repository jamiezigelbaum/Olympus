// Core Gate coordinator (Plan 6, P6, P8, P9, P10, R15, R18, R20, R21, R38, A11, A13, A15, A22, A24, A40, A41, A43, A46).

import { isAbsolute } from 'node:path';
import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  type ApprovalDecisionChannel,
  type ApprovalPromptRef,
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
import { createApprovalStore, sanitizeAnswerInput, type ApprovalStore } from './approvals.ts';
import { createTurnCapTracker } from './caps.ts';
import { createGateHandlers } from './decision.ts';
import { emptyAnswer, emptyList, emptySearch, finalizeAnswer } from './responses.ts';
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
  readonly importRoot?: string;
  readonly settings?: ManageExecutor;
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
  const { verbs, policy, limits, nowMs, store, dataDir, importRoot } = engine;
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
  const executors: ManageExecutor[] = [...(engine.executors ?? [])];
  if (engine.settings && !executors.includes(engine.settings)) executors.unshift(engine.settings);
  if (ruleEngine) executors.push(ruleEngine.executor);

  const findExecutor = (op: ManageOperation): ManageExecutor => {
    const matched = executors.find((exec) => exec.handles(op));
    if (!matched) {
      throw new EngineApiError('bad_request', `Unsupported management operation: ${op.action}`);
    }
    return matched;
  };

  const browseScope = (asker: Asker, right: Exclude<ScopeRight, 'none'>, reason: string) =>
    mintCallerScope(asker.callerId, right === 'secure' ? LEVEL_SECURE : LEVEL_PRIVATE, reason);

  const responseDeps = { policy, limits, dashboardBaseUrl, audit, caps, approvals, nowMs };
  const handlers = createGateHandlers({ ...responseDeps, verbs, importRoot, findExecutor });

  const gate: Gate = {
    async list(caller, rawInput) {
      audit.expireDeliveries(nowMs());
      const asker = whoAsks(caller, standingGrants);
      if (asker.permissions.browse === 'none') return emptyList(rawInput);
      const { scope: _, ...input } = rawInput as typeof rawInput & { scope?: unknown };
      return verbs.list(
        browseScope(asker, asker.permissions.browse, 'secure-model agent list'),
        input,
      );
    },

    async search(caller, rawInput) {
      audit.expireDeliveries(nowMs());
      const asker = whoAsks(caller, standingGrants);
      if (asker.permissions.browse === 'none') return emptySearch();
      const { scope: _, ...input } = rawInput as typeof rawInput & { scope?: unknown };
      const out = await verbs.search(
        browseScope(asker, asker.permissions.browse, 'secure-model agent search'),
        input,
      );
      return out.status === 'done' ? { status: 'done', ...normalizeSearchDelivery(out) } : out;
    },

    async read(caller, rawInput) {
      audit.expireDeliveries(nowMs());
      return handlers.read(whoAsks(caller, standingGrants), rawInput);
    },

    async answer(caller, rawInput) {
      audit.expireDeliveries(nowMs());
      const asker = whoAsks(caller, standingGrants);
      const input = sanitizeAnswerInput(rawInput);
      const { callerId, permissions } = asker;
      if (permissions.read === 'none') return emptyAnswer();
      if (permissions.read === 'private') {
        const res = await verbs.answer(mintCallerScope(callerId, LEVEL_PRIVATE), input);
        if (res.status !== 'done') return res;
        const jobPrompt = handlers.maybeCreateJobGrant(
          asker,
          res.coverage.omitted_secure_count ?? 0,
        );
        return jobPrompt ? { ...res, approval_required: jobPrompt } : res;
      }
      const runAnswer = async () => {
        const outcome = await verbs.answer(
          mintCallerScope(callerId, LEVEL_SECURE, 'owner answer synthesis'),
          input,
        );
        if (outcome.status !== 'done') return outcome;
        return outcome.secure
          ? finalizeAnswer(
              responseDeps,
              asker,
              input,
              outcome,
              handlers.needsInteractiveApproval(asker),
            )
          : outcome;
      };
      return permissions.readCapped
        ? caps.withLive('answer', asker, nowMs, runAnswer)
        : runAnswer();
    },

    async manage(caller, operation, callId) {
      audit.expireDeliveries(nowMs());
      return handlers.manage(whoAsks(caller, standingGrants), operation, callId);
    },

    checkApproval: (caller, request: ApprovalCheckRequest): Promise<ApprovalPromptRef | null> =>
      handlers.checkApproval(whoAsks(caller, standingGrants), request),

    listApprovals: async (caller): Promise<readonly ApprovalRecord[]> =>
      whoAsks(caller, standingGrants).permissions.manage ? approvals.list(nowMs()) : [],

    getApproval: async (caller, approvalId): Promise<ApprovalRecord | null> =>
      whoAsks(caller, standingGrants).permissions.manage
        ? approvals.get(approvalId, nowMs())
        : null,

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
      return audit.acknowledgeDelivery({
        deliveryId,
        surfaceTokenId: asker.tokenId,
        ack,
        nowMs: nowMs(),
      });
    },

    needsYou: async (caller): Promise<readonly NeedsYouItem[]> =>
      whoAsks(caller, standingGrants).permissions.manage ? approvals.listNeedsYou(nowMs()) : [],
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
      const d = audit.counts(now);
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
