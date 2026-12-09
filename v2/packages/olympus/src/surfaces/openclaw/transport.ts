// Shared loopback-only HTTP transport for Olympus /v1 (Plan 11.8, R27).
import type { LimitName, Limits, ResolvedLimitEntry } from '@olympus/memory-core';
import {
  ENGINE_V1_ROUTES,
  type ApiErrorCode,
  type ApiErrorResponse,
  type StatusResponse,
} from '../../engine/api-types.ts';
import {
  ENGINE_DEFAULT_HOST,
  ENGINE_DEFAULT_PORT,
  resolveInstall,
  type InstallFacts,
} from '../../install-defaults.ts';
import type { OpenClawTransportOptions } from './types.ts';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const DIGITS_ONLY_RE = /^[0-9]+$/;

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

const UNAVAILABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOENT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

export const ENGINE_UNAVAILABLE_MESSAGE =
  "Olympus isn't running on this machine. " +
  'Start it with `olympus start` (or check `olympus status`).';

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
  readonly detail?: Readonly<Record<string, unknown>>;

  constructor(params: {
    readonly code: ApiErrorCode;
    readonly status: number;
    readonly message: string;
    readonly detail?: Readonly<Record<string, unknown>>;
  }) {
    super(params.message);
    this.name = 'EngineApiError';
    this.code = params.code;
    this.httpStatus = params.status;
    this.detail = params.detail;
  }
}

function isConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'TypeError') return true;
  const { code, cause } = err as { code?: unknown; cause?: unknown };
  if (typeof code === 'string' && UNAVAILABLE_CODES.has(code)) return true;
  return cause !== undefined && cause !== err && isConnectionError(cause);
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

function isApiErrorBody(value: unknown): value is ApiErrorResponse {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  const err = rec.error as Record<string, unknown> | undefined;
  return rec.ok === false && typeof err?.code === 'string' && typeof err?.message === 'string';
}

export interface TransportCallOptions {
  readonly baseUrl: string;
  readonly fetchFn: typeof fetch;
  readonly bearerToken?: string | (() => string | undefined);
  readonly timeoutMs?: number;
}

export async function transportJson<T>(
  transport: TransportCallOptions,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const safeBase = assertLoopbackBaseUrl(transport.baseUrl);
  const headers: Record<string, string> = { Accept: 'application/json' };
  const rawToken =
    typeof transport.bearerToken === 'function' ? transport.bearerToken() : transport.bearerToken;
  const bearer = rawToken?.trim();
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const signals: AbortSignal[] = [];
  if (signal) signals.push(signal);
  if (transport.timeoutMs && transport.timeoutMs > 0) {
    signals.push(AbortSignal.timeout(transport.timeoutMs));
  }
  const combined =
    signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);

  let response: Response;
  try {
    response = await transport.fetchFn(`${safeBase}${path}`, {
      method,
      headers,
      redirect: 'manual',
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(combined ? { signal: combined } : {}),
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    if (isConnectionError(err)) throw new EngineUnavailableError();
    throw err;
  }

  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    const status = response.status >= 300 && response.status < 400 ? response.status : 0;
    throw new EngineApiError({
      code: 'forbidden',
      status,
      message: 'Olympus engine transport refuses HTTP redirects.',
    });
  }

  const rawText = await response.text();
  let parsed: unknown;
  if (rawText.length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = undefined;
    }
  }

  if (!response.ok) {
    if (isApiErrorBody(parsed)) {
      if (parsed.error.code === 'engine_unavailable') throw new EngineUnavailableError();
      throw new EngineApiError({
        code: parsed.error.code,
        status: response.status,
        message: parsed.error.message,
        detail: parsed.error.detail,
      });
    }
    if (response.status === 503) throw new EngineUnavailableError();
    throw new EngineApiError({
      code: 'internal_error',
      status: response.status,
      message: `Olympus engine request failed with HTTP ${response.status}.`,
    });
  }
  return parsed as T;
}

function parseConfigPort(raw: unknown): number | undefined {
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
  installFacts?: InstallFacts,
): OpenClawTransportOptions {
  const cfg =
    pluginConfig && typeof pluginConfig === 'object' && !Array.isArray(pluginConfig)
      ? (pluginConfig as Record<string, unknown>)
      : {};
  const cfgBase = typeof cfg.baseUrl === 'string' ? cfg.baseUrl.trim() || undefined : undefined;
  const cfgPort = parseConfigPort(cfg.port);
  const cfgToken =
    typeof cfg.bearerToken === 'string' ? cfg.bearerToken.trim() || undefined : undefined;
  let baseUrl = options.baseUrl ?? cfgBase;
  if (baseUrl === undefined && installFacts) {
    const install = resolveInstall(cfgPort !== undefined ? { port: cfgPort } : {}, installFacts);
    baseUrl = `http://${install.host}:${install.port}`;
  } else if (baseUrl === undefined && cfgPort !== undefined) {
    const install = resolveInstall({ port: cfgPort }, { platform: 'linux', home: '/', env: {} });
    baseUrl = `http://${install.host}:${install.port}`;
  }
  const bearerToken = options.bearerToken ?? cfgToken;
  return {
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(bearerToken !== undefined ? { bearerToken } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  };
}

/** Fetches GET /v1/status over the loopback-only transport (used to bootstrap Limits). */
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
