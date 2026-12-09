// Core Gate implementation (Plan 6, P6, P8, P9, P10, R15, R18, R20, R21, R38, A11, A13, A15, A22, A24).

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
import { callerIdLabel, createGateDecisionEngine } from './decision.ts';
import {
  emptyAnswerResult,
  emptyListResult,
  emptyManageResult,
  emptySearchResult,
} from './empty.ts';
import { finalizeReadDelivery, finalizeSecureAnswer, invokeVerbsRead } from './read-helpers.ts';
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
  /** Used solely by `OwnerRuleEngine` (manage/rules); the gate reads through `verbs` only. */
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
      if (
        decision.kind !== 'flow_private' &&
        decision.kind !== 'flow_secure' &&
        decision.kind !== 'refuse_cap' &&
        decision.kind !== 'needs_approval'
      ) {
        return { status: 'done', items: [], omitted_secure_count: 0 };
      }

      const { context } = decision.asker;
      const callerId = callerIdLabel(context);
      const scope =
        decision.kind === 'flow_secure'
          ? mintCallerScope(
              callerId,
              LEVEL_SECURE,
              context.is_secure_model_agent
                ? 'secure-model agent read'
                : 'owner-authorized secure read',
              decision.secureUnits,
            )
          : mintCallerScope(callerId, LEVEL_PRIVATE);

      // Step 3: one read carrying the gate's decision (Wall 2, Amendment 24).
      const readOutcome = await invokeVerbsRead(verbs, scope, input);
      if (readOutcome.status !== 'done') return readOutcome;

      if (decision.kind === 'refuse_cap' || decision.kind === 'needs_approval') {
        const delivered = applyReadDelivery({
          result: {
            ...readOutcome,
            items: input.send_to_owner ? [] : readOutcome.items,
            messages: input.send_to_owner ? undefined : readOutcome.messages,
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

      if (decision.kind === 'flow_private') {
        const jobPrompt = decisions.maybeCreateJobGrant(
          decision.asker,
          readOutcome.omitted_secure_count,
        );
        return finalizeReadDelivery({
          ...readDeps,
          context,
          input,
          result: jobPrompt ? { ...readOutcome, approval_required: jobPrompt } : readOutcome,
          isOwnerTurn: decision.asker.permissions.directSend,
          secureIds: [],
          skipMarker: true,
        });
      }

      const result = decision.capBlocked
        ? { ...readOutcome, denied_reason: readOutcome.denied_reason ?? FOURTH_ITEM_REFUSAL }
        : readOutcome;
      const secureIds = [
        ...result.items.filter((i) => i.secure && i.text !== null).map((i) => i.item_id),
        ...(result.messages ?? []).filter((m) => m.secure && m.text !== null).map((m) => m.item_id),
      ];
      return finalizeReadDelivery({
        ...readDeps,
        context,
        input,
        result,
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
