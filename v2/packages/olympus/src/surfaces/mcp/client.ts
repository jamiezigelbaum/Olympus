// Shared /v1 loopback HTTP client for local surfaces (MCP and CLI; Plan 11.8, R27, freeze review C).
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  AnswerInput,
  AnswerResult,
  LimitName,
  ListInput,
  ListResult,
  ReadInput,
  ReadResult,
  ResolvedLimitEntry,
  SearchInput,
  SearchResult,
  SurfaceApprovalDecisionInput,
  SurfaceApprovalDecisionResult,
  SurfaceClient,
  SurfaceHealth,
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
  type IngestRequest,
  type IngestResponse,
  type ManageOperation,
  type ManageRequest,
  type ManageResult,
  type StatusResponse,
  type VerbReadResponse,
} from '../../engine/api-types.ts';

export const DEFAULT_ENGINE_PORT = 41_900; // number-ok: default loopback port when OLYMPUS_PORT unset
const MAX_TCP_PORT = 65_535; // number-ok: TCP port ceiling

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
  readonly port?: number;
  readonly token?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface EngineSurfaceClient
  extends SurfaceClient<SurfaceManageInput | ManageOperation, SurfaceManageResult> {
  readonly baseUrl: string;
  status(): Promise<StatusResponse>;
  ingest(request: IngestRequest): Promise<IngestResponse>;
  manageTyped(
    operation: ManageOperation,
    turn: TurnFacts,
    callId?: string,
  ): Promise<VerbOutcome<ManageResult>>;
}

export function resolveDataDir(explicit?: string): string {
  return explicit ?? process.env.OLYMPUS_DATA_DIR ?? join(homedir(), '.olympus');
}

export function resolveSurfaceTokenPath(dataDir: string, surface: SurfaceKind): string {
  return join(dataDir, 'tokens', `${surface}.token`);
}

export function resolveEnginePort(explicit?: number): number {
  const port =
    explicit !== undefined
      ? explicit
      : process.env.OLYMPUS_PORT
        ? Number(process.env.OLYMPUS_PORT)
        : DEFAULT_ENGINE_PORT;
  if (!Number.isInteger(port) || port < 0 || port > MAX_TCP_PORT) {
    throw new Error(`Invalid engine port: ${String(port)}`);
  }
  return port;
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
    throw new Error(`Engine status did not report limit "${name}"`);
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
  const extra =
    params && typeof params === 'object' && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : {};
  return { ...rest, ...extra } as unknown as ManageOperation;
}

export function createEngineSurfaceClient(
  options: EngineSurfaceClientOptions,
): EngineSurfaceClient {
  const dataDir = resolveDataDir(options.dataDir);
  const baseUrl = (
    options.baseUrl ?? `http://127.0.0.1:${resolveEnginePort(options.port)}`
  ).replace(/\/+$/, '');
  const tokenPath = resolveSurfaceTokenPath(dataDir, options.surfaceKind);
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  async function sendJson<T>(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    token: string | null,
  ): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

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
      if (apiErr?.ok === false && apiErr.error?.code) {
        if (apiErr.error.code === 'engine_unavailable') {
          throw new EngineUnavailableError();
        }
        throw new EngineApiError({
          code: apiErr.error.code,
          status: res.status,
          message: apiErr.error.message,
          detail: apiErr.error.detail,
        });
      }
      throw new EngineApiError({
        code: 'internal_error',
        status: res.status,
        message: `Engine HTTP ${res.status}`,
      });
    }
    return parsed as T;
  }

  async function requestJson<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    requireAuth = true,
  ): Promise<T> {
    const token = options.token !== undefined ? options.token : await readSurfaceToken(tokenPath);
    if (!token && requireAuth) {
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

  const postVerb = <TIn, TOut>(route: string, input: TIn, turn: TurnFacts) =>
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
    async health(): Promise<SurfaceHealth> {
      try {
        const res = await requestJson<HealthResponse>(
          'GET',
          ENGINE_V1_ROUTES.health,
          undefined,
          false,
        );
        return {
          reachable: true,
          engine_version: res.engine_version,
          status: res.status,
        };
      } catch (err) {
        if (err instanceof EngineUnavailableError) {
          return { reachable: false, message: ENGINE_DOWN_MESSAGE };
        }
        throw err;
      }
    },
    status: () => requestJson<StatusResponse>('GET', ENGINE_V1_ROUTES.status),
    list: (input: ListInput, turn: TurnFacts) =>
      postVerb<ListInput, ListResult>(ENGINE_V1_ROUTES.verbList, input, turn),
    async read(input: ReadInput, turn: TurnFacts): Promise<VerbOutcome<ReadResult>> {
      const out = await requestJson<VerbReadResponse>('POST', ENGINE_V1_ROUTES.verbRead, {
        input,
        turn: sanitizeTurnFacts(turn),
      });
      if (out.status === 'running') {
        return out;
      }
      const { direct_send_handoff: _stripped, ...rest } = out;
      return rest;
    },
    search: (input: SearchInput, turn: TurnFacts) =>
      postVerb<SearchInput, SearchResult>(ENGINE_V1_ROUTES.verbSearch, input, turn),
    answer: (input: AnswerInput, turn: TurnFacts) =>
      postVerb<AnswerInput, AnswerResult>(ENGINE_V1_ROUTES.verbAnswer, input, turn),
    manage: async (op, turn, callId) =>
      (await manageTyped(
        normalizeManageOp(op),
        turn,
        callId,
      )) as unknown as VerbOutcome<SurfaceManageResult>,
    manageTyped,
    async decideApproval(
      input: SurfaceApprovalDecisionInput,
    ): Promise<SurfaceApprovalDecisionResult> {
      const path = ENGINE_V1_ROUTES.approvalDecide.replace(
        ':approval_id',
        encodeURIComponent(input.approval_id),
      );
      const res = await requestJson<DecideApprovalResponse>('POST', path, {
        decision: input.decision,
        channel: input.channel,
      } satisfies DecideApprovalRequest);
      return { approval_id: res.approval.approval_id, status: res.approval.status };
    },
    ingest: (request: IngestRequest) =>
      requestJson<IngestResponse>('POST', ENGINE_V1_ROUTES.ingest, request),
  };
}
