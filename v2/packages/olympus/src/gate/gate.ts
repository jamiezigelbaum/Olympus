// Core Gate coordinator (Plan 6, P6, P8, P9, P10, R15, R18, R20, R21, R38, A11, A13, A15, A22, A24, A40, A41, A43, A46).

import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  type ApprovalDecisionChannel,
  type ApprovalPromptRef,
} from '@olympus/memory-core';
import {
  EngineApiError,
  type ExportedOriginal,
  type Gate,
  type GateCaller,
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
import {
  callerBindingKey,
  createApprovalStore,
  hashGateRequest,
  sanitizeAnswerInput,
  type ApprovalStore,
} from './approvals.ts';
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

  const inTurn = <R>(caller: GateCaller, fn: (asker: Asker) => Promise<R>): Promise<R> => {
    audit.expireDeliveries(nowMs());
    const asker = whoAsks(caller, standingGrants);
    return caps.withLive(asker, nowMs, () => fn(asker));
  };

  const gate: Gate = {
    list: (caller, rawInput) =>
      inTurn(caller, async (asker) => {
        if (asker.permissions.browse === 'none') return emptyList(rawInput);
        const { scope: _, ...input } = rawInput as typeof rawInput & { scope?: unknown };
        return verbs.list(
          browseScope(asker, asker.permissions.browse, 'secure-model agent list'),
          input,
        );
      }),

    search: (caller, rawInput) =>
      inTurn(caller, async (asker) => {
        if (asker.permissions.browse === 'none') return emptySearch();
        const { scope: _, ...input } = rawInput as typeof rawInput & { scope?: unknown };
        const out = await verbs.search(
          browseScope(asker, asker.permissions.browse, 'secure-model agent search'),
          input,
        );
        return out.status === 'done' ? { status: 'done', ...normalizeSearchDelivery(out) } : out;
      }),

    read: (caller, rawInput) => inTurn(caller, (asker) => handlers.read(asker, rawInput)),

    answer: (caller, rawInput) =>
      inTurn(caller, async (asker) => {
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
      }),

    manage: (caller, operation, callId) =>
      inTurn(caller, (asker) => handlers.manage(asker, operation, callId)),

    exportOriginal: (caller, itemId): Promise<ExportedOriginal> =>
      inTurn(caller, async (asker) => {
        if (asker.permissions.read === 'none') {
          throw new EngineApiError('forbidden', 'Caller is not authorized to export item content.');
        }
        if (!store?.getItemOriginal || !engine.fetchOriginal) {
          throw new EngineApiError('not_found', 'Original file export is not available.');
        }
        const scope = mintCallerScope(
          asker.callerId,
          asker.permissions.read === 'secure' ? LEVEL_SECURE : LEVEL_PRIVATE,
          'export original item',
        );
        const rec = await store.getItemOriginal(scope, itemId);
        if (!rec) {
          throw new EngineApiError('not_found', 'Item not found.');
        }
        if (rec.item.content_withheld) {
          throw new EngineApiError('forbidden', 'Item content is withheld for this caller.');
        }
        const isSecure = rec.item.tier > LEVEL_PRIVATE;
        const now = nowMs();
        if (isSecure) {
          if (handlers.needsInteractiveApproval(asker)) {
            const callerKey = callerBindingKey(asker.context);
            const requestHash = hashGateRequest('read', { item_ids: [itemId] });
            if (!approvals.claimApproved(callerKey, requestHash, now)) {
              const pending = approvals.getOrCreatePending({
                callerKey,
                callerLabel: asker.callerLabel,
                requestHash,
                kind: 'send_secure',
                summary: `Export Secure original file (${rec.item.title ?? itemId})`,
                metadata: { item_id: itemId },
                nowMs: now,
              });
              throw new EngineApiError(
                'approval_required',
                'Owner approval required to export Secure item.',
                {
                  approval_required: approvals.toPromptRef(pending),
                },
              );
            }
          }
          if (asker.permissions.readCapped) {
            const unitKey = rec.item.conversation_id
              ? `conv:${rec.item.conversation_id}`
              : `item:${rec.item.id}`;
            const budget = caps.reserveReadUnits(asker, [unitKey], now);
            if (!budget.allowedUnits.has(unitKey)) {
              throw new EngineApiError(
                'forbidden',
                'Per-turn Secure item limit reached; cannot export additional Secure items this turn.',
              );
            }
          }
        }
        const fetched = await engine.fetchOriginal(rec);
        if (!fetched) {
          throw new EngineApiError(
            'not_found',
            'Original binary file is not available for this item.',
          );
        }
        const sha256 = createHash('sha256').update(fetched.bytes).digest('hex');
        if (isSecure) {
          await audit.record({
            ts: now,
            mode: policy.get().secure_send_mode,
            surface: asker.context.surface,
            surface_token_id: asker.context.surface_token_id,
            session_id: asker.context.session_id,
            turn_id: asker.context.turn_id ?? null,
            event: 'secure_read',
            item_ids: [itemId],
            chars: fetched.bytes.byteLength,
          });
        }
        return {
          item_id: itemId,
          filename: fetched.filename,
          mime_type: fetched.mime_type,
          bytes: fetched.bytes,
          sha256,
          secure: isSecure,
        };
      }),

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
      const turnBuckets = caps.count(now);
      return {
        approval_index_entries: approvals.count(now),
        pending_deliveries: d.pending,
        failed_deliveries: d.failed,
        raw_turn_buckets: turnBuckets,
        answer_turn_buckets: turnBuckets,
      };
    },
  };
}
