// Loopback /v1/* HTTP routes, validation, token isolation, and call_id wait registry (Plan 11.8, 11.11, R18, R27, R36, freeze review C/F).
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  DEFAULT_LIMITS, requiresOwnerTapToRaise,
  type ApprovalChannel, type ApprovalDecisionChannel, type LimitName, type Queue,
  type QueueStageCounts, type ResolvedLimits, type SessionKind, type TurnFacts,
  type VerbOutcome, type Verbs,
} from '@olympus/memory-core';
import {
  ENGINE_V1_ROUTES, type ApiErrorCode, type ApiErrorResponse, type DecideApprovalRequest,
  type DeliveryAckRequest, type HealthResponse, type IngestRequest, type ManageOperation,
  type ManageResult, type StatusResponse,
} from './api-types.ts';
import type { EngineDependencies } from './deps.ts';
import { formatSessionCookie, SESSION_COOKIE_NAME, type HttpRequestContext, type HttpResponseSpec } from './http-server.ts';
import { writeFileAtomic, type PolicyStore } from './policy.ts';
import { defaultInspectUnsandboxedShell, runEngineDoctor } from './service-files.ts';
import type { AuthenticatedToken, TokenManager } from './tokens.ts';
import { UnlockError, type UnlockManager } from './unlock.ts';

const VALID_SESSIONS = new Set<SessionKind>(['owner_dm', 'group', 'channel', 'cron', 'subagent', 'acp', 'hook', 'heartbeat', 'local_mcp', 'cli', 'dashboard']);
const VALID_APPROVAL_CH = new Set<ApprovalChannel>(['openclaw_card', 'mcp_elicitation', 'approval_page']);
const VALID_DECISION_CH = new Set<ApprovalDecisionChannel>(['openclaw', 'mcp_elicitation', 'dashboard_touch']);
const VALID_MANAGE_ACT = new Set(['status', 'doctor', 'setup', 'privacy', 'people', 'models', 'undo']);
const FORBIDDEN_TURN = ['surface', 'surface_token_id', 'is_secure_model_agent', 'unlock_session_id'] as const;

interface TrackedCall {
  readonly ownerTokenId: string; readonly promise: Promise<VerbOutcome<unknown>>;
  done: boolean; timedOut: boolean; outcome?: VerbOutcome<unknown>; error?: unknown; finishedAt?: number;
}
export interface CallWaitRegistry {
  runOrPoll<T>(callId: string | undefined, ownerTokenId: string, fn: () => Promise<VerbOutcome<T>>): Promise<VerbOutcome<T>>;
  clear(): void;
}
export function createCallWaitRegistry(getBudgetMs: () => number, getTtlMs: () => number, nowMs: () => number = Date.now): CallWaitRegistry {
  const calls = new Map<string, TrackedCall>();
  return {
    async runOrPoll<T>(callId: string | undefined, ownerTokenId: string, fn: () => Promise<VerbOutcome<T>>): Promise<VerbOutcome<T>> {
      const cutoff = nowMs() - getTtlMs();
      for (const [k, v] of calls) if (v.done && (v.finishedAt ?? 0) < cutoff) calls.delete(k);
      const id = callId?.trim() || `call_${randomUUID()}`;
      let tracked = calls.get(id);
      if (tracked && tracked.ownerTokenId !== ownerTokenId) throw new UnlockError('forbidden', 'call_id belongs to another surface token');
      if (!tracked) {
        const promise = Promise.resolve().then(fn);
        tracked = { ownerTokenId, promise, done: false, timedOut: false };
        calls.set(id, tracked);
        void promise.then(
          (res) => {
            if (res.status === 'running' && !tracked!.timedOut) { calls.delete(id); return; }
            tracked!.done = true; tracked!.outcome = res; tracked!.finishedAt = nowMs();
          },
          (err) => { tracked!.done = true; tracked!.error = err; tracked!.finishedAt = nowMs(); },
        );
      }
      if (tracked.done) { if (tracked.error !== undefined) throw tracked.error; return tracked.outcome as VerbOutcome<T>; }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const race = await Promise.race([
        tracked.promise.then((value) => ({ kind: 'settled' as const, value })),
        new Promise<{ kind: 'timeout' }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: 'timeout' }), Math.max(1, getBudgetMs()));
          if (typeof timer === 'object' && 'unref' in timer) timer.unref();
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (race.kind === 'settled') return race.value as VerbOutcome<T>;
      tracked.timedOut = true;
      return { status: 'running', call_id: id };
    },
    clear: () => calls.clear(),
  };
}

export interface RouteRuntime {
  readonly dataDir: string; readonly engineVersion: string; readonly deps: EngineDependencies;
  readonly verbs: Verbs; readonly queue: Queue | null;
  readonly policy: PolicyStore; readonly tokens: TokenManager; readonly unlock: UnlockManager;
  readonly waiter: CallWaitRegistry; readonly getLimits: () => ResolvedLimits;
  readonly reloadLimits: () => Promise<ResolvedLimits>; readonly getHealth: () => HealthResponse;
  readonly getPort: () => number; readonly isStoreOpen: () => boolean; readonly nowMs: () => number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const okJson = (body: unknown, headers?: Readonly<Record<string, string | readonly string[]>>): HttpResponseSpec => ({ status: 200, body, ...(headers ? { headers } : {}) });

function errorResponse(code: ApiErrorCode, message: string): HttpResponseSpec {
  const body: ApiErrorResponse = { ok: false, error: { code, message } };
  if (code === 'bad_request') return { status: 400, body };
  if (code === 'unauthorized') return { status: 401, body };
  if (code === 'not_found') return { status: 404, body };
  if (code === 'rate_limited') return { status: 429, body };
  if (code === 'engine_unavailable') return { status: 503, body };
  if (code === 'internal_error') return { status: 500, body };
  return { status: 403, body };
}

function validateTurn(raw: unknown, token: AuthenticatedToken): TurnFacts {
  if (!isRecord(raw)) throw new UnlockError('bad_request', 'Missing or invalid turn');
  for (const f of FORBIDDEN_TURN) if (f in raw) throw new UnlockError('bad_request', `Field "${f}" is not allowed in turn`);
  if (typeof raw.session_id !== 'string' || !raw.session_id.trim()) throw new UnlockError('bad_request', 'Invalid turn.session_id');
  if (typeof raw.session_kind !== 'string' || !VALID_SESSIONS.has(raw.session_kind as SessionKind)) throw new UnlockError('bad_request', 'Invalid turn.session_kind');
  if (typeof raw.sender_is_owner !== 'boolean' || typeof raw.supports_direct_send !== 'boolean') throw new UnlockError('bad_request', 'Invalid turn booleans');
  if (typeof raw.approval_channel !== 'string' || !VALID_APPROVAL_CH.has(raw.approval_channel as ApprovalChannel)) throw new UnlockError('bad_request', 'Invalid turn.approval_channel');
  if (raw.turn_id !== undefined && typeof raw.turn_id !== 'string') throw new UnlockError('bad_request', 'Invalid turn.turn_id');
  if (raw.scheduled_job !== undefined && raw.scheduled_job !== null && (!isRecord(raw.scheduled_job) || typeof raw.scheduled_job.job_id !== 'string' || typeof raw.scheduled_job.instructions_hash !== 'string')) {
    throw new UnlockError('bad_request', 'Invalid turn.scheduled_job');
  }
  return {
    session_id: raw.session_id,
    ...(raw.turn_id !== undefined ? { turn_id: raw.turn_id } : {}),
    session_kind: raw.session_kind as SessionKind,
    sender_is_owner: token.record.may_vouch_owner_turn ? raw.sender_is_owner : false,
    ...(raw.scheduled_job !== undefined ? { scheduled_job: raw.scheduled_job as TurnFacts['scheduled_job'] } : {}),
    supports_direct_send: raw.supports_direct_send,
    approval_channel: raw.approval_channel as ApprovalChannel,
  };
}

export function createEngineRouter(rt: RouteRuntime): (req: HttpRequestContext) => Promise<HttpResponseSpec> {
  const requireFreshDashboard = async (cookie: string | null): Promise<void> => {
    const chk = await rt.unlock.checkSession(cookie, true);
    if (!chk.unlocked) throw new UnlockError('unlock_required', 'Dashboard unlock required');
    if (!chk.fresh_touch) throw new UnlockError('fresh_touch_required', 'Fresh touch required');
  };

  const stageActive = (s?: QueueStageCounts): number => (s ? s.pending + s.in_flight + s.retrying : 0);
  const buildStatus = async (): Promise<StatusResponse> => {
    const limits = rt.getLimits();
    const health = rt.getHealth();
    const sources = (await rt.deps.statusCollector?.getSources?.()) ?? [];
    const needs_you = (await rt.deps.statusCollector?.getNeedsYou?.()) ?? [];
    const spending = (await rt.deps.statusCollector?.getSpending?.()) ?? [];
    const qs = rt.queue ? await rt.queue.status() : null;
    const in_progress = {
      extracting: stageActive(qs?.stages.extract),
      judging: stageActive(qs?.stages.judge),
      embedding: stageActive(qs?.stages.embed),
      downloading_models: (await rt.deps.statusCollector?.getDownloadingModels?.()) ?? 0,
      estimated_remaining_ms: (await rt.deps.statusCollector?.getEstimatedRemainingMs?.()) ?? null,
    };
    return {
      engine_version: rt.engineVersion, uptime_ms: health.uptime_ms,
      summary_line: needs_you.length > 0 ? `${needs_you.length} item(s) need you` : 'All sources healthy',
      sources, needs_you, in_progress, spending, models: rt.deps.models.listJobAssignments(), limits: limits.entries,
      ...(limits.unapprovedRaises.length > 0 ? { unapproved_limit_raises: limits.unapprovedRaises } : {}),
    };
  };

  const handleManage = async (op: ManageOperation, auth: AuthenticatedToken, cookie: string | null, caller: ReturnType<EngineDependencies['gate']['buildCallerContext']>, callId?: string): Promise<HttpResponseSpec> => {
    if (op.action === 'status') { const data = await buildStatus(); return okJson({ status: 'done', action: 'status', summary: data.summary_line, data } satisfies VerbOutcome<ManageResult>); }
    if (op.action === 'doctor') {
      const doc = await runEngineDoctor({ readyForReads: rt.getHealth().ready_for_reads, port: rt.getPort(), storeOpen: rt.isStoreOpen(), tokens: await rt.tokens.list(), passkeys: rt.unlock.listPasskeys(), limits: rt.getLimits(), inspectUnsandboxedShell: rt.deps.inspectUnsandboxedShell ?? defaultInspectUnsandboxedShell });
      return okJson({ status: 'done', action: 'doctor', ...doc } satisfies VerbOutcome<ManageResult>);
    }
    if (op.action === 'setup' && op.op === 'open_dashboard_link') {
      const link = rt.unlock.createOneTimeLink('/', false);
      return okJson({ status: 'done', action: 'setup', summary: 'One-time dashboard link created', dashboard_url: `http://localhost:${rt.getPort()}/?link=${encodeURIComponent(link.token)}`, detail: { expires_at: link.expires_at } } satisfies VerbOutcome<ManageResult>);
    }
    if (op.action === 'setup' && op.op === 'set_policy') {
      if (op.secure_send_mode === 'send_it' && rt.policy.get().secure_send_mode === 'ask_me_first' && auth.record.surface === 'dashboard') await requireFreshDashboard(cookie);
      const updated = await rt.policy.update({ ...(op.policy_prompt !== undefined ? { policy_prompt: op.policy_prompt } : {}), ...(op.secure_send_mode !== undefined ? { secure_send_mode: op.secure_send_mode } : {}) });
      return okJson({ status: 'done', action: 'setup', summary: 'Policy updated', detail: { secure_send_mode: updated.secure_send_mode } } satisfies VerbOutcome<ManageResult>);
    }
    if (op.action === 'setup' && op.op === 'set_limit') {
      if (!op.limit_name || !(op.limit_name in DEFAULT_LIMITS) || typeof op.limit_value !== 'number' || !Number.isInteger(op.limit_value) || op.limit_value < 0) return errorResponse('bad_request', 'Invalid limit_name or limit_value');
      const name: LimitName = op.limit_name;
      if (requiresOwnerTapToRaise(name) && op.limit_value > DEFAULT_LIMITS[name]) {
        if (auth.record.surface !== 'dashboard') return errorResponse('approval_required', 'Raising this privacy limit requires an owner tap');
        await requireFreshDashboard(cookie);
        await rt.policy.recordApprovedLimitRaise(name, op.limit_value);
      }
      const next = { ...rt.getLimits().overrides, [name]: op.limit_value };
      await writeFileAtomic(join(rt.dataDir, 'limits.yaml'), `${Object.entries(next).map(([k, v]) => `${k}: ${v}`).join('\n')}\n`);
      await rt.reloadLimits();
      return okJson({ status: 'done', action: 'setup', summary: `Limit ${name} set to ${op.limit_value}` } satisfies VerbOutcome<ManageResult>);
    }
    if (op.action === 'setup' && op.op === 'register_secure_agent') {
      if (auth.record.surface !== 'dashboard') return errorResponse('approval_required', 'Registering a secure-model agent requires a dashboard tap');
      await requireFreshDashboard(cookie);
      if (!op.agent_name?.trim()) return errorResponse('bad_request', 'agent_name is required');
      const issued = await rt.tokens.issue({ surface: 'openclaw', label: op.agent_name.trim(), is_secure_model_agent: true, may_vouch_owner_turn: true, approval_channels: [] });
      return okJson({ status: 'done', action: 'setup', summary: `Registered secure-model agent ${issued.record.label}`, detail: { token_id: issued.record.id, token: issued.token, record: issued.record } } satisfies VerbOutcome<ManageResult>);
    }
    if (op.action === 'setup' && op.op === 'revoke_secure_agent') {
      const targetId = op.account_id ?? op.agent_name;
      if (!targetId) return errorResponse('bad_request', 'Token id is required');
      return (await rt.tokens.revoke(targetId)) ? okJson({ status: 'done', action: 'setup', summary: `Revoked token ${targetId}` } satisfies VerbOutcome<ManageResult>) : errorResponse('not_found', 'Token not found');
    }
    if (!rt.deps.manage) return errorResponse('not_found', `Manage action "${op.action}" not wired`);
    return okJson(await rt.waiter.runOrPoll(callId, auth.record.id, () => rt.deps.manage!.manage(op, caller, callId)));
  };

  return async (req: HttpRequestContext): Promise<HttpResponseSpec> => {
    if (req.method === 'GET' && req.path === ENGINE_V1_ROUTES.health) return okJson(rt.getHealth());
    const authHeader = req.headers.authorization;
    const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : '';
    const auth = bearer ? await rt.tokens.authenticate(bearer) : null;
    if (!auth) return errorResponse('unauthorized', 'Unauthorized');
    if (auth.scope === 'ingest' && req.path !== ENGINE_V1_ROUTES.ingest) return errorResponse('forbidden', 'Token scoped to /v1/ingest only');

    const cookie = req.cookies[SESSION_COOKIE_NAME] ?? null;
    const readJson = async (): Promise<Record<string, unknown>> => {
      let body: unknown;
      try { body = await req.readJsonBody(rt.getLimits().values.EXTRACT_MAX_FILE_BYTES); } catch { throw new UnlockError('bad_request', 'Invalid or oversized JSON body'); }
      if (!isRecord(body)) throw new UnlockError('bad_request', 'JSON body must be an object');
      return body;
    };

    try {
      if (req.method === 'GET' && req.path === ENGINE_V1_ROUTES.status) return okJson(await buildStatus());
      if (req.method === 'POST' && req.path.startsWith('/v1/verbs/')) {
        const body = await readJson();
        if ('unlock_session_id' in body || !isRecord(body.input)) return errorResponse('bad_request', 'Invalid verb request');
        const caller = rt.deps.gate.buildCallerContext(auth.record, validateTurn(body.turn, auth));
        const callId = typeof body.input.call_id === 'string' ? body.input.call_id : undefined;
        const dispatch: Record<string, () => Promise<VerbOutcome<unknown>>> = {
          [ENGINE_V1_ROUTES.verbList]: () => rt.deps.gate.list(rt.verbs, caller, body.input as never),
          [ENGINE_V1_ROUTES.verbRead]: () => rt.deps.gate.read(rt.verbs, caller, body.input as never),
          [ENGINE_V1_ROUTES.verbSearch]: () => rt.deps.gate.search(rt.verbs, caller, body.input as never),
          [ENGINE_V1_ROUTES.verbAnswer]: () => rt.deps.gate.answer(rt.verbs, caller, body.input as never),
        };
        const runner = dispatch[req.path];
        return runner ? okJson(await rt.waiter.runOrPoll(callId, auth.record.id, runner)) : errorResponse('not_found', 'Unknown verb route');
      }
      if (req.method === 'POST' && req.path === ENGINE_V1_ROUTES.manage) {
        const body = await readJson();
        if (!isRecord(body.operation) || typeof body.operation.action !== 'string' || !VALID_MANAGE_ACT.has(body.operation.action)) return errorResponse('bad_request', 'Invalid manage operation');
        const caller = rt.deps.gate.buildCallerContext(auth.record, validateTurn(body.turn, auth));
        return await handleManage(body.operation as unknown as ManageOperation, auth, cookie, caller, typeof body.call_id === 'string' ? body.call_id : undefined);
      }
      if (req.method === 'GET' && req.path === ENGINE_V1_ROUTES.approvals) return okJson({ approvals: await rt.deps.gate.listApprovals() });
      const decideM = /^\/v1\/approvals\/([^/]+)\/decide$/.exec(req.path);
      if (req.method === 'POST' && decideM) {
        const body = await readJson();
        if ('unlock_session_id' in body) return errorResponse('bad_request', 'Unlock session must travel via cookie only');
        if ((body.decision !== 'approve' && body.decision !== 'deny') || typeof body.channel !== 'string' || !VALID_DECISION_CH.has(body.channel as ApprovalDecisionChannel)) return errorResponse('bad_request', 'Invalid approval decision');
        const reqBody = body as unknown as DecideApprovalRequest;
        if (!auth.record.approval_channels.includes(reqBody.channel)) return errorResponse('forbidden', `Token does not hold approval channel "${reqBody.channel}"`);
        if (reqBody.channel === 'dashboard_touch') {
          const chk = await rt.unlock.checkSession(cookie, true);
          if (!chk.unlocked) return errorResponse('unlock_required', 'Dashboard unlock required');
          if (reqBody.decision === 'approve' && !chk.fresh_touch) return errorResponse('fresh_touch_required', 'Fresh touch required to approve');
        }
        return okJson({ approval: await rt.deps.gate.decideApproval(decodeURIComponent(decideM[1]!), reqBody.decision, reqBody.channel, auth.record) });
      }
      const approvalM = /^\/v1\/approvals\/([^/]+)$/.exec(req.path);
      if (req.method === 'GET' && approvalM) {
        const approval = await rt.deps.gate.getApproval(decodeURIComponent(approvalM[1]!));
        return approval ? okJson({ approval }) : errorResponse('not_found', 'Approval not found');
      }
      const deliveryM = /^\/v1\/delivery\/([^/]+)\/ack$/.exec(req.path);
      if (req.method === 'POST' && deliveryM) {
        const body = await readJson();
        if (body.status !== 'sent' && body.status !== 'failed') return errorResponse('bad_request', 'Invalid delivery ack');
        return okJson(await rt.deps.gate.acknowledgeDelivery(decodeURIComponent(deliveryM[1]!), body as unknown as DeliveryAckRequest, auth.record));
      }
      if (req.method === 'POST' && req.path === ENGINE_V1_ROUTES.ingest) {
        if (!rt.deps.ingest) return errorResponse('not_found', 'Ingest handler not wired');
        const body = await readJson();
        if (typeof body.account_id !== 'string' || typeof body.source !== 'string' || typeof body.part !== 'string' || !isRecord(body.batch) || !Array.isArray(body.batch.items)) return errorResponse('bad_request', 'Invalid ingest request');
        if (body.batch.items.length > rt.getLimits().values.PUSH_BATCH_MAX_ITEMS) return errorResponse('bad_request', 'Ingest batch exceeds PUSH_BATCH_MAX_ITEMS');
        if (auth.ingest_source && auth.ingest_source !== body.source) return errorResponse('forbidden', 'Ingest token scoped to different source');
        return okJson(await rt.deps.ingest.ingest(body as unknown as IngestRequest, auth.record));
      }
      if (req.path.startsWith('/v1/unlock/')) {
        if (req.method === 'GET' && req.path === ENGINE_V1_ROUTES.unlockStatus) {
          if (auth.record.surface !== 'dashboard' && auth.record.surface !== 'cli') return errorResponse('forbidden', 'Unlock status is dashboard/CLI only');
          return okJson(await rt.unlock.getStatus(cookie));
        }
        if (auth.record.surface !== 'dashboard') return errorResponse('forbidden', 'Unlock mutations are dashboard-token only');
        const maxAgeSec = rt.getLimits().values.DASHBOARD_SESSION_TTL_MS / 1000;
        const isHttps = req.headers['x-forwarded-proto'] === 'https';
        if (req.method === 'POST' && req.path === ENGINE_V1_ROUTES.unlockChallenge) {
          const body = await readJson();
          if ('rp_id' in body) return errorResponse('bad_request', 'rp_id cannot be supplied by caller');
          if ((body.purpose !== 'register' && body.purpose !== 'authenticate' && body.purpose !== 'fresh_touch') || typeof body.origin !== 'string') return errorResponse('bad_request', 'Invalid challenge request');
          return okJson(await rt.unlock.createChallenge({ purpose: body.purpose, origin: body.origin, label: typeof body.label === 'string' ? body.label : undefined, sessionCookie: cookie }));
        }
        if (req.method === 'POST' && req.path === ENGINE_V1_ROUTES.unlockVerifyPasskey) {
          const body = await readJson();
          if (typeof body.challenge_id !== 'string' || typeof body.response_json !== 'string') return errorResponse('bad_request', 'Invalid verify-passkey payload');
          const res = await rt.unlock.verifyPasskey({ challenge_id: body.challenge_id, response_json: body.response_json, label: typeof body.label === 'string' ? body.label : undefined, sessionCookie: cookie });
          return okJson(res.session, { 'Set-Cookie': formatSessionCookie(res.sessionCookie, maxAgeSec, isHttps) });
        }
        if (req.method === 'POST' && req.path === ENGINE_V1_ROUTES.unlockVerifyPhrase) {
          const body = await readJson();
          if ((body.purpose !== 'setup' && body.purpose !== 'authenticate' && body.purpose !== 'fresh_touch') || typeof body.phrase !== 'string') return errorResponse('bad_request', 'Invalid verify-phrase payload');
          const res = await rt.unlock.verifyPhrase({ purpose: body.purpose, phrase: body.phrase, sessionCookie: cookie });
          return okJson(res.session, { 'Set-Cookie': formatSessionCookie(res.sessionCookie, maxAgeSec, isHttps) });
        }
        if (req.method === 'POST' && req.path === ENGINE_V1_ROUTES.unlockRedeemLink) {
          const body = await readJson();
          if (typeof body.token !== 'string' || !body.token.trim()) return errorResponse('bad_request', 'Missing link token');
          return okJson(await rt.unlock.redeemOneTimeLink(body.token, cookie));
        }
        if (req.method === 'POST' && req.path === ENGINE_V1_ROUTES.unlockRevoke) {
          const body = await readJson();
          return okJson({ revoked: await rt.unlock.revokeSession(cookie, body.all === true) }, { 'Set-Cookie': formatSessionCookie('', 0) });
        }
        return errorResponse('not_found', 'Unknown unlock route');
      }
      return errorResponse('not_found', 'Not found');
    } catch (err) {
      if (err instanceof UnlockError) return errorResponse(err.code, err.message);
      return errorResponse('internal_error', err instanceof Error ? err.message : 'Internal error');
    }
  };
}
