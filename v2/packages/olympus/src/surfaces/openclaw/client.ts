// OpenClaw SurfaceClient implementation over the loopback /v1 transport (Plan 5, 6, R27, R36).
import type {
  AnswerInput, AnswerResult, ListInput, ListResult, ReadInput, ReadResult, SearchInput,
  SearchResult, SurfaceClient, SurfaceDeliveryAckInput, SurfaceHealth, TurnFacts, VerbOutcome,
} from '@olympus/memory-core';
import {
  ENGINE_V1_ROUTES, type DecideApprovalRequest, type DecideApprovalResponse,
  type DeliveryAckRequest, type DeliveryAckResponse, type EngineReadResult, type HealthResponse,
  type ListApprovalsResponse, type ManageOperation, type ManageResult, type StatusResponse,
  type VerbReadResponse,
} from '../../engine/api-types.ts';
import { sanitizeTurnFacts } from './host-facts.ts';
import {
  ENGINE_UNAVAILABLE_MESSAGE, EngineApiError, EngineUnavailableError, resolveLoopbackBaseUrl,
  transportJson, type TransportCallOptions,
} from './transport.ts';
import type { OpenClawClientOptions } from './types.ts';

export {
  ENGINE_UNAVAILABLE_MESSAGE, EngineApiError, EngineUnavailableError, assertLoopbackBaseUrl,
  fetchEngineStatus, limitsFromStatusEntries, resolveLoopbackBaseUrl,
} from './transport.ts';

export function stripDirectSendHandoff(result: EngineReadResult): ReadResult {
  if (!('direct_send_handoff' in result)) return result;
  const { direct_send_handoff: _omitted, ...clean } = result;
  return clean;
}

export interface OpenClawSurfaceClient<TManageOp = ManageOperation, TManageRes = ManageResult>
  extends SurfaceClient<TManageOp, TManageRes> {
  readonly surfaceKind: 'openclaw';
  status(signal?: AbortSignal): Promise<StatusResponse>;
  listApprovals(signal?: AbortSignal): Promise<ListApprovalsResponse>;
  list(input: ListInput, turn: TurnFacts, signal?: AbortSignal): Promise<VerbOutcome<ListResult>>;
  read(input: ReadInput, turn: TurnFacts, signal?: AbortSignal): Promise<VerbOutcome<ReadResult>>;
  readWithHandoff(
    input: ReadInput,
    turn: TurnFacts,
    signal?: AbortSignal,
  ): Promise<VerbReadResponse>;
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
  acknowledgeDirectSend(input: SurfaceDeliveryAckInput): Promise<{ readonly acknowledged: true }>;
}

export function createOpenClawClient<TManageOp = ManageOperation, TManageRes = ManageResult>(
  options: OpenClawClientOptions,
): OpenClawSurfaceClient<TManageOp, TManageRes> {
  const baseUrl = resolveLoopbackBaseUrl(options.baseUrl);
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.limits.SURFACE_WAIT_BUDGET_MS + options.limits.MODEL_CONNECT_TIMEOUT_MS;
  const transport: TransportCallOptions = {
    baseUrl,
    fetchFn,
    bearerToken: options.bearerToken,
    timeoutMs,
  };

  const postVerb = <T>(
    path: string,
    input: unknown,
    turn: TurnFacts,
    signal?: AbortSignal,
  ): Promise<VerbOutcome<T>> =>
    transportJson(transport, 'POST', path, { input, turn: sanitizeTurnFacts(turn) }, signal);

  const readWithHandoff = (
    input: ReadInput,
    turn: TurnFacts,
    signal?: AbortSignal,
  ): Promise<VerbReadResponse> => postVerb(ENGINE_V1_ROUTES.verbRead, input, turn, signal);

  return {
    surfaceKind: 'openclaw',
    async health(): Promise<SurfaceHealth> {
      try {
        const res = await transportJson<HealthResponse>(transport, 'GET', ENGINE_V1_ROUTES.health);
        return { reachable: true, engine_version: res.engine_version, status: res.status };
      } catch (err) {
        if (err instanceof EngineUnavailableError) {
          return { reachable: false, message: ENGINE_UNAVAILABLE_MESSAGE };
        }
        throw err;
      }
    },
    status: (signal) =>
      transportJson<StatusResponse>(transport, 'GET', ENGINE_V1_ROUTES.status, undefined, signal),
    listApprovals: (signal) =>
      transportJson<ListApprovalsResponse>(
        transport,
        'GET',
        ENGINE_V1_ROUTES.approvals,
        undefined,
        signal,
      ),
    list: (input, turn, signal) => postVerb(ENGINE_V1_ROUTES.verbList, input, turn, signal),
    readWithHandoff,
    async read(input, turn, signal) {
      const outcome = await readWithHandoff(input, turn, signal);
      if (outcome.status === 'running') return outcome;
      return { ...stripDirectSendHandoff(outcome), status: 'done' };
    },
    search: (input, turn, signal) => postVerb(ENGINE_V1_ROUTES.verbSearch, input, turn, signal),
    answer: (input, turn, signal) => postVerb(ENGINE_V1_ROUTES.verbAnswer, input, turn, signal),
    manage: (operation, turn, callId, signal) =>
      transportJson(
        transport,
        'POST',
        ENGINE_V1_ROUTES.manage,
        {
          operation,
          turn: sanitizeTurnFacts(turn),
          ...(callId !== undefined ? { call_id: callId } : {}),
        },
        signal,
      ),
    async decideApproval(input) {
      const path = ENGINE_V1_ROUTES.approvalDecide.replace(
        ':approval_id',
        encodeURIComponent(input.approval_id),
      );
      const body: DecideApprovalRequest = { decision: input.decision, channel: input.channel };
      const res = await transportJson<DecideApprovalResponse>(transport, 'POST', path, body);
      return { approval_id: res.approval.approval_id, status: res.approval.status };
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
      const res = await transportJson<DeliveryAckResponse>(transport, 'POST', path, body);
      return { acknowledged: res.acknowledged };
    },
  };
}

/** Uniform async wait loop (R36): retries with `call_id` while `{ status: 'running' }`. */
export async function waitForVerbOutcome<T>(
  invoke: (callId?: string) => Promise<VerbOutcome<T>>,
  options: {
    readonly maxWaitMs: number;
    readonly signal?: AbortSignal;
    readonly pollDelayMs?: number;
  },
): Promise<{ readonly status: 'done' } & T> {
  const pollDelayMs = options.pollDelayMs ?? 0;
  const startedAt = Date.now();
  let callId: string | undefined;

  while (true) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error('Olympus call aborted');
    }
    const outcome = await invoke(callId);
    if (outcome.status === 'done') return outcome;

    callId = outcome.call_id;
    if (Date.now() - startedAt >= options.maxWaitMs) {
      throw new EngineApiError({
        code: 'engine_unavailable',
        status: 504,
        message: `Olympus call ${callId} did not finish within the wait window.`,
      });
    }
    if (pollDelayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          clearTimeout(timer);
          reject(options.signal?.reason ?? new Error('Aborted'));
        };
        const timer = setTimeout(() => {
          options.signal?.removeEventListener('abort', onAbort);
          resolve();
        }, pollDelayMs);
        options.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}
