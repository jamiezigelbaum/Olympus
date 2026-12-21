// Wall 1 (one door): single route table covering every ENGINE_V1_ROUTES entry and one
// request function (find row -> host -> auth -> token rule -> body -> proof -> handler).
// No handler sees the token; no owner data leaves the engine except through a single call to Gate.

import {
  isModelCallError,
  type Limits,
  type SurfaceTokenRecord,
  type TurnFacts,
} from '@olympus/memory-core';
import {
  EngineApiError,
  type Gate,
  type GateCaller,
  type IngestHandler,
  type SignInCallbackInput,
  type SignInDoor,
  type UnlockFacts,
} from '../contracts.ts';
import {
  type ApiErrorCode,
  type ApiErrorResponse,
  ENGINE_V1_ROUTES,
  type HealthResponse,
  type LimitsResponse,
  type SignInSecretResponse,
} from './api-types.ts';
import {
  type DiagnosticLogger,
  summarizeRequestShape,
  summarizeResponseMetrics,
} from './diagnostics.ts';
import {
  BodyTooLargeError,
  formatSessionCookie,
  formatSignInCookie,
  type HttpRequestContext,
  type HttpResponseSpec,
  SESSION_COOKIE_NAME,
  SIGN_IN_COOKIE_NAME,
} from './http-server.ts';
import { runWithActiveGateCaller } from './settings.ts';
import type { AuthenticatedToken, TokenManager } from './tokens.ts';
import type { UnlockManager } from './unlock.ts';
import {
  createEngineValidators,
  decodePathParam,
  type EngineValidators,
  type IngestEnvelopeBody,
} from './validate.ts';

export type TokenRule =
  | 'health'
  | 'ingest'
  | 'dashboard'
  | 'dashboard_or_cli'
  | 'surface'
  | 'sign_in';

export type ErrorPolicy = 'code_only' | 'sign_in_page';

export interface RouteRuntime {
  readonly gate: Gate;
  readonly ingest: IngestHandler;
  readonly signInDoor: SignInDoor;
  readonly tokens: TokenManager;
  readonly unlock: UnlockManager;
  readonly limits: Limits;
  readonly limitsResponse: LimitsResponse;
  readonly getHealth: () => HealthResponse;
  readonly isAllowedHost: (hostHeader: string | undefined) => boolean;
  readonly diagnostics?: DiagnosticLogger;
  readonly dashboardHandler?: (req: HttpRequestContext) => Promise<HttpResponseSpec | null>;
}

interface TokenRuleProof {
  readonly health: { readonly full: boolean };
  readonly ingest: { readonly source: string; readonly record: SurfaceTokenRecord };
  readonly surface: { readonly caller: GateCaller };
  readonly dashboard: Readonly<Record<string, never>>;
  readonly dashboard_or_cli: { readonly surface: 'dashboard' | 'cli' };
  readonly sign_in: Readonly<Record<string, never>>;
}

type ProofFor<R extends TokenRule, Unlocked extends boolean = false> = R extends 'dashboard'
  ? Unlocked extends true
    ? { readonly caller: GateCaller }
    : Readonly<Record<string, never>>
  : TokenRuleProof[R];

interface HandlerContext<P = unknown, B = unknown> {
  readonly rt: RouteRuntime;
  readonly proof: P;
  readonly params: Readonly<Record<string, string>>;
  readonly query: URLSearchParams;
  readonly body: B;
  readonly cookie: string | null;
  readonly signInCookie: string | null;
  readonly isHttps: boolean;
}

interface RouteOptions<Unlocked extends boolean = false> {
  readonly requireUnlockedDashboard?: Unlocked;
  readonly requireFreshTouch?: boolean;
  readonly errorPolicy?: ErrorPolicy;
}

interface RouteRow<R extends TokenRule = TokenRule, Unlocked extends boolean = boolean> {
  readonly method: 'GET' | 'POST';
  readonly pattern: string;
  readonly rule: R;
  readonly requireUnlockedDashboard?: Unlocked;
  readonly requireFreshTouch?: boolean;
  readonly errorPolicy?: ErrorPolicy;
  readonly validateBody?: (raw: unknown) => unknown;
  readonly handle: (ctx: HandlerContext<ProofFor<R, Unlocked>>) => Promise<HttpResponseSpec>;
}

type AnyRouteRow =
  | RouteRow<'health'>
  | RouteRow<'ingest'>
  | RouteRow<'surface'>
  | RouteRow<'dashboard', false>
  | RouteRow<'dashboard', true>
  | RouteRow<'dashboard_or_cli'>
  | RouteRow<'sign_in'>;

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
  | { readonly ok: true; readonly kind: 'dashboard'; readonly record: SurfaceTokenRecord }
  | { readonly ok: true; readonly kind: 'dashboard_or_cli'; readonly record: SurfaceTokenRecord }
  | { readonly ok: true; readonly kind: 'empty' };

const SIGN_IN_OPEN_KEYS = new Set(['token']);
const SIGN_IN_CALLBACK_KEYS = new Set([
  'state',
  'code',
  'error',
  'error_description',
  'scope',
  'authuser',
  'prompt',
  'hd',
  'iss',
]);
const SIGN_IN_PAGE_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'",
};
const SIGN_IN_DONE_RESPONSE: HttpResponseSpec = {
  status: 200,
  html: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sign-in complete</title></head><body><h1>Sign-in complete</h1><p>You can close this tab and return to Olympus.</p></body></html>',
  headers: SIGN_IN_PAGE_HEADERS,
};
const SIGN_IN_REFUSED_RESPONSE: HttpResponseSpec = {
  status: 400,
  html: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sign-in not completed</title></head><body><h1>Sign-in not completed</h1><p>This sign-in link is no longer valid. Start again from Olympus.</p></body></html>',
  headers: SIGN_IN_PAGE_HEADERS,
};

const FIXED_ERROR_MESSAGES: Readonly<Record<ApiErrorCode, string>> = {
  unauthorized: 'Unauthorized',
  forbidden: 'Forbidden',
  not_found: 'Not found',
  bad_request: 'Invalid request',
  unlock_required: 'Dashboard unlock required',
  fresh_touch_required: 'Fresh touch required',
  approval_required: 'Approval required',
  spending_cap_reached: 'Spending cap reached',
  rate_limited: 'Rate limited',
  model_error:
    'The answer model failed to respond. Olympus is still running — try again, narrow the scope, or use list/read.',
  engine_unavailable: 'Engine unavailable',
  internal_error: 'Internal server error',
};

function parseStrictQuery(
  query: URLSearchParams,
  allowed: ReadonlySet<string>,
): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const [key, value] of query.entries()) {
    if (!allowed.has(key) || key in out) return null;
    out[key] = value;
  }
  return out;
}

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
  if (code === 'model_error') return { status: 502, body };
  if (code === 'engine_unavailable') return { status: 503, body };
  if (code === 'internal_error') return { status: 500, body };
  return { status: 403, body };
}

function bearerFrom(header: string | undefined): string {
  return header?.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
}

function sessionCookieHeader(rt: RouteRuntime, value: string, isHttps: boolean): string {
  return formatSessionCookie(value, rt.limits.DASHBOARD_SESSION_TTL_MS / 1000, isHttps);
}

function applyTokenRule(rule: TokenRule, auth: AuthenticatedToken | null): AuthGateResult {
  if (rule === 'sign_in') return { ok: true, kind: 'empty' };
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
  if (rule === 'dashboard') {
    if (auth.record.surface !== 'dashboard') {
      return { ok: false, response: errorResponse('forbidden', 'Dashboard token required') };
    }
    return { ok: true, kind: 'dashboard', record: auth.record };
  }
  if (rule === 'dashboard_or_cli') {
    if (auth.record.surface !== 'dashboard' && auth.record.surface !== 'cli') {
      return { ok: false, response: errorResponse('forbidden', 'Dashboard or CLI token required') };
    }
    return { ok: true, kind: 'dashboard_or_cli', record: auth.record };
  }
  return { ok: true, kind: 'surface', record: auth.record };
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

const get = <R extends TokenRule, Unlocked extends boolean = false>(
  pattern: string,
  rule: R,
  handle: (ctx: HandlerContext<ProofFor<R, Unlocked>, undefined>) => Promise<HttpResponseSpec>,
  options?: RouteOptions<Unlocked>,
): RouteRow<R, Unlocked> => ({
  method: 'GET',
  pattern,
  rule,
  ...options,
  handle: handle as (ctx: HandlerContext<ProofFor<R, Unlocked>>) => Promise<HttpResponseSpec>,
});

const post = <R extends TokenRule, T, Unlocked extends boolean = false>(
  pattern: string,
  rule: R,
  validateBody: (raw: unknown) => T,
  handle: (ctx: HandlerContext<ProofFor<R, Unlocked>, T>) => Promise<HttpResponseSpec>,
  options?: RouteOptions<Unlocked>,
): RouteRow<R, Unlocked> => ({
  method: 'POST',
  pattern,
  rule,
  ...options,
  validateBody,
  handle: handle as (ctx: HandlerContext<ProofFor<R, Unlocked>>) => Promise<HttpResponseSpec>,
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
    itemOriginal: post(
      ENGINE_V1_ROUTES.itemOriginal,
      'surface',
      v.itemOriginal,
      async ({ rt, proof, params }) => {
        if (!rt.gate.exportOriginal) {
          return errorResponse('not_found', 'Original file export is not available');
        }
        const exported = await rt.gate.exportOriginal(proof.caller, params.item_id ?? '');
        const asciiName = exported.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
        return {
          status: 200,
          binary: { bytes: exported.bytes, contentType: exported.mime_type },
          headers: {
            'Cache-Control': 'no-store',
            'Content-Disposition': `attachment; filename="${asciiName || exported.item_id}"`,
            'X-Olympus-Item-Id': exported.item_id,
            'X-Olympus-Filename': encodeURIComponent(exported.filename),
            'X-Olympus-Sha256': exported.sha256,
            'X-Olympus-Secure': exported.secure ? 'true' : 'false',
          },
        };
      },
    ),
    manage: post(ENGINE_V1_ROUTES.manage, 'surface', v.manage, async ({ rt, proof, body }) =>
      okJson(
        await runWithActiveGateCaller(proof.caller, () =>
          rt.gate.manage(proof.caller, body.operation, body.call_id),
        ),
      ),
    ),
    limits: get(ENGINE_V1_ROUTES.limits, 'surface', async ({ rt }) => okJson(rt.limitsResponse)),
    status: get(
      ENGINE_V1_ROUTES.status,
      'dashboard',
      async ({ rt, proof }) => {
        const outcome = await runWithActiveGateCaller(proof.caller, () =>
          rt.gate.manage(proof.caller, { action: 'status' }),
        );
        if (outcome.status === 'done' && outcome.action === 'status') {
          return okJson(outcome.data);
        }
        throw new EngineApiError('internal_error', 'Unexpected status outcome');
      },
      { requireUnlockedDashboard: true },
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
    signInOpen: get(
      ENGINE_V1_ROUTES.signInOpen,
      'sign_in',
      async ({ rt, query, isHttps }) => {
        const parsed = parseStrictQuery(query, SIGN_IN_OPEN_KEYS);
        if (!parsed?.token?.trim()) return SIGN_IN_REFUSED_RESPONSE;
        const outcome = await rt.signInDoor.openSignIn({ token: parsed.token });
        if (
          outcome.kind !== 'redirect' ||
          !outcome.location ||
          !outcome.cookie_value ||
          !Number.isFinite(outcome.expires_at)
        ) {
          return SIGN_IN_REFUSED_RESPONSE;
        }
        return {
          status: 302,
          headers: {
            ...SIGN_IN_PAGE_HEADERS,
            Location: outcome.location,
            'Set-Cookie': formatSignInCookie(outcome.cookie_value, outcome.expires_at, isHttps),
          },
        };
      },
      { errorPolicy: 'sign_in_page' },
    ),
    signInCallback: get(
      ENGINE_V1_ROUTES.signInCallback,
      'sign_in',
      async ({ rt, query, signInCookie }) => {
        const parsed = parseStrictQuery(query, SIGN_IN_CALLBACK_KEYS);
        if (!parsed?.state?.trim() || !signInCookie) return SIGN_IN_REFUSED_RESPONSE;
        const input: SignInCallbackInput = {
          state: parsed.state,
          cookie: signInCookie,
          ...(parsed.code !== undefined ? { code: parsed.code } : {}),
          ...(parsed.error !== undefined ? { error: parsed.error } : {}),
        };
        const outcome = await rt.signInDoor.completeCallback(input);
        return outcome === 'done' ? SIGN_IN_DONE_RESPONSE : SIGN_IN_REFUSED_RESPONSE;
      },
      { errorPolicy: 'sign_in_page' },
    ),
    signInCallbackRelay: get(
      ENGINE_V1_ROUTES.signInCallbackRelay,
      'sign_in',
      async ({ rt, query, signInCookie }) => {
        const parsed = parseStrictQuery(query, SIGN_IN_CALLBACK_KEYS);
        if (!parsed?.state?.trim() || !signInCookie) return SIGN_IN_REFUSED_RESPONSE;
        const input: SignInCallbackInput = {
          state: parsed.state,
          cookie: signInCookie,
          ...(parsed.code !== undefined ? { code: parsed.code } : {}),
          ...(parsed.error !== undefined ? { error: parsed.error } : {}),
        };
        const outcome = await rt.signInDoor.completeCallback(input);
        return outcome === 'done' ? SIGN_IN_DONE_RESPONSE : SIGN_IN_REFUSED_RESPONSE;
      },
      { errorPolicy: 'sign_in_page' },
    ),
    signInSecret: post(
      ENGINE_V1_ROUTES.signInSecret,
      'dashboard_or_cli',
      v.signInSecret,
      async ({ rt, body }) => {
        await rt.signInDoor.storeSecret(body);
        const reply: SignInSecretResponse = { ok: true };
        return okJson(reply);
      },
      { requireUnlockedDashboard: true, errorPolicy: 'code_only' },
    ),
    tokensList: get(
      ENGINE_V1_ROUTES.tokensList,
      'dashboard_or_cli',
      async ({ rt }) => okJson({ tokens: await rt.tokens.list() }),
      { requireUnlockedDashboard: true },
    ),
    tokensIssue: post(
      ENGINE_V1_ROUTES.tokensIssue,
      'dashboard_or_cli',
      v.issueToken,
      async ({ rt, body, proof }) => {
        if (body.is_secure_model_agent === true && proof.surface !== 'dashboard') {
          return errorResponse(
            'fresh_touch_required',
            'Registering a secure-model agent token requires a fresh dashboard touch',
          );
        }
        // Delegated MCP/relay tokens cannot self-approve Confidential reads; only OpenClaw's
        // host-enforced approval card channel is enabled on OpenClaw tokens.
        const approvalChannels =
          body.surface === 'openclaw' ? (['openclaw'] as const) : ([] as const);
        const issued = await rt.tokens.issue({
          surface: body.surface,
          label: body.label,
          grant: { kind: 'surface' },
          is_secure_model_agent: body.is_secure_model_agent === true,
          approval_channels: approvalChannels,
        });
        return okJson({ token: issued.token, record: issued.record });
      },
      { requireUnlockedDashboard: true, requireFreshTouch: true },
    ),
    tokenRevoke: post(
      ENGINE_V1_ROUTES.tokenRevoke,
      'dashboard_or_cli',
      () => ({}),
      async ({ rt, params }) => {
        const tokenId = params.token_id ?? '';
        const target = (await rt.tokens.list()).find((t) => t.id === tokenId);
        if (!target) return errorResponse('not_found', 'Token not found');
        if (target.surface === 'dashboard') {
          return errorResponse('forbidden', 'Built-in dashboard token cannot be revoked');
        }
        const revoked = await rt.tokens.revoke(tokenId);
        if (!revoked) return errorResponse('not_found', 'Token not found');
        return okJson({ revoked: true, token_id: tokenId });
      },
      { requireUnlockedDashboard: true, requireFreshTouch: true },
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
    const diag = rt.diagnostics;
    const startedAt = diag ? Date.now() : 0;
    let matched: AnyRouteRow | null = null;
    let diagSurface: string | undefined;
    let diagSecureAgent: boolean | undefined;
    let diagSessionKind: string | undefined;
    let diagBodyForShape: unknown;
    let finalSpec: HttpResponseSpec | undefined;
    try {
      // 1. Match route row in the single table.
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

      // 2. Enforce the allowed Host header on every route.
      if (!rt.isAllowedHost(req.headers.host)) {
        finalSpec =
          matched?.errorPolicy === 'sign_in_page'
            ? SIGN_IN_REFUSED_RESPONSE
            : errorResponse('forbidden', 'Invalid Host header');
        return finalSpec;
      }
      if (!matched) {
        if (rt.dashboardHandler) {
          const dashRes = await rt.dashboardHandler(req);
          if (dashRes) {
            finalSpec = dashRes;
            return finalSpec;
          }
        }
        finalSpec = errorResponse('not_found', 'Not found');
        return finalSpec;
      }

      // 3. Authenticate bearer token (skipped for bearerless sign-in routes) and apply rule.
      const bearer = matched.rule === 'sign_in' ? '' : bearerFrom(req.headers.authorization);
      const auth = bearer ? await rt.tokens.authenticate(bearer) : null;
      if (diag) {
        if (auth) {
          diagSurface = auth.grant.kind === 'ingest' ? 'ingest' : auth.record.surface;
          if (auth.grant.kind === 'surface') {
            diagSecureAgent = Boolean(auth.record.is_secure_model_agent);
          }
        } else {
          diagSurface = 'unauthenticated';
        }
      }
      const ruleResult = applyTokenRule(matched.rule, auth);
      if (!ruleResult.ok) {
        finalSpec = ruleResult.response;
        return finalSpec;
      }

      const cookie = req.cookies[SESSION_COOKIE_NAME] ?? null;
      const signInCookie = req.cookies[SIGN_IN_COOKIE_NAME] ?? null;
      const isHttps = req.headers['x-forwarded-proto'] === 'https';
      let dashboardUnlocked = false;
      let unlockedFacts: UnlockFacts | null = null;
      if (
        matched.requireUnlockedDashboard &&
        (ruleResult.kind === 'dashboard' ||
          (ruleResult.kind === 'dashboard_or_cli' && ruleResult.record.surface === 'dashboard'))
      ) {
        if (!cookie) {
          finalSpec = errorResponse('unlock_required', 'Dashboard unlock required');
          return finalSpec;
        }
        const chk = await rt.unlock.checkSession(cookie, false);
        if (!chk.unlocked) {
          finalSpec = errorResponse('unlock_required', 'Dashboard unlock required');
          return finalSpec;
        }
        dashboardUnlocked = true;
        unlockedFacts = { unlocked: chk.unlocked, fresh_touch: chk.fresh_touch };
        if (matched.requireFreshTouch && !chk.fresh_touch) {
          finalSpec = errorResponse('fresh_touch_required', 'Fresh touch required');
          return finalSpec;
        }
      }

      // 4. Read and validate body (if any) under the route's byte cap.
      let body: unknown;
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
        if (diag) {
          diagBodyForShape = parsed;
          if (parsed && typeof parsed === 'object' && 'turn' in parsed) {
            const rawT = (parsed as { readonly turn?: unknown }).turn;
            if (rawT && typeof rawT === 'object' && 'session_kind' in rawT) {
              const sk = (rawT as { readonly session_kind?: unknown }).session_kind;
              if (typeof sk === 'string') diagSessionKind = sk;
            }
          }
        }
        body = matched.validateBody(parsed);
      }

      // 5. Finalize the rule's proof without saving a session renewal.
      let proof: unknown = {};
      if (ruleResult.kind === 'health') {
        proof = { full: ruleResult.full };
      } else if (ruleResult.kind === 'ingest') {
        if ((body as IngestEnvelopeBody).source !== ruleResult.source) {
          finalSpec = errorResponse('forbidden', 'Ingest token scoped to different source');
          return finalSpec;
        }
        proof = { source: ruleResult.source, record: ruleResult.record };
      } else if (ruleResult.kind === 'dashboard_or_cli') {
        proof = { surface: ruleResult.record.surface };
      } else if (ruleResult.kind === 'dashboard' && unlockedFacts) {
        proof = {
          caller: {
            token: ruleResult.record,
            turn: vouchTurn(ruleResult.record, unlockedFacts),
            unlock: unlockedFacts,
          },
        };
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
        if (diag && !diagSessionKind && rawTurn) diagSessionKind = rawTurn.session_kind;
        proof = { caller: { token: ruleResult.record, turn: rawTurn, unlock } };
      }

      // 6. Call the row's handler with only what the rule proved.
      const spec = await (matched.handle as (ctx: HandlerContext) => Promise<HttpResponseSpec>)({
        rt,
        proof,
        params,
        query: req.query,
        body,
        cookie,
        signInCookie,
        isHttps,
      });

      // 7. Renew an active dashboard session in its own step after success (best-effort).
      if (dashboardUnlocked && cookie && spec.status === 200 && !spec.headers?.['Set-Cookie']) {
        try {
          const { renewed } = await rt.unlock.checkSession(cookie, true);
          if (renewed) {
            finalSpec = {
              ...spec,
              headers: {
                ...spec.headers,
                'Set-Cookie': sessionCookieHeader(rt, cookie, isHttps),
              },
            };
            return finalSpec;
          }
        } catch {
          console.error('[olympus-engine] session renewal failed');
        }
      }
      finalSpec = spec;
      return finalSpec;
    } catch (err) {
      if (matched?.errorPolicy === 'sign_in_page') {
        finalSpec = SIGN_IN_REFUSED_RESPONSE;
        return finalSpec;
      }
      if (err instanceof BodyTooLargeError) {
        finalSpec = {
          status: 400,
          closeConnection: true,
          body: {
            ok: false,
            error: { code: 'bad_request', message: 'Request body exceeds maximum allowed size' },
          },
        };
        return finalSpec;
      }
      if (err instanceof EngineApiError) {
        finalSpec =
          matched?.errorPolicy === 'code_only'
            ? errorResponse(err.code, FIXED_ERROR_MESSAGES[err.code])
            : errorResponse(err.code, err.message, err.detail);
        return finalSpec;
      }
      if (isModelCallError(err)) {
        console.error(
          '[olympus-engine] model error on',
          matched?.pattern ?? 'request',
          err.kind,
          err.model_short_name,
          err.message,
        );
        if (err.kind === 'cap_reached') {
          finalSpec = errorResponse(
            'spending_cap_reached',
            FIXED_ERROR_MESSAGES.spending_cap_reached,
          );
          return finalSpec;
        }
        finalSpec = errorResponse(
          'model_error',
          matched?.errorPolicy === 'code_only' ? FIXED_ERROR_MESSAGES.model_error : err.message,
        );
        return finalSpec;
      }
      if (
        err instanceof RangeError ||
        (err instanceof Error &&
          (err.message.startsWith('Invalid ') || err.message.startsWith('call_id does not match')))
      ) {
        const safeMsg = err.message.startsWith('call_id does not match')
          ? 'call_id does not match caller scope or input'
          : err.message;
        finalSpec = errorResponse(
          'bad_request',
          matched?.errorPolicy === 'code_only' ? FIXED_ERROR_MESSAGES.bad_request : safeMsg,
        );
        return finalSpec;
      }
      const errTag = err instanceof Error ? err.name : typeof err;
      const rawCode =
        err && typeof err === 'object' && 'code' in err
          ? (err as { readonly code?: unknown }).code
          : undefined;
      const safeCode =
        typeof rawCode === 'string' && /^[a-zA-Z0-9_.-]{1,40}$/.test(rawCode) ? rawCode : null;
      console.error(
        '[olympus-engine] unexpected error on',
        matched?.pattern ?? 'request',
        safeCode ? `${errTag}:${safeCode}` : errTag,
      );
      finalSpec = errorResponse('internal_error', FIXED_ERROR_MESSAGES.internal_error);
      return finalSpec;
    } finally {
      if (diag && finalSpec) {
        const now = Date.now();
        diag.record({
          ts: now,
          method: req.method,
          route: matched?.pattern ?? 'unmatched',
          status: finalSpec.status,
          duration_ms: Math.max(0, now - startedAt),
          ...(diagSurface ? { surface: diagSurface } : {}),
          ...(diagSecureAgent !== undefined ? { secure_agent: diagSecureAgent } : {}),
          ...(diagSessionKind ? { session_kind: diagSessionKind } : {}),
          ...summarizeRequestShape(diagBodyForShape),
          ...summarizeResponseMetrics(finalSpec),
        });
      }
    }
  };
}
