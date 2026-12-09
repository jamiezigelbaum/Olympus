// Core Gate implementation (Plan 6, P6, P8, P9, P10, R15, R18, R20, R21, R38, Amendments 11, 13, 15, 22, Wall 1).

import { isAbsolute } from 'node:path';
import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  type ApprovalDecisionChannel,
  type ApprovalPromptRef,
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
  applyReadDelivery,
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
import {
  createApprovalStore,
  sanitizeAnswerInput,
  sanitizeReadInput,
  type ApprovalStore,
} from './approvals.ts';
import { createTurnCapTracker } from './caps.ts';
import { callerIdLabel, createGateDecisionEngine } from './decision.ts';
import {
  emptyAnswerResult,
  emptyListResult,
  emptyManageResult,
  emptySearchResult,
} from './empty.ts';
import {
  executePartialRead,
  finalizeReadDelivery,
  finalizeSecureAnswer,
  restrictReadToAllowedUnits,
} from './read-helpers.ts';
import { createOwnerRuleEngine } from './rules.ts';
import { mintCallerScope } from './scope.ts';
import {
  assertCanDecideApproval,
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

export interface GateBundle {
  readonly gate: Gate;
  readonly approvals: ApprovalStore;
  readonly standingGrants: StandingJobGrantStore;
  readonly audit: AuditLogger;
  readonly ownerRuleWriter?: OwnerRuleWriter;
  readonly listNeedsYou: () => readonly NeedsYouItem[];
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
  const ruleEngine = store ? createOwnerRuleEngine({ store, approvals, nowMs }) : null;

  const executors: ManageExecutor[] = [settings, ...(engine.executors ?? [])];
  if (ruleEngine) executors.push(ruleEngine.executor);

  const findExecutor = (op: ManageOperation): ManageExecutor => {
    const matched = executors.find((exec) => exec.handles(op));
    if (!matched) {
      throw new EngineApiError('bad_request', `Unsupported management operation: ${op.action}`);
    }
    return matched;
  };

  const decisions = createGateDecisionEngine({
    verbs,
    policy,
    limits,
    nowMs,
    store,
    importRoot,
    approvals,
    caps,
    findExecutor,
  });

  const browseScope = (asker: Asker, right: Exclude<ScopeRight, 'none'>, reason: string) =>
    mintCallerScope(
      callerIdLabel(asker.context),
      right === 'secure' ? LEVEL_SECURE : LEVEL_PRIVATE,
      reason,
    );

  const readDeps = { policy, limits, dashboardBaseUrl, audit, nowMs };

  const gate: Gate = {
    async list(caller, rawInput) {
      const asker = whoAsks(caller, standingGrants);
      if (asker.permissions.browse === 'none') return emptyListResult(rawInput);
      const { scope: _forged, ...input } = rawInput as typeof rawInput & { scope?: unknown };
      return verbs.list(
        browseScope(asker, asker.permissions.browse, 'secure-model agent list'),
        input,
      );
    },

    async search(caller, rawInput) {
      const asker = whoAsks(caller, standingGrants);
      if (asker.permissions.browse === 'none') return emptySearchResult();
      const { scope: _forged, ...input } = rawInput as typeof rawInput & { scope?: unknown };
      const out = await verbs.search(
        browseScope(asker, asker.permissions.browse, 'secure-model agent search'),
        input,
      );
      return out.status === 'done' ? { status: 'done', ...normalizeSearchDelivery(out) } : out;
    },

    async read(caller, rawInput) {
      const asker = whoAsks(caller, standingGrants);
      const input = sanitizeReadInput(rawInput);
      const decision = await decisions.decide(asker, { verb: 'read', input }, 'execute');
      if (decision.kind === 'other_person') {
        return { status: 'done', items: [], omitted_secure_count: 0 };
      }
      if (decision.kind === 'refuse_direct_send') {
        return {
          status: 'done',
          items: [],
          omitted_secure_count: 0,
          denied_reason: decision.reason,
        };
      }
      if (decision.kind === 'flow_private') {
        const res = await verbs.read(
          mintCallerScope(callerIdLabel(decision.asker.context), LEVEL_PRIVATE),
          input,
        );
        if (res.status !== 'done') return res;
        const jobPrompt = decisions.maybeCreateJobGrant(decision.asker, res.omitted_secure_count);
        return finalizeReadDelivery({
          ...readDeps,
          context: decision.asker.context,
          input,
          result: jobPrompt ? { ...res, approval_required: jobPrompt } : res,
          isOwnerTurn: decision.asker.permissions.directSend,
          secureIds: [],
          skipMarker: true,
        });
      }
      if (decision.kind === 'refuse_cap' || decision.kind === 'needs_approval') {
        const probeOutcome = await verbs.read(
          mintCallerScope(callerIdLabel(decision.asker.context), LEVEL_PRIVATE),
          input,
        );
        if (probeOutcome.status !== 'done') return probeOutcome;
        const delivered = applyReadDelivery({
          result: {
            items: input.send_to_owner ? [] : probeOutcome.items,
            messages: input.send_to_owner ? undefined : probeOutcome.messages,
            omitted_secure_count: probeOutcome.omitted_secure_count,
            denied_reason: decision.kind === 'refuse_cap' ? decision.reason : undefined,
            approval_required: decision.kind === 'needs_approval' ? decision.prompt : undefined,
          },
          sendToOwner: false,
          supportsDirectSend: false,
          ownerDirectSendTarget: null,
          limits,
          dashboardBaseUrl,
          isOwnerTurn: false,
        });
        return { status: 'done', ...delivered.result };
      }
      if (decision.kind !== 'flow_secure') {
        return { status: 'done', items: [], omitted_secure_count: 0 };
      }

      const { context } = decision.asker;
      const callerId = callerIdLabel(context);
      const secureScope = mintCallerScope(
        callerId,
        LEVEL_SECURE,
        context.is_secure_model_agent ? 'secure-model agent read' : 'owner-authorized secure read',
      );
      let readOutcome: Awaited<ReturnType<typeof verbs.read>>;
      if (
        !decision.skipCaps &&
        decision.blockedUnits &&
        decision.blockedUnits.size > 0 &&
        decision.unitByItemId &&
        decision.allowedUnits
      ) {
        const privateProbe = await verbs.read(mintCallerScope(callerId, LEVEL_PRIVATE), input);
        if (privateProbe.status !== 'done') return privateProbe;
        readOutcome = await executePartialRead({
          verbs,
          secureScope,
          input,
          probe: privateProbe,
          unitByItemId: decision.unitByItemId,
          allowedUnits: decision.allowedUnits,
        });
      } else {
        readOutcome = await verbs.read(secureScope, input);
      }
      if (readOutcome.status !== 'done') return readOutcome;

      const boundedResult =
        !decision.skipCaps && decision.unitByItemId && decision.allowedUnits
          ? restrictReadToAllowedUnits({
              result: readOutcome,
              unitByItemId: decision.unitByItemId,
              allowedUnits: decision.allowedUnits,
              fallbackConv: input.conversation_id ?? input.filter?.conversation_id ?? null,
            })
          : readOutcome;

      const secureIds = [
        ...boundedResult.items.filter((i) => i.secure && i.text !== null).map((i) => i.item_id),
        ...(boundedResult.messages ?? [])
          .filter((m) => m.secure && m.text !== null)
          .map((m) => m.item_id),
      ];
      return finalizeReadDelivery({
        ...readDeps,
        context,
        input,
        result: boundedResult,
        isOwnerTurn: decision.asker.permissions.directSend,
        secureIds,
        skipMarker: decision.skipMarker,
      });
    },

    async answer(caller, rawInput) {
      const asker = whoAsks(caller, standingGrants);
      const input = sanitizeAnswerInput(rawInput);
      const decision = await decisions.decide(asker, { verb: 'answer', input }, 'execute');
      if (decision.kind === 'other_person') return emptyAnswerResult();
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
        return jobPrompt ? { ...res, approval_required: jobPrompt } : res;
      }
      if (decision.kind !== 'flow_secure') return emptyAnswerResult();

      const { asker: secureAsker, skipCaps, skipMarker, requiresApprovalMode } = decision;
      const outcome = await verbs.answer(
        mintCallerScope(callerIdLabel(secureAsker.context), LEVEL_SECURE, 'owner answer synthesis'),
        input,
      );
      if (outcome.status !== 'done' || !outcome.secure) return outcome;
      return finalizeSecureAnswer({
        ...readDeps,
        asker: secureAsker,
        input,
        outcome,
        skipCaps,
        skipMarker,
        requiresApprovalMode,
        caps,
        approvals,
      });
    },

    async manage(caller, operation, callId) {
      const asker = whoAsks(caller, standingGrants);
      const decision = await decisions.decide(
        asker,
        { verb: 'manage', operation, callId },
        'execute',
      );
      if (decision.kind === 'other_person') {
        return emptyManageResult(operation.action, 'Management requires an owner turn.');
      }
      if (decision.kind === 'ambiguous') return { status: 'done', ...decision.result };
      if (decision.kind === 'needs_approval') {
        return emptyManageResult(
          decision.action ?? operation.action,
          decision.summary ?? decision.prompt.summary,
          decision.prompt,
        );
      }
      if (decision.kind === 'settled') return decision.outcome;
      return emptyManageResult(operation.action, 'No change applied.');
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
      const asker = whoAsks(caller, standingGrants);
      return asker.permissions.manage ? approvals.list(nowMs()) : [];
    },

    async getApproval(caller, approvalId): Promise<ApprovalRecord | null> {
      const asker = whoAsks(caller, standingGrants);
      return asker.permissions.manage ? approvals.get(approvalId, nowMs()) : null;
    },

    async decideApproval(caller, approvalId, decision, channel: ApprovalDecisionChannel) {
      const asker = whoAsks(caller, standingGrants);
      assertCanDecideApproval(asker, channel);
      const updated = approvals.decide(approvalId, decision, channel, nowMs());
      if (updated.kind === 'scheduled_job_grant' && decision === 'approve') {
        const jobId = updated.metadata['job_id'];
        const hash = updated.metadata['instructions_hash'];
        if (typeof jobId === 'string' && typeof hash === 'string') {
          standingGrants.grant(jobId, hash);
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
      if (asker.tokenRevoked) {
        throw new EngineApiError('unauthorized', 'Token revoked.');
      }
      const ok = await audit.acknowledgeDelivery({
        deliveryId,
        surfaceTokenId: asker.tokenId,
        ack,
        nowMs: nowMs(),
      });
      if (!ok) {
        throw new EngineApiError('not_found', 'Pending delivery not found for this token.');
      }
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
  };
}
