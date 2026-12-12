// OpenClaw SurfaceClient implementation over the loopback /v1 HTTP client (Plan 5, 6, R27, R36, A13).
import type {
  AnswerInput,
  AnswerResult,
  ApprovalPromptRef,
  ListInput,
  ListResult,
  ReadInput,
  ReadResult,
  SearchInput,
  SearchResult,
  SurfaceApprovalCheck,
  SurfaceApprovalDecisionResult,
  SurfaceClient,
  SurfaceDeliveryAckInput,
  SurfaceHealth,
  TurnFacts,
  VerbOutcome,
} from '@olympus/memory-core';
import {
  ENGINE_V1_ROUTES,
  type ApprovalCheckRequest,
  type ApprovalCheckResponse,
  type ApprovalDecisionChannel,
  type ApprovalKind,
  type ApprovalStatus,
  type DecideApprovalRequest,
  type DeliveryAckRequest,
  type DeliveryAckResponse,
  type EngineReadResult,
  type HealthResponse,
  type LimitsResponse,
  type ManageOperation,
  type ManageResult,
  type VerbReadResponse,
} from '../../engine/api-types.ts';
import { sanitizeTurnFacts } from './host-facts.ts';
import {
  ENGINE_UNAVAILABLE_MESSAGE,
  EngineApiError,
  EngineUnavailableError,
  REFUSAL_MESSAGES,
  UnconfirmedDecisionError,
  resolveLoopbackBaseUrl,
  transportBinary,
  transportJson,
  type TransportBinaryResult,
  type TransportCallOptions,
} from './http.ts';
import type { OpenClawClientOptions, OpenClawTransportOptions } from './types.ts';

export {
  ENGINE_UNAVAILABLE_MESSAGE,
  EngineApiError,
  EngineUnavailableError,
  REFUSAL_MESSAGES,
  UnconfirmedDecisionError,
  assertLoopbackBaseUrl,
  classifyRefusalKind,
  formatDecisionFailureNotice,
  limitsFromStatusEntries,
  parseConfigPort,
  resolveLoopbackBaseUrl,
  resolveTransportOptions,
  type ApprovalDecisionAction,
  type ApprovalDecisionFailureKind,
  type FailedApprovalDecision,
  type ResolvedInstallEndpoint,
} from './http.ts';

export function fetchEngineLimits(
  options: OpenClawTransportOptions = {},
  signal?: AbortSignal,
): Promise<LimitsResponse> {
  return transportJson<LimitsResponse>(
    {
      baseUrl: resolveLoopbackBaseUrl(options.baseUrl),
      fetchFn: options.fetchImpl ?? globalThis.fetch,
      bearerToken: options.bearerToken,
      fixedMessages: REFUSAL_MESSAGES,
      unavailableMessage: ENGINE_UNAVAILABLE_MESSAGE,
    },
    'GET',
    ENGINE_V1_ROUTES.limits,
    undefined,
    signal,
  );
}

const APPROVAL_KINDS: Readonly<Record<ApprovalKind, true>> = {
  send_secure: true,
  lower_level: true,
  connect_source: true,
  delete_source: true,
  continue_spending_cap: true,
  raise_privacy_limit: true,
  scheduled_job_grant: true,
  switch_to_send_it: true,
  update_now: true,
  backup: true,
  export_all: true,
};

const APPROVAL_STATUSES: Readonly<Record<ApprovalStatus, true>> = {
  pending: true,
  approved: true,
  denied: true,
  expired: true,
};

const APPROVAL_DECISION_CHANNELS: Readonly<Record<ApprovalDecisionChannel, true>> = {
  openclaw: true,
  mcp_elicitation: true,
  dashboard_touch: true,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseApprovalDecision(res: unknown): SurfaceApprovalDecisionResult {
  if (!isPlainRecord(res) || !isPlainRecord(res.approval)) {
    throw new UnconfirmedDecisionError();
  }
  const record = res.approval;
  const approvalId = record.approval_id;
  const kind = record.kind;
  const status = record.status;
  const decidedAt = record.decided_at;
  const decidedBy = record.decided_by;

  const isDecidedState = status === 'approved' || status === 'denied';
  const validDecidedAt = isDecidedState
    ? isFiniteNumber(decidedAt)
    : decidedAt === null || isFiniteNumber(decidedAt);

  if (
    typeof approvalId !== 'string' ||
    approvalId.length === 0 ||
    typeof kind !== 'string' ||
    !Object.hasOwn(APPROVAL_KINDS, kind) ||
    typeof status !== 'string' ||
    !Object.hasOwn(APPROVAL_STATUSES, status) ||
    typeof record.request_hash !== 'string' ||
    typeof record.caller_label !== 'string' ||
    typeof record.summary !== 'string' ||
    !isPlainRecord(record.metadata) ||
    !isFiniteNumber(record.created_at) ||
    !isFiniteNumber(record.expires_at) ||
    !validDecidedAt ||
    (decidedBy !== undefined &&
      (typeof decidedBy !== 'string' || !Object.hasOwn(APPROVAL_DECISION_CHANNELS, decidedBy)))
  ) {
    throw new UnconfirmedDecisionError();
  }
  return {
    approval_id: approvalId,
    status: status as ApprovalStatus,
  };
}

export function stripDirectSendHandoff(result: EngineReadResult): ReadResult {
  if (!('direct_send_handoff' in result)) return result;
  const { direct_send_handoff: _omitted, ...clean } = result;
  return clean;
}

export interface OpenClawSurfaceClient<TManageOp = ManageOperation, TManageRes = ManageResult>
  extends SurfaceClient<TManageOp, TManageRes, EngineReadResult> {
  readonly surfaceKind: 'openclaw';
  limits(signal?: AbortSignal): Promise<LimitsResponse>;
  list(input: ListInput, turn: TurnFacts, signal?: AbortSignal): Promise<VerbOutcome<ListResult>>;
  read(input: ReadInput, turn: TurnFacts, signal?: AbortSignal): Promise<VerbReadResponse>;
  search(
    input: SearchInput,
    turn: TurnFacts,
    signal?: AbortSignal,
  ): Promise<VerbOutcome<SearchResult>>;
  answer(
    input: AnswerInput,
    turn: TurnFacts,
    signal?: AbortSignal,
  ): Promise<VerbOutcome<AnswerResult>>;
  manage(
    operation: TManageOp,
    turn: TurnFacts,
    callId?: string,
    signal?: AbortSignal,
  ): Promise<VerbOutcome<TManageRes>>;
  checkApproval(
    check: SurfaceApprovalCheck<TManageOp>,
    turn: TurnFacts,
    signal?: AbortSignal,
  ): Promise<ApprovalPromptRef | null>;
  acknowledgeDirectSend(
    input: SurfaceDeliveryAckInput,
    turn?: TurnFacts,
  ): Promise<{ readonly acknowledged: true; readonly result: ReadResult }>;
  decideApproval(
    input: {
      readonly approval_id: string;
      readonly decision: 'approve' | 'deny';
      readonly channel: ApprovalDecisionChannel;
    },
    turn?: TurnFacts,
  ): Promise<SurfaceApprovalDecisionResult>;
  exportOriginal?(
    itemId: string,
    turn: TurnFacts,
    signal?: AbortSignal,
  ): Promise<TransportBinaryResult>;
}

export function createOpenClawClient<TManageOp = ManageOperation, TManageRes = ManageResult>(
  options: OpenClawClientOptions,
): OpenClawSurfaceClient<TManageOp, TManageRes> {
  const wire: TransportCallOptions = {
    baseUrl: resolveLoopbackBaseUrl(options.baseUrl),
    fetchFn: options.fetchImpl ?? globalThis.fetch,
    bearerToken: options.bearerToken,
    timeoutMs: options.limits.SURFACE_WAIT_BUDGET_MS + options.limits.MODEL_CONNECT_TIMEOUT_MS,
    fixedMessages: REFUSAL_MESSAGES,
    unavailableMessage: ENGINE_UNAVAILABLE_MESSAGE,
  };

  const postVerb = <T>(
    path: string,
    input: unknown,
    turn: TurnFacts,
    signal?: AbortSignal,
  ): Promise<VerbOutcome<T>> =>
    transportJson(wire, 'POST', path, { input, turn: sanitizeTurnFacts(turn) }, signal);

  return {
    surfaceKind: 'openclaw',
    async health(): Promise<SurfaceHealth> {
      try {
        const res = await transportJson<HealthResponse>(wire, 'GET', ENGINE_V1_ROUTES.health);
        return { reachable: true, engine_version: res.engine_version, status: res.status };
      } catch (err) {
        if (err instanceof EngineUnavailableError) {
          return { reachable: false, message: ENGINE_UNAVAILABLE_MESSAGE };
        }
        throw err;
      }
    },
    limits: (signal) =>
      transportJson<LimitsResponse>(wire, 'GET', ENGINE_V1_ROUTES.limits, undefined, signal),
    list: (input, turn, signal) => postVerb(ENGINE_V1_ROUTES.verbList, input, turn, signal),
    read: (input, turn, signal) => postVerb(ENGINE_V1_ROUTES.verbRead, input, turn, signal),
    search: (input, turn, signal) => postVerb(ENGINE_V1_ROUTES.verbSearch, input, turn, signal),
    answer: (input, turn, signal) => postVerb(ENGINE_V1_ROUTES.verbAnswer, input, turn, signal),
    manage: (operation, turn, callId, signal) =>
      transportJson(
        wire,
        'POST',
        ENGINE_V1_ROUTES.manage,
        {
          operation,
          turn: sanitizeTurnFacts(turn),
          ...(callId !== undefined ? { call_id: callId } : {}),
        },
        signal,
      ),
    async checkApproval(check, turn, signal) {
      const cleanTurn = sanitizeTurnFacts(turn);
      const body = (
        check.verb === 'manage'
          ? { verb: 'manage', operation: check.operation, turn: cleanTurn }
          : { verb: check.verb, input: check.input, turn: cleanTurn }
      ) as ApprovalCheckRequest;
      const res = await transportJson<ApprovalCheckResponse>(
        wire,
        'POST',
        ENGINE_V1_ROUTES.approvalCheck,
        body,
        signal,
      );
      return res.approval_required ?? null;
    },
    async decideApproval(input, turn?: TurnFacts) {
      const path = ENGINE_V1_ROUTES.approvalDecide.replace(
        ':approval_id',
        encodeURIComponent(input.approval_id),
      );
      const body: DecideApprovalRequest = {
        decision: input.decision,
        channel: input.channel,
        ...(turn ? { turn: sanitizeTurnFacts(turn) } : {}),
      };
      const res = await transportJson<unknown>(wire, 'POST', path, body);
      return parseApprovalDecision(res);
    },
    async acknowledgeDirectSend(input, turn?: TurnFacts) {
      const path = ENGINE_V1_ROUTES.deliveryAck.replace(
        ':delivery_id',
        encodeURIComponent(input.delivery_id),
      );
      const body: DeliveryAckRequest = {
        status: input.status,
        ...(input.error !== undefined ? { error: input.error } : {}),
        ...(input.parts_sent !== undefined ? { parts_sent: input.parts_sent } : {}),
        ...(turn ? { turn: sanitizeTurnFacts(turn) } : {}),
      };
      const res = await transportJson<DeliveryAckResponse>(wire, 'POST', path, body);
      return { acknowledged: res.acknowledged, result: res.result };
    },
    exportOriginal(itemId, turn, signal) {
      const path = ENGINE_V1_ROUTES.itemOriginal.replace(':item_id', encodeURIComponent(itemId));
      return transportBinary(wire, 'POST', path, { turn: sanitizeTurnFacts(turn) }, signal);
    },
  };
}

/** Uniform async wait loop (R36): asks again at once with `call_id` while `{ status: 'running' }`. */
export async function waitForVerbOutcome<T>(
  invoke: (callId?: string) => Promise<VerbOutcome<T>>,
  options: { readonly maxWaitMs: number; readonly signal?: AbortSignal },
): Promise<T> {
  const startedAt = Date.now();
  let callId: string | undefined;

  while (true) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error('Olympus call aborted');
    }
    const outcome = await invoke(callId);
    if (outcome.status === 'done') {
      const { status: _done, ...payload } = outcome;
      return payload as T;
    }

    callId = outcome.call_id;
    if (Date.now() - startedAt >= options.maxWaitMs) {
      throw new EngineApiError({
        code: 'engine_unavailable',
        status: 504,
        message: 'Olympus call did not finish within the wait window.',
      });
    }
  }
}
