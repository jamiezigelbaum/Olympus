// Shared loopback /v1 HTTP client, turn sanitizer, and unified surface errors (CLI, MCP, OpenClaw).

import type { TurnFacts } from '@olympus/memory-core';
import { EngineApiError } from '../contracts.ts';
import type { ApiErrorCode, ApiErrorResponse } from '../engine/api-types.ts';
import { ENGINE_DEFAULT_HOST, ENGINE_DEFAULT_PORT } from '../install-defaults.ts';

export { EngineApiError };

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const REFUSED_RESERVED_PORT = 28090; // number-ok: reserved v1 tunnel port refused on L5a

export const ENGINE_DOWN_MESSAGE =
  'Olympus engine is not running or unreachable. ' +
  'Start it with `olympus setup` or check `olympus status`.';

export class EngineUnavailableError extends Error {
  readonly code: ApiErrorCode = 'engine_unavailable';
  constructor(cause?: unknown, message = ENGINE_DOWN_MESSAGE) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'EngineUnavailableError';
  }
}

export function assertNotReservedPort(port: number, setting: string): void {
  if (port === REFUSED_RESERVED_PORT) {
    throw new Error(
      `Refused ${setting}: port ${REFUSED_RESERVED_PORT} is reserved and cannot be used for the Olympus 2.0 engine.`,
    );
  }
}

/** Validates and normalises an engine base URL to a strict loopback HTTP origin. */
export function assertLoopbackBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new EngineApiError({
      code: 'forbidden',
      status: 400,
      message: 'Olympus engine baseUrl must be a loopback HTTP URL.',
    });
  }
  const rootPathOnly = parsed.pathname === '/' || parsed.pathname === '';
  if (
    parsed.protocol !== 'http:' ||
    !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    !rootPathOnly
  ) {
    throw new EngineApiError({
      code: 'forbidden',
      status: 400,
      message: 'Olympus engine baseUrl must be a loopback HTTP origin.',
    });
  }
  if (parsed.port.length > 0) {
    assertNotReservedPort(Number(parsed.port), 'baseUrl port');
  }
  return parsed.origin;
}

export function resolveLoopbackBaseUrl(explicit?: string): string {
  if (explicit !== undefined) return assertLoopbackBaseUrl(explicit.trim());
  return assertLoopbackBaseUrl(`http://${ENGINE_DEFAULT_HOST}:${ENGINE_DEFAULT_PORT}`);
}

/** Strips any extra keys so wire requests carry strictly TurnFacts only (freeze review C.1). */
export function sanitizeTurnFacts(turn: TurnFacts): TurnFacts {
  const scheduledJob =
    turn.scheduled_job === undefined
      ? undefined
      : turn.scheduled_job === null
        ? null
        : {
            job_id: turn.scheduled_job.job_id,
            instructions_hash: turn.scheduled_job.instructions_hash,
          };
  return {
    session_id: turn.session_id,
    ...(turn.turn_id !== undefined ? { turn_id: turn.turn_id } : {}),
    session_kind: turn.session_kind,
    sender_is_owner: Boolean(turn.sender_is_owner),
    ...(scheduledJob !== undefined ? { scheduled_job: scheduledJob } : {}),
    supports_direct_send: Boolean(turn.supports_direct_send),
    approval_channel: turn.approval_channel,
  };
}

export interface TransportCallOptions {
  readonly baseUrl: string;
  readonly fetchFn: typeof fetch;
  readonly bearerToken?: string | null | (() => string | undefined);
  readonly timeoutMs?: number;
  readonly fixedMessages?: Readonly<Record<ApiErrorCode, string>>;
  readonly unavailableMessage?: string;
}

function errorCodeFromStatus(status: number): ApiErrorCode {
  switch (status) {
    case 400:
      return 'bad_request';
    case 401:
      return 'unauthorized';
    case 403:
      return 'forbidden';
    case 404:
      return 'not_found';
    case 429:
      return 'rate_limited';
    case 502:
      return 'model_error';
    case 503:
      return 'engine_unavailable';
    default:
      return 'internal_error';
  }
}

function throwFixedError(
  status: number,
  parsed: unknown,
  messages: Readonly<Record<ApiErrorCode, string>>,
  unavailableMessage?: string,
): never {
  const rec =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  const errObj =
    rec?.ok === false && rec.error && typeof rec.error === 'object' && !Array.isArray(rec.error)
      ? (rec.error as Record<string, unknown>)
      : null;
  const rawCode = errObj?.code;
  const code: ApiErrorCode =
    typeof rawCode === 'string' && Object.hasOwn(messages, rawCode)
      ? (rawCode as ApiErrorCode)
      : errorCodeFromStatus(status);
  if (code === 'engine_unavailable') {
    throw new EngineUnavailableError(undefined, unavailableMessage ?? messages.engine_unavailable);
  }
  // bad_request carries safe field/schema validation messages (no user content);
  // preserve them so agents can correct invalid tool arguments on the next turn.
  const rawMessage = typeof errObj?.message === 'string' ? errObj.message.trim() : '';
  const message = code === 'bad_request' && rawMessage.length > 0 ? rawMessage : messages[code];
  throw new EngineApiError({ code, status, message });
}

export async function transportJson<T>(
  call: TransportCallOptions,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const safeBase = assertLoopbackBaseUrl(call.baseUrl);
  const headers: Record<string, string> = { Accept: 'application/json' };
  const rawToken = typeof call.bearerToken === 'function' ? call.bearerToken() : call.bearerToken;
  const bearer = rawToken?.trim();
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const signals: AbortSignal[] = [];
  if (signal) signals.push(signal);
  if (call.timeoutMs && call.timeoutMs > 0) signals.push(AbortSignal.timeout(call.timeoutMs));
  const combined =
    signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);

  let response: Response;
  try {
    response = await call.fetchFn(`${safeBase}${path}`, {
      method,
      headers,
      redirect: 'manual',
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(combined ? { signal: combined } : {}),
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new EngineUnavailableError(err, call.unavailableMessage);
  }

  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    const status = response.status >= 300 && response.status < 400 ? response.status : 0;
    throw new EngineApiError({
      code: 'forbidden',
      status,
      message: 'Olympus engine client refuses HTTP redirects.',
    });
  }
  if (!call.fixedMessages && response.status === 503) {
    throw new EngineUnavailableError(undefined, call.unavailableMessage);
  }

  let rawText: string;
  try {
    rawText = await response.text();
  } catch (err) {
    if (signal?.aborted) throw err;
    if (!response.ok && call.fixedMessages) {
      throwFixedError(response.status, undefined, call.fixedMessages, call.unavailableMessage);
    }
    throw new EngineUnavailableError(err, call.unavailableMessage);
  }

  let parsed: unknown;
  if (rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      if (!call.fixedMessages) {
        throw new EngineApiError({
          code: 'internal_error',
          status: response.status,
          message: response.ok ? 'Invalid JSON from engine' : `Engine HTTP ${response.status}`,
        });
      }
      parsed = undefined;
    }
  }

  if (!response.ok) {
    if (call.fixedMessages) {
      throwFixedError(response.status, parsed, call.fixedMessages, call.unavailableMessage);
    }
    const apiErr = parsed as Partial<ApiErrorResponse> | null;
    const err = apiErr?.ok === false ? apiErr.error : undefined;
    if (err?.code === 'engine_unavailable') {
      throw new EngineUnavailableError(undefined, call.unavailableMessage);
    }
    throw new EngineApiError({
      code: err?.code ?? 'internal_error',
      status: response.status,
      message: err?.message ?? `Engine HTTP ${response.status}`,
      detail: err?.detail,
    });
  }
  if (rawText.length > 0 && parsed === undefined) {
    throw new EngineApiError({
      code: 'internal_error',
      status: response.status,
      message: call.fixedMessages?.internal_error ?? 'Invalid JSON from engine',
    });
  }
  return parsed as T;
}

export interface TransportBinaryResult {
  readonly item_id: string;
  readonly filename: string;
  readonly mime_type: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly secure: boolean;
}

export async function transportBinary(
  call: TransportCallOptions,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<TransportBinaryResult> {
  const safeBase = assertLoopbackBaseUrl(call.baseUrl);
  const headers: Record<string, string> = {};
  const rawToken = typeof call.bearerToken === 'function' ? call.bearerToken() : call.bearerToken;
  const bearer = rawToken?.trim();
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const signals: AbortSignal[] = [];
  if (signal) signals.push(signal);
  if (call.timeoutMs && call.timeoutMs > 0) signals.push(AbortSignal.timeout(call.timeoutMs));
  const combined =
    signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);

  let response: Response;
  try {
    response = await call.fetchFn(`${safeBase}${path}`, {
      method,
      headers,
      redirect: 'manual',
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(combined ? { signal: combined } : {}),
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new EngineUnavailableError(err, call.unavailableMessage);
  }

  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    const status = response.status >= 300 && response.status < 400 ? response.status : 0;
    throw new EngineApiError({
      code: 'forbidden',
      status,
      message: 'Olympus engine client refuses HTTP redirects.',
    });
  }
  if (!call.fixedMessages && response.status === 503) {
    throw new EngineUnavailableError(undefined, call.unavailableMessage);
  }

  if (!response.ok) {
    let parsed: unknown;
    try {
      const rawText = await response.text();
      if (rawText.trim().length > 0) parsed = JSON.parse(rawText);
    } catch {
      parsed = undefined;
    }
    if (call.fixedMessages) {
      throwFixedError(response.status, parsed, call.fixedMessages, call.unavailableMessage);
    }
    const apiErr = parsed as Partial<ApiErrorResponse> | null;
    const err = apiErr?.ok === false ? apiErr.error : undefined;
    if (err?.code === 'engine_unavailable') {
      throw new EngineUnavailableError(undefined, call.unavailableMessage);
    }
    throw new EngineApiError({
      code: err?.code ?? 'internal_error',
      status: response.status,
      message: err?.message ?? `Engine HTTP ${response.status}`,
      detail: err?.detail,
    });
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  const rawName = response.headers.get('x-olympus-filename') ?? '';
  let filename = rawName;
  try {
    filename = rawName ? decodeURIComponent(rawName) : '';
  } catch {
    filename = rawName;
  }
  const item_id = response.headers.get('x-olympus-item-id') ?? '';
  const sha256 = response.headers.get('x-olympus-sha256') ?? '';
  const secure = response.headers.get('x-olympus-secure') === 'true';
  const mime_type =
    response.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream';
  return {
    item_id,
    filename: filename || item_id || 'original.bin',
    mime_type,
    bytes,
    sha256,
    secure,
  };
}
