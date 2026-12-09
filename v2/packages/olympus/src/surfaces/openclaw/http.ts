// Shared loopback-only HTTP client for Olympus /v1 (Plan 11.8, R27).
import type { LimitName, Limits, ResolvedLimitEntry } from '@olympus/memory-core';
import {
  ENGINE_V1_ROUTES,
  type ApiErrorCode,
  type StatusResponse,
} from '../../engine/api-types.ts';
import { ENGINE_DEFAULT_HOST, ENGINE_DEFAULT_PORT, ENV_PORT } from '../../install-defaults.ts';
import type { OpenClawTransportOptions } from './types.ts';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const DIGITS_ONLY_RE = /^[0-9]+$/;
const REFUSED_RESERVED_PORT = 28090; // number-ok: reserved v1 tunnel port refused on L5a

const REQUIRED_SURFACE_LIMITS: readonly LimitName[] = [
  'SURFACE_WAIT_BUDGET_MS',
  'MODEL_CONNECT_TIMEOUT_MS',
  'ASYNC_CALL_TTL_MS',
  'OPENCLAW_APPROVAL_CARD_WAIT_MS',
  'LIST_DEFAULT_LIMIT',
  'LIST_MAX_LIMIT',
  'READ_MAX_ITEMS',
  'READ_DEFAULT_WINDOW_MESSAGES',
  'READ_MAX_WINDOW_MESSAGES',
  'SEARCH_DEFAULT_LIMIT',
  'SEARCH_MAX_LIMIT',
];

export const ENGINE_UNAVAILABLE_MESSAGE =
  "Olympus isn't running on this machine. " +
  'Start it with `olympus start` (or check `olympus status`).';

export const REFUSAL_MESSAGES: Readonly<Record<ApiErrorCode, string>> = {
  bad_request: 'The Olympus engine rejected this request as invalid.',
  unauthorized:
    'The Olympus engine refused this surface token. Check that Olympus and OpenClaw are paired.',
  forbidden: 'The Olympus engine refused this request.',
  unlock_required: 'Olympus is locked. The owner needs to unlock Olympus before continuing.',
  fresh_touch_required: 'Olympus requires a fresh owner touch in the dashboard before continuing.',
  approval_required: 'Owner approval is required before Olympus can continue.',
  spending_cap_reached: 'Olympus reached its spending cap for this request.',
  not_found: 'The requested Olympus item or route was not found.',
  rate_limited: 'The Olympus engine is rate limiting requests. Try again shortly.',
  engine_unavailable: ENGINE_UNAVAILABLE_MESSAGE,
  internal_error: 'The Olympus engine encountered an internal error.',
};

export type ApprovalDecisionAction = 'approve' | 'deny';
export type ApprovalDecisionFailureKind = ApiErrorCode | 'unconfirmed_decision';

const DECISION_FAILURE_MESSAGES: Readonly<Record<ApprovalDecisionFailureKind, string>> = {
  ...REFUSAL_MESSAGES,
  unconfirmed_decision: 'The Olympus engine did not confirm the requested approval state.',
};

export interface FailedApprovalDecision {
  readonly decision: ApprovalDecisionAction;
  readonly kind: ApprovalDecisionFailureKind;
}

const DECISION_NOUN: Readonly<Record<ApprovalDecisionAction, string>> = {
  approve: 'approval',
  deny: 'denial',
};

export class UnconfirmedDecisionError extends Error {
  readonly code = 'unconfirmed_decision' as const;
  constructor(message = DECISION_FAILURE_MESSAGES.unconfirmed_decision) {
    super(message);
    this.name = 'UnconfirmedDecisionError';
  }
}

export function classifyRefusalKind(err: unknown): ApprovalDecisionFailureKind {
  if (err instanceof UnconfirmedDecisionError) return 'unconfirmed_decision';
  if (err instanceof EngineUnavailableError) return 'engine_unavailable';
  if (err instanceof EngineApiError) return err.code;
  return 'internal_error';
}

export function formatDecisionFailureNotice(failure: FailedApprovalDecision): string {
  return (
    `The owner's ${DECISION_NOUN[failure.decision]} decision was not recorded by Olympus; ` +
    `the item is still waiting under Needs you. ${DECISION_FAILURE_MESSAGES[failure.kind]}`
  );
}

export class EngineUnavailableError extends Error {
  readonly code = 'engine_unavailable' as const;
  constructor(message = ENGINE_UNAVAILABLE_MESSAGE) {
    super(message);
    this.name = 'EngineUnavailableError';
  }
}

export class EngineApiError extends Error {
  readonly code: ApiErrorCode;
  readonly httpStatus: number;

  constructor(params: {
    readonly code: ApiErrorCode;
    readonly status: number;
    readonly message: string;
  }) {
    super(params.message);
    this.name = 'EngineApiError';
    this.code = params.code;
    this.httpStatus = params.status;
  }
}

function assertNotReservedPort(port: number, setting: string): void {
  if (port === REFUSED_RESERVED_PORT) {
    throw new Error(
      `Refused ${setting}: port ${REFUSED_RESERVED_PORT} is reserved and cannot be used for the Olympus 2.0 engine.`,
    );
  }
}

/** Validates and normalises an engine base URL to a strict loopback HTTP origin (R27). */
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

/** Builds a frozen Limits object from StatusResponse.limits without touching DEFAULT_LIMITS. */
export function limitsFromStatusEntries(entries: readonly ResolvedLimitEntry[]): Limits {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('Engine status response is missing limits.');
  }
  const record: Record<string, number> = {};
  for (const entry of entries) {
    if (
      !entry ||
      typeof entry.name !== 'string' ||
      !Number.isInteger(entry.value) ||
      entry.value < 0
    ) {
      throw new Error('Engine status response contains an invalid limit entry.');
    }
    record[entry.name] = entry.value;
  }
  for (const name of REQUIRED_SURFACE_LIMITS) {
    if (!(name in record)) {
      throw new Error(`Engine status response is missing required limit "${name}".`);
    }
  }
  return Object.freeze(record) as Limits;
}

function refusalKindFromStatus(status: number): ApiErrorCode {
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
    case 503:
      return 'engine_unavailable';
    default:
      return 'internal_error';
  }
}

function extractKnownErrorCode(parsed: unknown): ApiErrorCode | undefined {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const rec = parsed as Record<string, unknown>;
  if (rec.ok !== false) return undefined;
  const err = rec.error;
  if (!err || typeof err !== 'object' || Array.isArray(err)) return undefined;
  const code = (err as Record<string, unknown>).code;
  if (typeof code === 'string' && Object.hasOwn(REFUSAL_MESSAGES, code)) {
    return code as ApiErrorCode;
  }
  return undefined;
}

function refusalError(status: number, parsed: unknown): EngineUnavailableError | EngineApiError {
  const code = extractKnownErrorCode(parsed) ?? refusalKindFromStatus(status);
  if (code === 'engine_unavailable') return new EngineUnavailableError();
  return new EngineApiError({
    code,
    status,
    message: REFUSAL_MESSAGES[code],
  });
}

export interface TransportCallOptions {
  readonly baseUrl: string;
  readonly fetchFn: typeof fetch;
  readonly bearerToken?: string | (() => string | undefined);
  readonly timeoutMs?: number;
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
  if (call.timeoutMs && call.timeoutMs > 0) {
    signals.push(AbortSignal.timeout(call.timeoutMs));
  }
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
    throw new EngineUnavailableError();
  }

  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    const status = response.status >= 300 && response.status < 400 ? response.status : 0;
    throw new EngineApiError({
      code: 'forbidden',
      status,
      message: 'Olympus engine client refuses HTTP redirects.',
    });
  }

  let rawText: string;
  try {
    rawText = await response.text();
  } catch (err) {
    if (signal?.aborted) throw err;
    if (!response.ok) throw refusalError(response.status, undefined);
    throw new EngineUnavailableError();
  }

  let parsed: unknown;
  if (rawText.length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = undefined;
    }
  }

  if (!response.ok) {
    throw refusalError(response.status, parsed);
  }
  if (rawText.length > 0 && parsed === undefined) {
    throw new EngineApiError({
      code: 'internal_error',
      status: response.status,
      message: REFUSAL_MESSAGES.internal_error,
    });
  }
  return parsed as T;
}

export interface ResolvedInstallEndpoint {
  readonly host: string;
  readonly port: number;
}

export function parseConfigPort(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return DIGITS_ONLY_RE.test(trimmed) ? Number(trimmed) : Number.NaN;
  }
  return Number.NaN;
}

export function resolveTransportOptions(
  options: OpenClawTransportOptions,
  pluginConfig: unknown,
  install?: ResolvedInstallEndpoint,
): OpenClawTransportOptions {
  const cfg =
    pluginConfig && typeof pluginConfig === 'object' && !Array.isArray(pluginConfig)
      ? (pluginConfig as Record<string, unknown>)
      : {};
  const cfgBase = typeof cfg.baseUrl === 'string' ? cfg.baseUrl.trim() || undefined : undefined;
  const cfgPort = parseConfigPort(cfg.port);
  if (cfgPort !== undefined) {
    assertNotReservedPort(cfgPort, 'pluginConfig.port');
  }
  const cfgToken =
    typeof cfg.bearerToken === 'string' ? cfg.bearerToken.trim() || undefined : undefined;
  let baseUrl = options.baseUrl ?? cfgBase;
  if (baseUrl === undefined && install) {
    assertNotReservedPort(install.port, cfgPort !== undefined ? 'pluginConfig.port' : ENV_PORT);
    baseUrl = `http://${install.host}:${install.port}`;
  }
  if (baseUrl !== undefined) {
    baseUrl = assertLoopbackBaseUrl(baseUrl);
  }
  const bearerToken = options.bearerToken ?? cfgToken;
  return {
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(bearerToken !== undefined ? { bearerToken } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  };
}

/** Fetches GET /v1/status over the loopback-only HTTP client (used to bootstrap Limits). */
export function fetchEngineStatus(
  options: OpenClawTransportOptions = {},
  signal?: AbortSignal,
): Promise<StatusResponse> {
  return transportJson<StatusResponse>(
    {
      baseUrl: resolveLoopbackBaseUrl(options.baseUrl),
      fetchFn: options.fetchImpl ?? globalThis.fetch,
      bearerToken: options.bearerToken,
    },
    'GET',
    ENGINE_V1_ROUTES.status,
    undefined,
    signal,
  );
}
