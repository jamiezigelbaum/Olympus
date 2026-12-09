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
  type DecideApprovalRequest,
  type DeliveryAckRequest,
  type DeliveryAckResponse,
  type EngineReadResult,
  type HealthResponse,
  type ManageOperation,
  type ManageResult,
  type StatusResponse,
  type VerbReadResponse,
} from '../../engine/api-types.ts';
import { sanitizeTurnFacts } from './host-facts.ts';
import {
  ENGINE_UNAVAILABLE_MESSAGE,
  EngineApiError,
  EngineUnavailableError,
  REFUSAL_MESSAGES,
  resolveLoopbackBaseUrl,
  transportJson,
  type TransportCallOptions,
} from './http.ts';
import type { OpenClawClientOptions } from './types.ts';

export {
  ENGINE_UNAVAILABLE_MESSAGE,
  EngineApiError,
  EngineUnavailableError,
  REFUSAL_MESSAGES,
  assertLoopbackBaseUrl,
  classifyRefusalKind,
  fetchEngineStatus,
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

const APPROVAL_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'approved',
  'denied',
  'expired',
]);

function parseApprovalDecision(res: unknown): SurfaceApprovalDecisionResult {
  const approval =
    res && typeof res === 'object' && !Array.isArray(res)
      ? (res as Record<string, unknown>).approval
      : undefined;
  if (!approval || typeof approval !== 'object' || Array.isArray(approval)) {
    throw new EngineApiError({
      code: 'internal_error',
      status: 200,
      message: REFUSAL_MESSAGES.internal_error,
    });
  }
  const record = approval as Record<string, unknown>;
  const approvalId = record.approval_id;
  const status = record.status;
  if (
    typeof approvalId !== 'string' ||
    approvalId.length === 0 ||
    typeof status !== 'string' ||
    !APPROVAL_STATUSES.has(status)
  ) {
    throw new EngineApiError({
      code: 'internal_error',
      status: 200,
      message: REFUSAL_MESSAGES.internal_error,
    });
  }
  return {
    approval_id: approvalId,
    status: status as SurfaceApprovalDecisionResult['status'],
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
  status(signal?: AbortSignal): Promise<StatusResponse>;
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
  acknowledgeDirectSend(input: SurfaceDeliveryAckInput): Promise<{ readonly acknowledged: true }>;
}

export function createOpenClawClient<TManageOp = ManageOperation, TManageRes = ManageResult>(
  options: OpenClawClientOptions,
): OpenClawSurfaceClient<TManageOp, TManageRes> {
  const wire: TransportCallOptions = {
    baseUrl: resolveLoopbackBaseUrl(options.baseUrl),
    fetchFn: options.fetchImpl ?? globalThis.fetch,
    bearerToken: options.bearerToken,
    timeoutMs: options.limits.SURFACE_WAIT_BUDGET_MS + options.limits.MODEL_CONNECT_TIMEOUT_MS,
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
    status: (signal) =>
      transportJson<StatusResponse>(wire, 'GET', ENGINE_V1_ROUTES.status, undefined, signal),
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
    async decideApproval(input) {
      const path = ENGINE_V1_ROUTES.approvalDecide.replace(
        ':approval_id',
        encodeURIComponent(input.approval_id),
      );
      const body: DecideApprovalRequest = { decision: input.decision, channel: input.channel };
      const res = await transportJson<unknown>(wire, 'POST', path, body);
      return parseApprovalDecision(res);
    },
    async acknowledgeDirectSend(input) {
      const path = ENGINE_V1_ROUTES.deliveryAck.replace(
        ':delivery_id',
        encodeURIComponent(input.delivery_id),
      );
      const body: DeliveryAckRequest = {
        status: input.status,
        ...(input.error !== undefined ? { error: input.error } : {}),
        ...(input.parts_sent !== undefined ? { parts_sent: input.parts_sent } : {}),
      };
      const res = await transportJson<DeliveryAckResponse>(wire, 'POST', path, body);
      return { acknowledged: res.acknowledged };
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
