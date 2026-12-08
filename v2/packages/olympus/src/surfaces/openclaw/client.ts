// Loopback /v1 HTTP SurfaceClient for OpenClaw (Plan 5, 6, 11.8, R27, R36).
import {
  DEFAULT_LIMITS,
  type Limits, type ReadInput, type ReadResult,
  type SurfaceClient, type SurfaceDeliveryAckInput, type SurfaceHealth, type TurnFacts, type VerbOutcome,
} from '@olympus/memory-core';
import {
  ENGINE_V1_ROUTES,
  type ApiErrorCode, type ApiErrorResponse, type DecideApprovalRequest, type DecideApprovalResponse,
  type DeliveryAckRequest, type DeliveryAckResponse, type EngineReadResult, type HealthResponse,
  type ManageOperation, type ManageResult, type VerbReadResponse,
} from '../../engine/api-types.ts';
import { sanitizeTurnFacts } from './host-facts.ts';
import type { OpenClawSurfaceOptions } from './types.ts';

const DEFAULT_ENGINE_PORT = '28090';
export const ENGINE_UNAVAILABLE_MESSAGE =
  "Olympus isn't running on this machine. Start it with `olympus start` (or check `olympus status`).";

export class EngineUnavailableError extends Error {
  readonly code = 'engine_unavailable' as const;
  constructor(message = ENGINE_UNAVAILABLE_MESSAGE) { super(message); this.name = 'EngineUnavailableError'; }
}

export class EngineApiError extends Error {
  readonly code: ApiErrorCode;
  readonly httpStatus: number;
  readonly detail?: Readonly<Record<string, unknown>>;
  constructor(p: { readonly code: ApiErrorCode; readonly status: number; readonly message: string; readonly detail?: Readonly<Record<string, unknown>> }) {
    super(p.message); this.name = 'EngineApiError'; this.code = p.code; this.httpStatus = p.status; this.detail = p.detail;
  }
}

const UNAVAILABLE_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ENOENT', 'ENOTFOUND', 'EHOSTUNREACH', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
]);

function isConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'TypeError') return true;
  const { code, cause } = err as { code?: unknown; cause?: unknown };
  return (typeof code === 'string' && UNAVAILABLE_CODES.has(code)) || (cause !== undefined && cause !== err && isConnectionError(cause));
}

function resolveBaseUrl(explicit?: string): string {
  if (explicit?.trim()) return explicit.trim().replace(/\/+$/, '');
  const envPort = process.env.OLYMPUS_PORT?.trim();
  return `http://127.0.0.1:${envPort || DEFAULT_ENGINE_PORT}`;
}

export function stripDirectSendHandoff(result: EngineReadResult): ReadResult {
  if (!('direct_send_handoff' in result)) return result;
  const { direct_send_handoff: _omitted, ...clean } = result;
  return clean;
}

function isApiErrorBody(value: unknown): value is ApiErrorResponse {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  const err = rec.error as Record<string, unknown> | undefined;
  return rec.ok === false && Boolean(err) && typeof err?.code === 'string' && typeof err?.message === 'string';
}

export interface OpenClawSurfaceClient<TManageOp = ManageOperation, TManageRes = ManageResult>
  extends SurfaceClient<TManageOp, TManageRes> {
  readonly surfaceKind: 'openclaw';
  readWithHandoff(input: ReadInput, turn: TurnFacts, signal?: AbortSignal): Promise<VerbReadResponse>;
  acknowledgeDirectSend(input: SurfaceDeliveryAckInput): Promise<{ readonly acknowledged: true }>;
  postVerb<T>(route: string, body: unknown, signal?: AbortSignal): Promise<VerbOutcome<T>>;
}

export function createOpenClawClient<TManageOp = ManageOperation, TManageRes = ManageResult>(
  options: OpenClawSurfaceOptions = {},
): OpenClawSurfaceClient<TManageOp, TManageRes> {
  const baseUrl = resolveBaseUrl(options.baseUrl);
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
  const requestTimeoutMs = limits.SURFACE_WAIT_BUDGET_MS + limits.MODEL_CONNECT_TIMEOUT_MS;

  async function requestJson<T>(method: 'GET' | 'POST', path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    const bearer = (typeof options.bearerToken === 'function' ? options.bearerToken() : options.bearerToken)?.trim();
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const timeoutSignal = AbortSignal.timeout(requestTimeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    let response: Response;
    try {
      response = await fetchFn(`${baseUrl}${path}`, {
        method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: combinedSignal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      if (isConnectionError(err)) throw new EngineUnavailableError();
      throw err;
    }

    const rawText = await response.text();
    let parsed: unknown;
    if (rawText.length > 0) { try { parsed = JSON.parse(rawText); } catch { parsed = undefined; } }

    if (!response.ok) {
      if (isApiErrorBody(parsed)) {
        if (parsed.error.code === 'engine_unavailable') throw new EngineUnavailableError();
        throw new EngineApiError({ code: parsed.error.code, status: response.status, message: parsed.error.message, detail: parsed.error.detail });
      }
      if (response.status === 503) throw new EngineUnavailableError();
      throw new EngineApiError({ code: 'internal_error', status: response.status, message: `Olympus engine request failed with HTTP ${response.status}.` });
    }
    return parsed as T;
  }

  return {
    surfaceKind: 'openclaw',
    postVerb: <T>(route: string, body: unknown, signal?: AbortSignal) => requestJson<VerbOutcome<T>>('POST', route, body, signal),
    async health(): Promise<SurfaceHealth> {
      try {
        const res = await requestJson<HealthResponse>('GET', ENGINE_V1_ROUTES.health);
        return { reachable: true, engine_version: res.engine_version, status: res.status };
      } catch (err) {
        if (err instanceof EngineUnavailableError) return { reachable: false, message: ENGINE_UNAVAILABLE_MESSAGE };
        throw err;
      }
    },
    list: (input, turn) => requestJson('POST', ENGINE_V1_ROUTES.verbList, { input, turn: sanitizeTurnFacts(turn) }),
    readWithHandoff: (input, turn, signal) => requestJson('POST', ENGINE_V1_ROUTES.verbRead, { input, turn: sanitizeTurnFacts(turn) }, signal),
    async read(input, turn) {
      const outcome = await requestJson<VerbReadResponse>('POST', ENGINE_V1_ROUTES.verbRead, { input, turn: sanitizeTurnFacts(turn) });
      return outcome.status === 'running' ? outcome : { ...stripDirectSendHandoff(outcome), status: 'done' };
    },
    search: (input, turn) => requestJson('POST', ENGINE_V1_ROUTES.verbSearch, { input, turn: sanitizeTurnFacts(turn) }),
    answer: (input, turn) => requestJson('POST', ENGINE_V1_ROUTES.verbAnswer, { input, turn: sanitizeTurnFacts(turn) }),
    manage: (operation, turn, callId) =>
      requestJson('POST', ENGINE_V1_ROUTES.manage, { operation, turn: sanitizeTurnFacts(turn), ...(callId !== undefined ? { call_id: callId } : {}) }),
    async decideApproval(input) {
      const path = ENGINE_V1_ROUTES.approvalDecide.replace(':approval_id', encodeURIComponent(input.approval_id));
      const res = await requestJson<DecideApprovalResponse>('POST', path, { decision: input.decision, channel: input.channel } satisfies DecideApprovalRequest);
      return { approval_id: res.approval.approval_id, status: res.approval.status };
    },
    async acknowledgeDirectSend(input) {
      const path = ENGINE_V1_ROUTES.deliveryAck.replace(':delivery_id', encodeURIComponent(input.delivery_id));
      const body: DeliveryAckRequest = {
        status: input.status,
        ...(input.error !== undefined ? { error: input.error } : {}),
        ...(input.parts_sent !== undefined ? { parts_sent: input.parts_sent } : {}),
      };
      const res = await requestJson<DeliveryAckResponse>('POST', path, body);
      return { acknowledged: res.acknowledged };
    },
  };
}

/** Uniform async wait loop (R36): retries with `call_id` while `{ status: 'running' }`. */
export async function waitForVerbOutcome<T>(
  invoke: (callId?: string) => Promise<VerbOutcome<T>>,
  options?: { readonly signal?: AbortSignal; readonly maxWaitMs?: number; readonly pollDelayMs?: number },
): Promise<{ readonly status: 'done' } & T> {
  const maxWaitMs = options?.maxWaitMs ?? DEFAULT_LIMITS.ASYNC_CALL_TTL_MS;
  const pollDelayMs = options?.pollDelayMs ?? 0;
  const startedAt = Date.now();
  let callId: string | undefined;

  while (true) {
    if (options?.signal?.aborted) throw options.signal.reason ?? new Error('Olympus call aborted');
    const outcome = await invoke(callId);
    if (outcome.status === 'done') return outcome;
    callId = outcome.call_id;
    if (Date.now() - startedAt >= maxWaitMs) {
      throw new EngineApiError({ code: 'engine_unavailable', status: 504, message: `Olympus call ${callId} did not finish within the wait window.` });
    }
    if (pollDelayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { options?.signal?.removeEventListener('abort', onAbort); resolve(); }, pollDelayMs);
        const onAbort = (): void => { clearTimeout(timer); reject(options?.signal?.reason ?? new Error('Aborted')); };
        options?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}
