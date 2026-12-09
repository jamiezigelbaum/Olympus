// Shared /v1 loopback HTTP client for local surfaces (MCP and CLI; Plan 11.8, R27, freeze review C).
import { readFile } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import type {
  LimitName,
  LimitsResponse,
  ResolvedLimitEntry,
  SurfaceClient,
  SurfaceKind,
  SurfaceManageInput,
  SurfaceManageResult,
  TurnFacts,
  VerbOutcome,
} from '@olympus/memory-core';
import {
  ENGINE_V1_ROUTES,
  type ApiErrorCode,
  type ApiErrorResponse,
  type DecideApprovalRequest,
  type DecideApprovalResponse,
  type HealthResponse,
  type ManageOperation,
  type ManageRequest,
  type ManageResult,
  type VerbReadResponse,
} from '../../engine/api-types.ts';
import {
  ENGINE_DEFAULT_HOST,
  type InstallFacts,
  resolveInstall,
  surfaceTokenPath,
} from '../../install-defaults.ts';

export const ENGINE_DOWN_MESSAGE =
  'Olympus engine is not running or unreachable. ' +
  'Start it with `olympus setup` or check `olympus status`.';

export class EngineUnavailableError extends Error {
  readonly code: ApiErrorCode = 'engine_unavailable';
  constructor(cause?: unknown) {
    super(ENGINE_DOWN_MESSAGE, cause !== undefined ? { cause } : undefined);
    this.name = 'EngineUnavailableError';
  }
}

export class EngineApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly detail?: Readonly<Record<string, unknown>>;

  constructor(opts: {
    readonly code: ApiErrorCode;
    readonly status: number;
    readonly message: string;
    readonly detail?: Readonly<Record<string, unknown>>;
  }) {
    super(opts.message);
    this.name = 'EngineApiError';
    this.code = opts.code;
    this.status = opts.status;
    this.detail = opts.detail;
  }
}

export interface EngineSurfaceClientOptions {
  readonly surfaceKind: SurfaceKind;
  readonly baseUrl?: string;
  readonly dataDir?: string;
  readonly host?: string;
  readonly port?: number;
  readonly token?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface EngineSurfaceClient
  extends SurfaceClient<SurfaceManageInput | ManageOperation, SurfaceManageResult> {
  readonly baseUrl: string;
  manageTyped(
    operation: ManageOperation,
    turn: TurnFacts,
    callId?: string,
  ): Promise<VerbOutcome<ManageResult>>;
}

export type ResolvedSurfaceInstall = ReturnType<typeof resolveInstall>;

export function readInstallFacts(
  platform: string,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): InstallFacts {
  if (platform !== 'darwin' && platform !== 'linux') {
    throw new Error(`Unsupported platform: ${platform}`);
  }
  return { platform, home, env };
}

export function rejectLegacyOlympusDir(dataDir: string, home?: string): void {
  const normalized = resolve(dataDir);
  const rel = home !== undefined ? relative(resolve(home, '.olympus'), normalized) : null;
  if (
    basename(normalized) === '.olympus' ||
    (rel !== null && (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))))
  ) {
    throw new Error(`Legacy data folder "${dataDir}" (~/.olympus) is refused in Olympus 2`);
  }
}

export function resolveSurfaceInstall(
  explicit: { readonly dataDir?: string; readonly port?: number },
  facts?: InstallFacts,
): ResolvedSurfaceInstall {
  if (!facts && explicit.dataDir === undefined) {
    throw new Error('dataDir is required when install facts are not provided');
  }
  const resolved = resolveInstall(explicit, facts ?? { platform: 'linux', home: '/', env: {} });
  rejectLegacyOlympusDir(resolved.dataDir, facts?.home);
  return resolved;
}

export async function readSurfaceToken(tokenPath: string): Promise<string | null> {
  try {
    const raw = (await readFile(tokenPath, 'utf8')).trim();
    return raw.length > 0 ? raw : null;
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

export function findLimitValue(entries: readonly ResolvedLimitEntry[], name: LimitName): number {
  const entry = entries.find((item) => item.name === name);
  if (!entry || !Number.isFinite(entry.value) || entry.value < 0) {
    throw new Error(`Engine limits did not report limit "${name}"`);
  }
  return entry.value;
}

export function sanitizeTurnFacts(t: TurnFacts): TurnFacts {
  return {
    session_id: t.session_id,
    ...(t.turn_id !== undefined ? { turn_id: t.turn_id } : {}),
    session_kind: t.session_kind,
    sender_is_owner: Boolean(t.sender_is_owner),
    ...(t.scheduled_job !== undefined ? { scheduled_job: t.scheduled_job } : {}),
    supports_direct_send: Boolean(t.supports_direct_send),
    approval_channel: t.approval_channel,
  };
}

function normalizeManageOp(op: SurfaceManageInput | ManageOperation): ManageOperation {
  const { params, call_id: _ignored, ...rest } = op as unknown as Record<string, unknown>;
  const extra = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  return { ...rest, ...extra } as unknown as ManageOperation;
}

export function createEngineSurfaceClient(
  options: EngineSurfaceClientOptions,
): EngineSurfaceClient {
  let tokenPath: string | null = null;
  if (options.dataDir !== undefined) {
    if (!isAbsolute(options.dataDir)) {
      throw new Error(`data folder must be an absolute path: ${options.dataDir}`);
    }
    rejectLegacyOlympusDir(options.dataDir);
    tokenPath = surfaceTokenPath(options.dataDir, options.surfaceKind);
  } else if (options.token === undefined) {
    throw new Error('EngineSurfaceClient requires either dataDir or token');
  }

  const baseUrl =
    options.baseUrl !== undefined
      ? options.baseUrl.replace(/\/+$/, '')
      : `http://${options.host ?? ENGINE_DEFAULT_HOST}:${
          resolveInstall(
            { dataDir: options.dataDir ?? '/olympus-unused', port: options.port },
            { platform: 'linux', home: '/', env: {} },
          ).port
        }`;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  async function sendJson<T>(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    token: string | null,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };

    let res: Response;
    try {
      res = await fetchFn(`${baseUrl}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (err) {
      throw new EngineUnavailableError(err);
    }
    if (res.status === 503) {
      throw new EngineUnavailableError();
    }

    const raw = await res.text();
    let parsed: unknown = null;
    if (raw.trim().length > 0) {
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new EngineApiError({
          code: 'internal_error',
          status: res.status,
          message: res.ok ? 'Invalid JSON from engine' : `Engine HTTP ${res.status}`,
        });
      }
    }

    if (!res.ok) {
      const apiErr = parsed as Partial<ApiErrorResponse> | null;
      const err = apiErr?.ok === false ? apiErr.error : undefined;
      if (err?.code === 'engine_unavailable') {
        throw new EngineUnavailableError();
      }
      throw new EngineApiError({
        code: err?.code ?? 'internal_error',
        status: res.status,
        message: err?.message ?? `Engine HTTP ${res.status}`,
        detail: err?.detail,
      });
    }
    return parsed as T;
  }

  async function requestJson<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const token = options.token ?? (tokenPath !== null ? await readSurfaceToken(tokenPath) : null);
    if (!token) {
      // Check reachability before reporting missing bearer so a fresh install gets ENGINE_DOWN_MESSAGE.
      await sendJson<HealthResponse>('GET', ENGINE_V1_ROUTES.health, undefined, null);
      throw new EngineApiError({
        code: 'unauthorized',
        status: 401,
        message: `No bearer token found for ${options.surfaceKind}`,
      });
    }
    return sendJson<T>(method, path, body, token);
  }

  const postVerb = <TOut>(route: string, input: unknown, turn: TurnFacts) =>
    requestJson<VerbOutcome<TOut>>('POST', route, { input, turn: sanitizeTurnFacts(turn) });

  const manageTyped = (operation: ManageOperation, turn: TurnFacts, callId?: string) =>
    requestJson<VerbOutcome<ManageResult>>('POST', ENGINE_V1_ROUTES.manage, {
      operation,
      turn: sanitizeTurnFacts(turn),
      ...(callId !== undefined ? { call_id: callId } : {}),
    } satisfies ManageRequest);

  return {
    surfaceKind: options.surfaceKind,
    baseUrl,
    async health() {
      try {
        const { engine_version, status } = await sendJson<HealthResponse>(
          'GET',
          ENGINE_V1_ROUTES.health,
          undefined,
          null,
        );
        return { reachable: true, engine_version, status };
      } catch (err) {
        if (err instanceof EngineUnavailableError) {
          return { reachable: false, message: ENGINE_DOWN_MESSAGE };
        }
        throw err;
      }
    },
    limits: () => requestJson<LimitsResponse>('GET', ENGINE_V1_ROUTES.limits),
    list: (input, turn) => postVerb(ENGINE_V1_ROUTES.verbList, input, turn),
    async read(input, turn) {
      const out = (await postVerb(ENGINE_V1_ROUTES.verbRead, input, turn)) as VerbReadResponse;
      if (out.status === 'running') {
        return out;
      }
      const { direct_send_handoff: _stripped, ...rest } = out;
      return rest;
    },
    search: (input, turn) => postVerb(ENGINE_V1_ROUTES.verbSearch, input, turn),
    answer: (input, turn) => postVerb(ENGINE_V1_ROUTES.verbAnswer, input, turn),
    manage: async (op, turn, callId) =>
      (await manageTyped(
        normalizeManageOp(op),
        turn,
        callId,
      )) as unknown as VerbOutcome<SurfaceManageResult>,
    manageTyped,
    async decideApproval({ approval_id, decision, channel }) {
      const path = ENGINE_V1_ROUTES.approvalDecide.replace(
        ':approval_id',
        encodeURIComponent(approval_id),
      );
      const { approval } = await requestJson<DecideApprovalResponse>('POST', path, {
        decision,
        channel,
      } satisfies DecideApprovalRequest);
      return { approval_id: approval.approval_id, status: approval.status };
    },
  };
}
