// Loopback /v1/* HTTP routes, boundary validation, token isolation, and single gate authorization
// (Plan 11.8, 11.11, R18, R27, R36, freeze review C/F, Round 2 #1/#2/#5/#9, Amendment 8).
import { join } from 'node:path';
import type {
  ModelRouter,
  Queue,
  QueueStageCounts,
  ResolvedLimits,
  VerbOutcome,
  Verbs,
} from '@olympus/memory-core';
import {
  ENGINE_V1_ROUTES,
  type ApiErrorCode,
  type ApiErrorResponse,
  type HealthResponse,
  type ManageOperation,
  type ManageResult,
  type StatusResponse,
} from './api-types.ts';
import type { EngineDependencies, ManageGateContext } from './deps.ts';
import {
  formatSessionCookie,
  SESSION_COOKIE_NAME,
  type HttpRequestContext,
  type HttpResponseSpec,
} from './http-server.ts';
import { writeFileAtomic, type PolicyStore } from './policy.ts';
import { defaultInspectUnsandboxedShell, runEngineDoctor } from './service-files.ts';
import type { AuthenticatedToken, TokenManager } from './tokens.ts';
import { UnlockError, type UnlockManager, type UnlockSessionCheck } from './unlock.ts';
import {
  decodePathParam,
  isRecord,
  validateAnswerInput,
  validateDecideApproval,
  validateDeliveryAck,
  validateIngestRequest,
  validateListInput,
  validateManageOperation,
  validateReadInput,
  validateRedeemOneTimeLink,
  validateSearchInput,
  validateTurn,
  validateUnlockChallenge,
  validateUnlockRevoke,
  validateUnlockVerifyPasskey,
  validateUnlockVerifyPhrase,
} from './validate.ts';

export interface RouteRuntime {
  readonly dataDir: string;
  readonly engineVersion: string;
  readonly deps: EngineDependencies;
  readonly models: ModelRouter;
  readonly verbs: Verbs;
  readonly queue: Queue | null;
  readonly policy: PolicyStore;
  readonly tokens: TokenManager;
  readonly unlock: UnlockManager;
  readonly getLimits: () => ResolvedLimits;
  readonly reloadLimits: () => Promise<ResolvedLimits>;
  readonly getHealth: () => HealthResponse;
  readonly getPort: () => number;
  readonly isStoreOpen: () => boolean;
  readonly nowMs: () => number;
}

const okJson = (
  body: unknown,
  headers?: Readonly<Record<string, string | readonly string[]>>,
): HttpResponseSpec => ({
  status: 200,
  body,
  ...(headers ? { headers } : {}),
});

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

function bearerFrom(header: string | undefined): string {
  return header?.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
}

export function createEngineRouter(
  rt: RouteRuntime,
): (req: HttpRequestContext) => Promise<HttpResponseSpec> {
  const stageActive = (s?: QueueStageCounts): number =>
    s ? s.pending + s.in_flight + s.retrying : 0;

  const cookieRefreshHeaders = (
    cookie: string | null,
    renewed: boolean,
    isHttps: boolean,
  ): Readonly<Record<string, string>> | undefined => {
    if (!renewed || !cookie) return undefined;
    const maxAgeSec = rt.getLimits().values.DASHBOARD_SESSION_TTL_MS / 1000;
    return { 'Set-Cookie': formatSessionCookie(cookie, maxAgeSec, isHttps) };
  };

  const assertFreshDashboard = (chk: UnlockSessionCheck): void => {
    if (!chk.unlocked) throw new UnlockError('unlock_required', 'Dashboard unlock required');
    if (!chk.fresh_touch) throw new UnlockError('fresh_touch_required', 'Fresh touch required');
  };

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
      engine_version: rt.engineVersion,
      uptime_ms: health.uptime_ms,
      summary_line: needs_you.length > 0 ? `${needs_you.length} item(s) need you` : 'All sources healthy',
      sources,
      needs_you,
      in_progress,
      spending,
      models: rt.models.listJobAssignments(),
      limits: limits.entries,
      ...(limits.unapprovedRaises.length > 0
        ? { unapproved_limit_raises: limits.unapprovedRaises }
        : {}),
    };
  };

  const executeManage = async (
    op: ManageOperation,
    auth: AuthenticatedToken,
    dashCheck: UnlockSessionCheck,
    caller: ReturnType<EngineDependencies['gate']['buildCallerContext']>,
    callId?: string,
  ): Promise<VerbOutcome<ManageResult>> => {
    if (op.action === 'status') {
      const data = await buildStatus();
      return { status: 'done', action: 'status', summary: data.summary_line, data };
    }
    if (op.action === 'doctor') {
      const doc = await runEngineDoctor({
        readyForReads: rt.getHealth().ready_for_reads,
        port: rt.getPort(),
        storeOpen: rt.isStoreOpen(),
        tokens: await rt.tokens.list(),
        passkeys: rt.unlock.listPasskeys(),
        limits: rt.getLimits(),
        inspectUnsandboxedShell: rt.deps.inspectUnsandboxedShell ?? defaultInspectUnsandboxedShell,
      });
      return { status: 'done', action: 'doctor', ...doc };
    }
    if (op.action === 'setup' && op.op === 'open_dashboard_link') {
      const link = rt.unlock.createOneTimeLink('/', false);
      const dashboard_url = `http://localhost:${rt.getPort()}/?link=${encodeURIComponent(link.token)}`;
      return {
        status: 'done',
        action: 'setup',
        summary: 'One-time dashboard link created',
        dashboard_url,
        detail: { expires_at: link.expires_at },
      };
    }
    if (op.action === 'setup' && op.op === 'set_policy') {
      if (
        op.secure_send_mode === 'send_it' &&
        rt.policy.get().secure_send_mode === 'ask_me_first' &&
        auth.record.surface === 'dashboard'
      ) {
        assertFreshDashboard(dashCheck);
      }
      const updated = await rt.policy.update({
        ...(op.policy_prompt !== undefined ? { policy_prompt: op.policy_prompt } : {}),
        ...(op.secure_send_mode !== undefined ? { secure_send_mode: op.secure_send_mode } : {}),
      });
      return {
        status: 'done',
        action: 'setup',
        summary: 'Policy updated',
        detail: { secure_send_mode: updated.secure_send_mode },
      };
    }
    if (op.action === 'setup' && op.op === 'set_limit') {
      const entry = op.limit_name
        ? rt.getLimits().entries.find((e) => e.name === op.limit_name)
        : undefined;
      if (
        !entry ||
        typeof op.limit_value !== 'number' ||
        !Number.isInteger(op.limit_value) ||
        op.limit_value < 0
      ) {
        throw new UnlockError('bad_request', 'Invalid limit_name or limit_value');
      }
      if (entry.requiresOwnerTapToRaise && op.limit_value > entry.defaultValue) {
        if (auth.record.surface !== 'dashboard') {
          throw new UnlockError('approval_required', 'Raising this privacy limit requires an owner tap');
        }
        assertFreshDashboard(dashCheck);
        await rt.policy.recordApprovedLimitRaise(entry.name, op.limit_value);
      }
      const next = { ...rt.getLimits().overrides, [entry.name]: op.limit_value };
      const yamlBody = `${Object.entries(next).map(([k, v]) => `${k}: ${v}`).join('\n')}\n`;
      await writeFileAtomic(join(rt.dataDir, 'limits.yaml'), yamlBody);
      await rt.reloadLimits();
      return {
        status: 'done',
        action: 'setup',
        summary: `Limit ${entry.name} set to ${op.limit_value}`,
      };
    }
    if (op.action === 'setup' && op.op === 'register_secure_agent') {
      if (auth.record.surface !== 'dashboard') {
        throw new UnlockError('approval_required', 'Registering a secure-model agent requires a dashboard tap');
      }
      assertFreshDashboard(dashCheck);
      const name = op.agent_name?.trim();
      if (!name) throw new UnlockError('bad_request', 'agent_name is required');
      const issued = await rt.tokens.issue({
        surface: 'openclaw',
        label: name,
        is_secure_model_agent: true,
        may_vouch_owner_turn: true,
        approval_channels: [],
      });
      return {
        status: 'done',
        action: 'setup',
        summary: `Registered secure-model agent ${issued.record.label}`,
        detail: { token_id: issued.record.id, token: issued.token, record: issued.record },
      };
    }
    if (op.action === 'setup' && op.op === 'revoke_secure_agent') {
      const targetId = op.account_id ?? op.agent_name;
      if (!targetId) throw new UnlockError('bad_request', 'Token id is required');
      const revoked = await rt.tokens.revoke(targetId);
      if (!revoked) throw new UnlockError('not_found', 'Token not found');
      return { status: 'done', action: 'setup', summary: `Revoked token ${targetId}` };
    }
    if (!rt.deps.manage) {
      throw new UnlockError('not_found', `Manage action "${op.action}" not wired`);
    }
    return rt.deps.manage.manage(op, caller, callId);
  };

  return async (req: HttpRequestContext): Promise<HttpResponseSpec> => {
    const bearer = bearerFrom(req.headers.authorization);
    if (req.method === 'GET' && req.path === ENGINE_V1_ROUTES.health) {
      const healthAuth = bearer ? await rt.tokens.authenticate(bearer) : null;
      const health = rt.getHealth();
      return healthAuth ? okJson(health) : okJson({ status: health.status });
    }
    const auth = bearer ? await rt.tokens.authenticate(bearer) : null;
    if (!auth) return errorResponse('unauthorized', 'Unauthorized');
    if (auth.scope === 'ingest' && req.path !== ENGINE_V1_ROUTES.ingest) {
      return errorResponse('forbidden', 'Token scoped to /v1/ingest only');
    }

    const cookie = req.cookies[SESSION_COOKIE_NAME] ?? null;
    const isHttps = req.headers['x-forwarded-proto'] === 'https';
    const maxAgeSec = rt.getLimits().values.DASHBOARD_SESSION_TTL_MS / 1000;

    const readJson = async (): Promise<Record<string, unknown>> => {
      let body: unknown;
      try {
        body = await req.readJsonBody(rt.getLimits().values.EXTRACT_MAX_FILE_BYTES);
      } catch {
        throw new UnlockError('bad_request', 'Invalid or oversized JSON body');
      }
      if (!isRecord(body)) throw new UnlockError('bad_request', 'JSON body must be an object');
      return body;
    };

    try {
      if (req.method === 'GET' && req.path === ENGINE_V1_ROUTES.status) {
        return okJson(await buildStatus());
      }
      if (req.method === 'POST' && req.path.startsWith('/v1/verbs/')) {
        const body = await readJson();
        if ('unlock_session_id' in body) {
          return errorResponse('bad_request', 'Unlock session must travel via cookie only');
        }
        const turn = validateTurn(body.turn, auth);
        if (req.path === ENGINE_V1_ROUTES.verbList) {
          const input = validateListInput(body.input);
          const caller = rt.deps.gate.buildCallerContext(auth.record, turn);
          return okJson(await rt.deps.gate.list(rt.verbs, caller, input));
        }
        if (req.path === ENGINE_V1_ROUTES.verbRead) {
          const input = validateReadInput(body.input);
          const caller = rt.deps.gate.buildCallerContext(auth.record, turn);
          return okJson(await rt.deps.gate.read(rt.verbs, caller, input));
        }
        if (req.path === ENGINE_V1_ROUTES.verbSearch) {
          const input = validateSearchInput(body.input);
          const caller = rt.deps.gate.buildCallerContext(auth.record, turn);
          return okJson(await rt.deps.gate.search(rt.verbs, caller, input));
        }
        if (req.path === ENGINE_V1_ROUTES.verbAnswer) {
          const input = validateAnswerInput(body.input);
          const caller = rt.deps.gate.buildCallerContext(auth.record, turn);
          return okJson(await rt.deps.gate.answer(rt.verbs, caller, input));
        }
        return errorResponse('not_found', 'Unknown verb route');
      }
      if (req.method === 'POST' && req.path === ENGINE_V1_ROUTES.manage) {
        const body = await readJson();
        if ('unlock_session_id' in body) {
          return errorResponse('bad_request', 'Unlock session must travel via cookie only');
        }
        if (body.call_id !== undefined && typeof body.call_id !== 'string') {
          return errorResponse('bad_request', 'Invalid call_id');
        }
        const op = validateManageOperation(body.operation);
        const turn = validateTurn(body.turn, auth);
        const caller = rt.deps.gate.buildCallerContext(auth.record, turn);
        const dashCheck: UnlockSessionCheck =
          auth.record.surface === 'dashboard'
            ? await rt.unlock.checkSession(cookie, true)
            : { unlocked: false, fresh_touch: false, session: null, renewed: false };
        const gateContext: ManageGateContext = {
          currentSecureSendMode: rt.policy.get().secure_send_mode,
          dashboardUnlocked: dashCheck.unlocked,
          dashboardFreshTouch: dashCheck.fresh_touch,
        };
        const outcome = await rt.deps.gate.manage(
          caller,
          op,
          () => executeManage(op, auth, dashCheck, caller, body.call_id as string | undefined),
          gateContext,
        );
        return okJson(outcome, cookieRefreshHeaders(cookie, dashCheck.renewed, isHttps));
      }
      if (req.method === 'GET' && req.path === ENGINE_V1_ROUTES.approvals) {
        return okJson({ approvals: await rt.deps.gate.listApprovals() });
      }
      const decideM = /^\/v1\/approvals\/([^/]+)\/decide$/.exec(req.path);
      if (req.method === 'POST' && decideM) {
        const approvalId = decodePathParam(decideM[1]!, 'approval_id');
        const reqBody = validateDecideApproval(await readJson());
        if (!auth.record.approval_channels.includes(reqBody.channel)) {
          return errorResponse('forbidden', `Token does not hold approval channel "${reqBody.channel}"`);
        }
        let renewed = false;
        if (reqBody.channel === 'dashboard_touch') {
          const chk = await rt.unlock.checkSession(cookie, true);
          renewed = chk.renewed;
          if (!chk.unlocked) return errorResponse('unlock_required', 'Dashboard unlock required');
          if (reqBody.decision === 'approve' && !chk.fresh_touch) {
            return errorResponse('fresh_touch_required', 'Fresh touch required to approve');
          }
        }
        const approval = await rt.deps.gate.decideApproval(
          approvalId,
          reqBody.decision,
          reqBody.channel,
          auth.record,
        );
        return okJson({ approval }, cookieRefreshHeaders(cookie, renewed, isHttps));
      }
      const approvalM = /^\/v1\/approvals\/([^/]+)$/.exec(req.path);
      if (req.method === 'GET' && approvalM) {
        const approvalId = decodePathParam(approvalM[1]!, 'approval_id');
        const approval = await rt.deps.gate.getApproval(approvalId);
        return approval ? okJson({ approval }) : errorResponse('not_found', 'Approval not found');
      }
      const deliveryM = /^\/v1\/delivery\/([^/]+)\/ack$/.exec(req.path);
      if (req.method === 'POST' && deliveryM) {
        const deliveryId = decodePathParam(deliveryM[1]!, 'delivery_id');
        const ack = validateDeliveryAck(await readJson());
        return okJson(await rt.deps.gate.acknowledgeDelivery(deliveryId, ack, auth.record));
      }
      if (req.method === 'POST' && req.path === ENGINE_V1_ROUTES.ingest) {
        if (!rt.deps.ingest) return errorResponse('not_found', 'Ingest handler not wired');
        const ingestReq = validateIngestRequest(
          await readJson(),
          rt.getLimits().values.PUSH_BATCH_MAX_ITEMS,
        );
        if (auth.ingest_source && auth.ingest_source !== ingestReq.source) {
          return errorResponse('forbidden', 'Ingest token scoped to different source');
        }
        return okJson(await rt.deps.ingest.ingest(ingestReq, auth.record));
      }
      if (req.path.startsWith('/v1/unlock/')) {
        if (req.method === 'GET' && req.path === ENGINE_V1_ROUTES.unlockStatus) {
          if (auth.record.surface !== 'dashboard' && auth.record.surface !== 'cli') {
            return errorResponse('forbidden', 'Unlock status is dashboard/CLI only');
          }
          const res = await rt.unlock.getStatus(cookie);
          return okJson(res.status, cookieRefreshHeaders(cookie, res.renewed, isHttps));
        }
        if (auth.record.surface !== 'dashboard') {
          return errorResponse('forbidden', 'Unlock mutations are dashboard-token only');
        }
        if (req.method === 'POST' && req.path === ENGINE_V1_ROUTES.unlockChallenge) {
          const reqBody = validateUnlockChallenge(await readJson());
          const challenge = await rt.unlock.createChallenge({
            ...reqBody,
            sessionCookie: cookie,
          });
          return okJson(challenge);
        }
        if (req.method === 'POST' && req.path === ENGINE_V1_ROUTES.unlockVerifyPasskey) {
          const reqBody = validateUnlockVerifyPasskey(await readJson());
          const res = await rt.unlock.verifyPasskey({ ...reqBody, sessionCookie: cookie });
          return okJson(res.session, {
            'Set-Cookie': formatSessionCookie(res.sessionCookie, maxAgeSec, isHttps),
          });
        }
        if (req.method === 'POST' && req.path === ENGINE_V1_ROUTES.unlockVerifyPhrase) {
          const reqBody = validateUnlockVerifyPhrase(await readJson());
          const res = await rt.unlock.verifyPhrase({ ...reqBody, sessionCookie: cookie });
          return okJson(res.session, {
            'Set-Cookie': formatSessionCookie(res.sessionCookie, maxAgeSec, isHttps),
          });
        }
        if (req.method === 'POST' && req.path === ENGINE_V1_ROUTES.unlockRedeemLink) {
          const reqBody = validateRedeemOneTimeLink(await readJson());
          const res = await rt.unlock.redeemOneTimeLink(reqBody.token, cookie);
          return okJson(res.response, cookieRefreshHeaders(cookie, res.renewed, isHttps));
        }
        if (req.method === 'POST' && req.path === ENGINE_V1_ROUTES.unlockRevoke) {
          const reqBody = validateUnlockRevoke(await readJson());
          const revoked = await rt.unlock.revokeSession(cookie, reqBody.all === true);
          return okJson({ revoked }, { 'Set-Cookie': formatSessionCookie('', 0) });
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
