// Signed connector HTTP client with origin enforcement, stall timers, retries, and typed outcomes
// (Plan 9, R34, freeze review B, L0 Amendments 17 & 21). Connectors never read credentials or call global fetch.

import {
  checkConnectorUrl,
  type ConnectorHttpRequest,
  type ConnectorHttpResponse,
  type SourceAuthSpec,
  type SourceHttpSpec,
} from '../contracts/connector.ts';
import type { CredentialStore } from '../contracts/credential-store.ts';
import type { Limits } from '../limits.ts';
import { apiKeyCredentialKey, oauthAccessKey, refreshOAuth2TokenDetailed } from './oauth.ts';

export interface ConnectorHttpDeps {
  readonly accountId: string;
  readonly auth: SourceAuthSpec;
  readonly httpSpec?: SourceHttpSpec;
  readonly credentialStore: CredentialStore;
  readonly limits: Limits;
  readonly signal: AbortSignal;
  readonly nowMs: () => number;
  readonly maxBytes: number;
}

export class ResponseTooLargeError extends Error {
  constructor() {
    super('Response exceeded maximum byte limit');
    this.name = 'ResponseTooLargeError';
  }
}

const MAX_RESET_WAIT_MS = 3_600_000; // number-ok: 1-hour ceiling on x-rate-limit-reset wait

function parseRetryAfterMs(
  val: string | null,
  nowMs: number,
  resetEpochSec?: string | null,
): number | null {
  if (val) {
    const secs = Number(val);
    if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1_000);
    const ts = Date.parse(val);
    if (Number.isFinite(ts)) return Math.max(0, ts - nowMs);
  }
  if (resetEpochSec) {
    const reset = Number(resetEpochSec);
    if (Number.isFinite(reset) && reset > 0) {
      const waitMs = Math.round(reset * 1_000 - nowMs);
      return Math.min(MAX_RESET_WAIT_MS, Math.max(1_000, waitMs));
    }
  }
  return null;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', done);
      resolve();
    }, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

function hasHeaderCaseInsensitive(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): boolean {
  if (!headers) return false;
  const target = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === target);
}

async function readWithStall(
  res: Response,
  stallMs: number,
  outer: AbortSignal,
  maxBytes: number,
  reqAbort: AbortController,
): Promise<Uint8Array> {
  const rawLen = res.headers.get('content-length');
  if (rawLen !== null) {
    const contentLen = Number(rawLen);
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      reqAbort.abort();
      await res.body?.cancel('too_large').catch(() => undefined);
      throw new ResponseTooLargeError();
    }
  }
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reset = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      reqAbort.abort();
      void reader.cancel('stall timeout');
    }, stallMs);
  };
  const onAbort = (): void => {
    reqAbort.abort();
    void reader.cancel('aborted');
  };
  outer.addEventListener('abort', onAbort, { once: true });
  reset();
  try {
    for (let step = await reader.read(); !step.done; step = await reader.read()) {
      reset();
      total += step.value.byteLength;
      if (total > maxBytes) {
        reqAbort.abort();
        await reader.cancel('too_large').catch(() => undefined);
        throw new ResponseTooLargeError();
      }
      chunks.push(step.value);
    }
    if (stalled) throw new Error('Connector HTTP response stalled');
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    outer.removeEventListener('abort', onAbort);
  }
  return Buffer.concat(chunks, total);
}

type SignResult =
  | {
      readonly ok: true;
      readonly url: string;
      readonly headers: Record<string, string>;
      readonly signed: boolean;
      readonly token?: string;
    }
  | { readonly ok: false; readonly response: ConnectorHttpResponse };

const badReq = (message: string, status = 0): SignResult => ({
  ok: false,
  response: { outcome: 'item_bad', status, message },
});
const authFail = (message: string): SignResult => ({
  ok: false,
  response: { outcome: 'auth_expired', status: 401, message },
});
const transientErr = (status: number | null, message: string): ConnectorHttpResponse => ({
  outcome: 'transient',
  status,
  message,
});

export interface ConnectorHttpExecution {
  readonly response: ConnectorHttpResponse;
  readonly oversizedSuccess: boolean;
}

const plainExec = (response: ConnectorHttpResponse): ConnectorHttpExecution => ({
  response,
  oversizedSuccess: false,
});

export function createConnectorHttpDetailed(
  deps: ConnectorHttpDeps,
): (req: ConnectorHttpRequest) => Promise<ConnectorHttpExecution> {
  async function sign(req: ConnectorHttpRequest, failedToken?: string): Promise<SignResult> {
    const checked = checkConnectorUrl(deps.httpSpec, req.url);
    if (!checked.ok) return badReq(checked.reason, 0);
    const url = new URL(req.url);
    const headers: Record<string, string> = { ...(req.headers ?? {}) };

    if (deps.auth.kind === 'none' || deps.auth.kind === 'custom_session') {
      return { ok: true, url: url.href, headers, signed: false };
    }
    if (deps.auth.kind === 'api_key') {
      const { placement } = deps.auth;
      if (placement.in === 'header' && hasHeaderCaseInsensitive(req.headers, placement.name)) {
        return badReq(
          `connector request to host "${url.hostname}" must not set sign-in header "${placement.name}"`,
        );
      }
      if (placement.in === 'query' && url.searchParams.has(placement.name)) {
        return badReq(
          `connector request to host "${url.hostname}" must not set sign-in query parameter "${placement.name}"`,
        );
      }
      if (!checked.signed) return { ok: true, url: url.href, headers, signed: false };
      const rec = await deps.credentialStore.get(apiKeyCredentialKey(deps.accountId));
      if (!rec) return authFail('API key missing');
      const val = `${placement.prefix ?? ''}${rec.secret}`;
      if (placement.in === 'header') headers[placement.name] = val;
      else url.searchParams.set(placement.name, val);
      return { ok: true, url: url.href, headers, signed: true };
    }
    if (hasHeaderCaseInsensitive(req.headers, 'authorization')) {
      return badReq(
        `connector request to host "${url.hostname}" must not set sign-in header "Authorization"`,
      );
    }
    if (!checked.signed) return { ok: true, url: url.href, headers, signed: false };
    const rec = await deps.credentialStore.get(oauthAccessKey(deps.accountId));
    let fresh: string | null = null;
    if (
      rec &&
      rec.secret !== failedToken &&
      (rec.metadata?.expires_at === undefined || rec.metadata.expires_at > deps.nowMs())
    ) {
      fresh = rec.secret;
    } else {
      const refreshedRes = await refreshOAuth2TokenDetailed(
        deps.auth,
        deps.credentialStore,
        deps.accountId,
        {
          limits: deps.limits,
          nowMs: deps.nowMs,
          failedToken,
          signal: deps.signal,
        },
      );
      if (refreshedRes.kind === 'ok') {
        fresh = refreshedRes.token;
      } else if (refreshedRes.kind === 'transient') {
        if (refreshedRes.status === 429) {
          return {
            ok: false,
            response: {
              outcome: 'rate_limited',
              status: 429,
              retryAfterMs: refreshedRes.retryAfterMs ?? null,
              message: refreshedRes.message,
            },
          };
        }
        return {
          ok: false,
          response: transientErr(refreshedRes.status, refreshedRes.message),
        };
      } else {
        return authFail('OAuth expired');
      }
    }
    if (!fresh) return authFail('OAuth expired');
    headers.authorization = `Bearer ${fresh}`;
    return { ok: true, url: url.href, headers, signed: true, token: fresh };
  }

  return async (req) => {
    const outer = req.signal ? AbortSignal.any([deps.signal, req.signal]) : deps.signal;
    let refreshed = false;
    let failedToken: string | undefined;

    for (let attempt = 0; attempt <= deps.limits.CONNECTOR_HTTP_MAX_RETRIES; attempt += 1) {
      const signed = await sign(req, failedToken);
      if (!signed.ok) return plainExec(signed.response);
      const body = req.body instanceof Uint8Array ? Buffer.from(req.body) : req.body;
      const backoff = Math.min(
        deps.limits.WORK_RETRY_MAX_MS,
        deps.limits.WORK_RETRY_BASE_MS * 2 ** attempt,
      );
      const reqAbort = new AbortController();
      let res: Response;
      try {
        res = await fetch(signed.url, {
          method: req.method,
          headers: signed.headers,
          body,
          redirect: 'manual',
          signal: AbortSignal.any([
            outer,
            reqAbort.signal,
            AbortSignal.timeout(deps.limits.CONNECTOR_HTTP_STALL_MS),
          ]),
        });
      } catch (err) {
        if (outer.aborted || attempt >= deps.limits.CONNECTOR_HTTP_MAX_RETRIES) {
          return plainExec(
            transientErr(null, err instanceof Error ? err.message : 'Network error'),
          );
        }
        await sleepAbortable(backoff, outer);
        continue;
      }

      if (res.status === 401 && signed.signed && deps.auth.kind === 'oauth2' && !refreshed) {
        refreshed = true;
        failedToken = signed.token;
        attempt -= 1;
        continue;
      }
      if (res.status === 401) {
        return plainExec({
          outcome: 'auth_expired',
          status: res.status,
          message: 'Authentication expired',
        });
      }
      if (res.status === 403) {
        let snippet = '';
        try {
          snippet = (await res.text()).slice(0, 4_096); // number-ok: bounded 403 reason probe
        } catch {
          // Ignore unread error body.
        }
        if (/rateLimitExceeded|userRateLimitExceeded|quotaExceeded|rate_limit/i.test(snippet)) {
          return plainExec({
            outcome: 'rate_limited',
            status: 403,
            retryAfterMs: parseRetryAfterMs(
              res.headers.get('retry-after'),
              deps.nowMs(),
              res.headers.get('x-rate-limit-reset'),
            ),
            message: 'Rate limited (403)',
          });
        }
        return plainExec({
          outcome: 'item_bad',
          status: 403,
          message: 'Request forbidden (403)',
        });
      }
      if (res.status === 429) {
        return plainExec({
          outcome: 'rate_limited',
          status: res.status,
          retryAfterMs: parseRetryAfterMs(
            res.headers.get('retry-after'),
            deps.nowMs(),
            res.headers.get('x-rate-limit-reset'),
          ),
          message: 'Rate limited',
        });
      }
      if (res.status >= 500) {
        if (attempt < deps.limits.CONNECTOR_HTTP_MAX_RETRIES && !outer.aborted) {
          await sleepAbortable(backoff, outer);
          continue;
        }
        return plainExec(transientErr(res.status, `Upstream error (${res.status})`));
      }
      if (res.status >= 400) {
        let extra = '';
        if (res.status === 409) {
          try {
            const snippet = (await res.text()).slice(0, 2_048); // number-ok: bounded 409 reason probe (e.g. cursor reset)
            const lower = snippet.toLowerCase();
            if (lower.includes('reset')) extra = ': reset';
            else if (lower.includes('not_found')) extra = ': not_found';
          } catch {
            // Ignore unread error body.
          }
        }
        return plainExec({
          outcome: 'item_bad',
          status: res.status,
          message: `Request rejected (${res.status})${extra}`,
        });
      }
      try {
        const bytes = await readWithStall(
          res,
          deps.limits.CONNECTOR_HTTP_STALL_MS,
          outer,
          deps.maxBytes,
          reqAbort,
        );
        const headers: Record<string, string> = {};
        res.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        return plainExec({
          outcome: 'ok',
          status: res.status,
          headers,
          bodyText: new TextDecoder().decode(bytes),
          bodyBytes: bytes,
        });
      } catch (err) {
        if (err instanceof ResponseTooLargeError) {
          return {
            response: {
              outcome: 'item_bad',
              status: 413,
              message: 'Response too large: exceeded maximum byte limit',
            },
            oversizedSuccess: res.status >= 200 && res.status < 300,
          };
        }
        if (attempt < deps.limits.CONNECTOR_HTTP_MAX_RETRIES && !outer.aborted) {
          await sleepAbortable(backoff, outer);
          continue;
        }
        return plainExec(
          transientErr(res.status, err instanceof Error ? err.message : 'Stream stalled'),
        );
      }
    }
    return plainExec(transientErr(null, 'Retries exhausted'));
  };
}

export function createConnectorHttp(
  deps: ConnectorHttpDeps,
): (req: ConnectorHttpRequest) => Promise<ConnectorHttpResponse> {
  const run = createConnectorHttpDetailed(deps);
  return async (req) => (await run(req)).response;
}
