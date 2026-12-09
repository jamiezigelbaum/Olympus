// Wall 1 (one door): single route table covering every ENGINE_V1_ROUTES entry and one
// request function (find row -> auth -> token rule -> body -> proof -> handler).
// No handler sees the token; no owner data leaves the engine except through a single call to Gate.

import type { Limits, SurfaceTokenRecord, TurnFacts } from '@olympus/memory-core';
import {
  EngineApiError,
  type Gate,
  type GateCaller,
  type IngestHandler,
  type UnlockFacts,
} from '../contracts.ts';
import {
  type ApiErrorCode,
  type ApiErrorResponse,
  ENGINE_V1_ROUTES,
  type HealthResponse,
} from './api-types.ts';
import {
  BodyTooLargeError,
  formatSessionCookie,
  type HttpRequestContext,
  type HttpResponseSpec,
  SESSION_COOKIE_NAME,
} from './http-server.ts';
import { type RequestSessionRenewal, runWithSessionRenewal } from './settings.ts';
import type { AuthenticatedToken, TokenManager } from './tokens.ts';
import type { UnlockManager } from './unlock.ts';
import {
  createEngineValidators,
  decodePathParam,
  type EngineValidators,
  type IngestEnvelopeBody,
} from './validate.ts';

export type TokenRule = 'health' | 'ingest' | 'dashboard' | 'dashboard_or_cli' | 'surface';

export interface RouteRuntime {
  readonly gate: Gate;
  readonly ingest: IngestHandler;
  readonly tokens: TokenManager;
  readonly unlock: UnlockManager;
  readonly limits: Limits;
  readonly getHealth: () => HealthResponse;
}

interface TokenRuleProof {
  readonly health: { readonly full: boolean };
  readonly ingest: { readonly source: string; readonly record: SurfaceTokenRecord };
  readonly surface: { readonly caller: GateCaller };
  readonly dashboard: Readonly<Record<string, never>>;
  readonly dashboard_or_cli: Readonly<Record<string, never>>;
}

interface HandlerContext<R extends TokenRule = TokenRule, B = unknown> {
  readonly rt: RouteRuntime;
  readonly proof: TokenRuleProof[R];
  readonly params: Readonly<Record<string, string>>;
  readonly body: B;
  readonly cookie: string | null;
  readonly isHttps: boolean;
}

interface RouteRow<R extends TokenRule = TokenRule> {
  readonly method: 'GET' | 'POST';
  readonly pattern: string;
  readonly rule: R;
  readonly validateBody?: (raw: unknown) => unknown;
  readonly handle: (ctx: HandlerContext<R>) => Promise<HttpResponseSpec>;
}

type AnyRouteRow =
  | RouteRow<'health'>
  | RouteRow<'ingest'>
  | RouteRow<'surface'>
  | RouteRow<'dashboard'>
  | RouteRow<'dashboard_or_cli'>;

type AuthGateResult =
  | { readonly ok: false; readonly response: HttpResponseSpec }
  | { readonly ok: true; readonly kind: 'health'; readonly full: boolean }
  | {
      readonly ok: true;
      readonly kind: 'ingest';
      readonly source: string;
      readonly record: SurfaceTokenRecord;
    }
  | { readonly ok: true; readonly kind: 'surface'; readonly record: SurfaceTokenRecord }
  | { readonly ok: true; readonly kind: 'empty' };

const okJson = (
  body: unknown,
  headers?: Readonly<Record<string, string | readonly string[]>>,
): HttpResponseSpec => ({
  status: 200,
  body,
  ...(headers ? { headers } : {}),
});

function errorResponse(
  code: ApiErrorCode,
  message: string,
  detail?: Readonly<Record<string, unknown>>,
): HttpResponseSpec {
  const body: ApiErrorResponse = {
    ok: false,
    error: { code, message, ...(detail ? { detail } : {}) },
  };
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

function sessionCookieHeader(rt: RouteRuntime, value: string, isHttps: boolean): string {
  const maxAgeSec = rt.limits.DASHBOARD_SESSION_TTL_MS / 1000;
  return formatSessionCookie(value, maxAgeSec, isHttps);
}

function applyTokenRule(rule: TokenRule, auth: AuthenticatedToken | null): AuthGateResult {
  if (rule === 'health') {
    return { ok: true, kind: 'health', full: auth !== null && auth.grant.kind === 'surface' };
  }
  if (!auth) return { ok: false, response: errorResponse('unauthorized', 'Unauthorized') };
  if (rule === 'ingest') {
    if (auth.grant.kind !== 'ingest') {
      return { ok: false, response: errorResponse('forbidden', 'Ingest token required') };
    }
    return { ok: true, kind: 'ingest', source: auth.grant.source, record: auth.record };
  }
  if (auth.grant.kind !== 'surface') {
    return { ok: false, response: errorResponse('forbidden', 'Token scoped to /v1/ingest only') };
  }
  if (rule === 'dashboard' && auth.record.surface !== 'dashboard') {
    return { ok: false, response: errorResponse('forbidden', 'Dashboard token required') };
  }
  if (
    rule === 'dashboard_or_cli' &&
    auth.record.surface !== 'dashboard' &&
    auth.record.surface !== 'cli'
  ) {
    return { ok: false, response: errorResponse('forbidden', 'Dashboard or CLI token required') };
  }
  if (rule === 'surface') {
    return { ok: true, kind: 'surface', record: auth.record };
  }
  return { ok: true, kind: 'empty' };
}

function vouchTurn(record: SurfaceTokenRecord, unlock: UnlockFacts): TurnFacts | null {
  if (record.surface === 'dashboard' && unlock.unlocked) {
    return {
      session_id: `dashboard:${record.id}`,
      session_kind: 'dashboard',
      sender_is_owner: true,
      supports_direct_send: false,
      approval_channel: 'approval_page',
    };
  }
  if (record.surface === 'cli') {
    return {
      session_id: `cli:${record.id}`,
      session_kind: 'cli',
      sender_is_owner: false,
      supports_direct_send: false,
      approval_channel: 'approval_page',
    };
  }
  return null;
}

function matchPath(pattern: string, actual: string): Readonly<Record<string, string>> | null {
  const patParts = pattern.split('/');
  const actParts = actual.split('/');
  if (patParts.length !== actParts.length) return null;
  for (let i = 0; i < patParts.length; i += 1) {
    if (!patParts[i]!.startsWith(':') && patParts[i] !== actParts[i]) return null;
  }
  const params: Record<string, string> = {};
  for (let i = 0; i < patParts.length; i += 1) {
    const p = patParts[i]!;
    if (p.startsWith(':')) {
      const name = p.slice(1);
      params[name] = decodePathParam(actParts[i]!, name);
    }
  }
  return params;
}

const get = <R extends TokenRule>(
  pattern: string,
  rule: R,
  handle: (ctx: HandlerContext<R, undefined>) => Promise<HttpResponseSpec>,
): RouteRow<R> => ({
  method: 'GET',
  pattern,
  rule,
  handle: handle as (ctx: HandlerContext<R>) => Promise<HttpResponseSpec>,
});

const post = <R extends TokenRule, T>(
  pattern: string,
  rule: R,
  validateBody: (raw: unknown) => T,
  handle: (ctx: HandlerContext<R, T>) => Promise<HttpResponseSpec>,
): RouteRow<R> => ({
  method: 'POST',
  pattern,
  rule,
  validateBody,
  handle: handle as (ctx: HandlerContext<R>) => Promise<HttpResponseSpec>,
});

function buildRouteTable(
  v: EngineValidators,
): Readonly<Record<keyof typeof ENGINE_V1_ROUTES, AnyRouteRow>> {
  return {
    verbList: post(ENGINE_V1_ROUTES.verbList, 'surface', v.verbList, async ({ rt, proof, body }) =>
      okJson(await rt.gate.list(proof.caller, body.input)),
    ),
    verbRead: post(ENGINE_V1_ROUTES.verbRead, 'surface', v.verbRead, async ({ rt, proof, body }) =>
      okJson(await rt.gate.read(proof.caller, body.input)),
    ),
    verbSearch: post(
      ENGINE_V1_ROUTES.verbSearch,
      'surface',
      v.verbSearch,
      async ({ rt, proof, body }) => okJson(await rt.gate.search(proof.caller, body.input)),
    ),
    verbAnswer: post(
      ENGINE_V1_ROUTES.verbAnswer,
      'surface',
      v.verbAnswer,
      async ({ rt, proof, body }) => okJson(await rt.gate.answer(proof.caller, body.input)),
    ),
    manage: post(ENGINE_V1_ROUTES.manage, 'surface', v.manage, async ({ rt, proof, body }) =>
      okJson(await rt.gate.manage(proof.caller, body.operation, body.call_id)),
    ),
    status: get(ENGINE_V1_ROUTES.status, 'surface', async ({ rt, proof }) =>
      okJson(await rt.gate.manage(proof.caller, { action: 'status' })),
    ),
    approvals: get(ENGINE_V1_ROUTES.approvals, 'surface', async ({ rt, proof }) =>
      okJson({ approvals: await rt.gate.listApprovals(proof.caller) }),
    ),
    approvalCheck: post(
      ENGINE_V1_ROUTES.approvalCheck,
      'surface',
      v.approvalCheck,
      async ({ rt, proof, body }) => {
        const approval = await rt.gate.checkApproval(proof.caller, body);
        return okJson(approval ? { approval_required: approval } : {});
      },
    ),
    approvalById: get(ENGINE_V1_ROUTES.approvalById, 'surface', async ({ rt, proof, params }) => {
      const approval = await rt.gate.getApproval(proof.caller, params.approval_id ?? '');
      if (!approval) return errorResponse('not_found', 'Approval not found');
      return okJson({ approval });
    }),
    approvalDecide: post(
      ENGINE_V1_ROUTES.approvalDecide,
      'surface',
      v.decideApproval,
      async ({ rt, proof, params, body }) => {
        const approval = await rt.gate.decideApproval(
          proof.caller,
          params.approval_id ?? '',
          body.decision,
          body.channel,
        );
        return okJson({ approval });
      },
    ),
    deliveryAck: post(
      ENGINE_V1_ROUTES.deliveryAck,
      'surface',
      v.deliveryAck,
      async ({ rt, proof, params, body }) =>
        okJson(await rt.gate.acknowledgeDelivery(proof.caller, params.delivery_id ?? '', body)),
    ),
    ingest: post(ENGINE_V1_ROUTES.ingest, 'ingest', v.ingestEnvelope, async ({ rt, proof, body }) =>
      okJson(
        await rt.ingest.ingest(
          { account_id: body.account_id, source: proof.source, part: body.part },
          body.batch,
          proof.record,
        ),
      ),
    ),
    health: get(ENGINE_V1_ROUTES.health, 'health', async ({ rt, proof }) => {
      const health = rt.getHealth();
      return okJson(proof.full ? health : { status: health.status });
    }),
    unlockStatus: get(
      ENGINE_V1_ROUTES.unlockStatus,
      'dashboard_or_cli',
      async ({ rt, cookie, isHttps }) => {
        const res = await rt.unlock.getStatus(cookie, true);
        const headers =
          res.renewed && cookie
            ? { 'Set-Cookie': sessionCookieHeader(rt, cookie, isHttps) }
            : undefined;
        return okJson(res.status, headers);
      },
    ),
    unlockChallenge: post(
      ENGINE_V1_ROUTES.unlockChallenge,
      'dashboard',
      v.unlockChallenge,
      async ({ rt, body, cookie }) =>
        okJson(await rt.unlock.createChallenge({ ...body, sessionCookie: cookie })),
    ),
    unlockVerifyPasskey: post(
      ENGINE_V1_ROUTES.unlockVerifyPasskey,
      'dashboard',
      v.unlockVerifyPasskey,
      async ({ rt, body, cookie, isHttps }) => {
        const res = await rt.unlock.verifyPasskey({ ...body, sessionCookie: cookie });
        return okJson(res.session, {
          'Set-Cookie': sessionCookieHeader(rt, res.sessionCookie, isHttps),
        });
      },
    ),
    unlockVerifyPhrase: post(
      ENGINE_V1_ROUTES.unlockVerifyPhrase,
      'dashboard',
      v.unlockVerifyPhrase,
      async ({ rt, body, cookie, isHttps }) => {
        const res = await rt.unlock.verifyPhrase({ ...body, sessionCookie: cookie });
        return okJson(res.session, {
          'Set-Cookie': sessionCookieHeader(rt, res.sessionCookie, isHttps),
        });
      },
    ),
    unlockRedeemLink: post(
      ENGINE_V1_ROUTES.unlockRedeemLink,
      'dashboard',
      v.redeemOneTimeLink,
      async ({ rt, body, cookie, isHttps }) => {
        const res = await rt.unlock.redeemOneTimeLink(body.token, cookie);
        const headers =
          res.renewed && cookie
            ? { 'Set-Cookie': sessionCookieHeader(rt, cookie, isHttps) }
            : undefined;
        return okJson(res.response, headers);
      },
    ),
    unlockRevoke: post(
      ENGINE_V1_ROUTES.unlockRevoke,
      'dashboard',
      v.unlockRevoke,
      async ({ rt, body, cookie }) => {
        const revoked = await rt.unlock.revokeSession(cookie, body.all === true);
        return okJson({ revoked }, { 'Set-Cookie': formatSessionCookie('', 0) });
      },
    ),
  };
}

export function createEngineRouter(
  rt: RouteRuntime,
): (req: HttpRequestContext) => Promise<HttpResponseSpec> {
  const routes: readonly AnyRouteRow[] = Object.values(
    buildRouteTable(createEngineValidators(rt.limits)),
  );
  return async (req: HttpRequestContext): Promise<HttpResponseSpec> => {
    try {
      // 1. Match route row in the single table.
      let matched: AnyRouteRow | null = null;
      let params: Readonly<Record<string, string>> = {};
      for (const row of routes) {
        if (row.method !== req.method) continue;
        const hit = matchPath(row.pattern, req.path);
        if (hit) {
          matched = row;
          params = hit;
          break;
        }
      }
      if (!matched) return errorResponse('not_found', 'Not found');

      // 2. Authenticate bearer token.
      const bearer = bearerFrom(req.headers.authorization);
      const auth = bearer ? await rt.tokens.authenticate(bearer) : null;

      // 3. Apply the row's token rule.
      const ruleResult = applyTokenRule(matched.rule, auth);
      if (!ruleResult.ok) return ruleResult.response;

      // 4. Read and validate body (if any) under the route's byte cap.
      let body: unknown = undefined;
      if (matched.validateBody) {
        const maxBytes =
          matched.rule === 'ingest'
            ? rt.limits.EXTRACT_MAX_FILE_BYTES
            : rt.limits.API_REQUEST_MAX_BYTES;
        let parsed: unknown;
        try {
          parsed = await req.readJsonBody(maxBytes);
        } catch (err) {
          if (err instanceof BodyTooLargeError) throw err;
          throw new EngineApiError('bad_request', 'Invalid JSON body');
        }
        body = matched.validateBody(parsed);
      }

      // 5. Finalize the rule's proof (source check for ingest; GateCaller for surface without saving renewal).
      const cookie = req.cookies[SESSION_COOKIE_NAME] ?? null;
      const isHttps = req.headers['x-forwarded-proto'] === 'https';
      let proof: TokenRuleProof[TokenRule];
      let dashboardUnlocked = false;
      if (ruleResult.kind === 'health') {
        proof = { full: ruleResult.full };
      } else if (ruleResult.kind === 'ingest') {
        if ((body as IngestEnvelopeBody).source !== ruleResult.source) {
          return errorResponse('forbidden', 'Ingest token scoped to different source');
        }
        proof = { source: ruleResult.source, record: ruleResult.record };
      } else if (ruleResult.kind === 'surface') {
        let unlock: UnlockFacts = { unlocked: false, fresh_touch: false };
        if (ruleResult.record.surface === 'dashboard' && cookie) {
          const chk = await rt.unlock.checkSession(cookie, false);
          unlock = { unlocked: chk.unlocked, fresh_touch: chk.fresh_touch };
          dashboardUnlocked = chk.unlocked;
        }
        const rawTurn =
          body && typeof body === 'object' && 'turn' in body
            ? (body as { readonly turn: TurnFacts }).turn
            : vouchTurn(ruleResult.record, unlock);
        proof = { caller: { token: ruleResult.record, turn: rawTurn, unlock } };
      } else {
        proof = {};
      }

      // 6. Call the row's handler with only what the rule proved.
      const renewal: RequestSessionRenewal | null =
        dashboardUnlocked && cookie ? { cookie, done: false, renewed: false } : null;
      const runHandler = () =>
        (matched.handle as (ctx: HandlerContext) => Promise<HttpResponseSpec>)({
          rt,
          proof,
          params,
          body,
          cookie,
          isHttps,
        });
      const spec = renewal ? await runWithSessionRenewal(renewal, runHandler) : await runHandler();

      // 7. Renew an active dashboard session only after the request succeeded.
      if (renewal && spec.status === 200 && !spec.headers?.['Set-Cookie']) {
        const renewed = renewal.done
          ? renewal.renewed
          : (await rt.unlock.checkSession(renewal.cookie, true)).renewed;
        if (renewed) {
          return {
            ...spec,
            headers: {
              ...spec.headers,
              'Set-Cookie': sessionCookieHeader(rt, renewal.cookie, isHttps),
            },
          };
        }
      }
      return spec;
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return {
          status: 400,
          closeConnection: true,
          body: {
            ok: false,
            error: { code: 'bad_request', message: 'Request body exceeds maximum allowed size' },
          },
        };
      }
      if (err instanceof EngineApiError) {
        if (err.code === 'internal_error') {
          console.error('[olympus-engine] internal error:', err);
        }
        return errorResponse(err.code, err.message, err.detail);
      }
      console.error('[olympus-engine] unexpected request error:', err);
      return errorResponse('internal_error', 'Internal server error');
    }
  };
}
