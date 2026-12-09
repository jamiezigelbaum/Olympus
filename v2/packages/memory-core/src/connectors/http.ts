// Signed connector HTTP client with stall timers, retries, and typed outcomes
// (Plan 9, R34, freeze review B). Connectors never read credentials or call global fetch.

import type {
  ConnectorHttpRequest,
  ConnectorHttpResponse,
  SourceAuthSpec,
} from '../contracts/connector.ts';
import type { CredentialStore } from '../contracts/credential-store.ts';
import type { Limits } from '../limits.ts';
import { apiKeyCredentialKey, oauthAccessKey, refreshOAuth2Token } from './oauth.ts';

export interface ConnectorHttpDeps {
  readonly accountId: string;
  readonly auth: SourceAuthSpec;
  readonly credentialStore: CredentialStore;
  readonly limits: Limits;
  readonly signal: AbortSignal;
  readonly nowMs: () => number;
}

function parseRetryAfterMs(val: string | null, nowMs: number): number | null {
  if (!val) return null;
  const secs = Number(val);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1_000);
  const ts = Date.parse(val);
  return Number.isFinite(ts) ? Math.max(0, ts - nowMs) : null;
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

async function readWithStall(
  res: Response,
  stallMs: number,
  outer: AbortSignal,
): Promise<Uint8Array> {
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
      void reader.cancel('stall timeout');
    }, stallMs);
  };
  const onAbort = (): void => {
    void reader.cancel('aborted');
  };
  outer.addEventListener('abort', onAbort, { once: true });
  reset();
  try {
    for (let step = await reader.read(); !step.done; step = await reader.read()) {
      reset();
      chunks.push(step.value);
      total += step.value.byteLength;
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
      readonly token?: string;
    }
  | { readonly ok: false; readonly response: ConnectorHttpResponse };

const badReq = (message: string): SignResult => ({
  ok: false,
  response: { outcome: 'item_bad', status: 400, message },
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

export function createConnectorHttp(
  deps: ConnectorHttpDeps,
): (req: ConnectorHttpRequest) => Promise<ConnectorHttpResponse> {
  async function sign(req: ConnectorHttpRequest, failedToken?: string): Promise<SignResult> {
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      return badReq('Invalid URL');
    }
    if (url.protocol === 'file:') return badReq('file: URLs refused');
    const headers: Record<string, string> = { ...(req.headers ?? {}) };
    if (deps.auth.kind === 'none' || deps.auth.kind === 'custom_session') {
      return { ok: true, url: url.toString(), headers };
    }
    if (deps.auth.kind === 'api_key') {
      const rec = await deps.credentialStore.get(apiKeyCredentialKey(deps.accountId));
      if (!rec) return authFail('API key missing');
      const val = `${deps.auth.placement.prefix ?? ''}${rec.secret}`;
      if (deps.auth.placement.in === 'header') headers[deps.auth.placement.name] = val;
      else url.searchParams.set(deps.auth.placement.name, val);
      return { ok: true, url: url.toString(), headers };
    }
    const rec = await deps.credentialStore.get(oauthAccessKey(deps.accountId));
    const fresh =
      rec &&
      rec.secret !== failedToken &&
      (rec.metadata?.expires_at === undefined || rec.metadata.expires_at > deps.nowMs())
        ? rec.secret
        : await refreshOAuth2Token(deps.auth, deps.credentialStore, deps.accountId, {
            limits: deps.limits,
            nowMs: deps.nowMs,
            failedToken,
            signal: deps.signal,
          });
    if (!fresh) return authFail('OAuth expired');
    headers.authorization = `Bearer ${fresh}`;
    return { ok: true, url: url.toString(), headers, token: fresh };
  }

  return async (req) => {
    const outer = req.signal ? AbortSignal.any([deps.signal, req.signal]) : deps.signal;
    let refreshed = false;
    let failedToken: string | undefined;

    for (let attempt = 0; attempt <= deps.limits.CONNECTOR_HTTP_MAX_RETRIES; attempt += 1) {
      const signed = await sign(req, failedToken);
      if (!signed.ok) return signed.response;
      const body = req.body instanceof Uint8Array ? Buffer.from(req.body) : req.body;
      const backoff = Math.min(
        deps.limits.WORK_RETRY_MAX_MS,
        deps.limits.WORK_RETRY_BASE_MS * 2 ** attempt,
      );
      let res: Response;
      try {
        res = await fetch(signed.url, {
          method: req.method,
          headers: signed.headers,
          body,
          signal: AbortSignal.any([
            outer,
            AbortSignal.timeout(deps.limits.CONNECTOR_HTTP_STALL_MS),
          ]),
        });
      } catch (err) {
        if (outer.aborted || attempt >= deps.limits.CONNECTOR_HTTP_MAX_RETRIES) {
          return transientErr(null, err instanceof Error ? err.message : 'Network error');
        }
        await sleepAbortable(backoff, outer);
        continue;
      }

      if (res.status === 401 && deps.auth.kind === 'oauth2' && !refreshed) {
        refreshed = true;
        failedToken = signed.token;
        attempt -= 1;
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        return { outcome: 'auth_expired', status: res.status, message: 'Authentication expired' };
      }
      if (res.status === 429) {
        return {
          outcome: 'rate_limited',
          status: res.status,
          retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after'), deps.nowMs()),
          message: 'Rate limited',
        };
      }
      if (res.status >= 500) {
        if (attempt < deps.limits.CONNECTOR_HTTP_MAX_RETRIES && !outer.aborted) {
          await sleepAbortable(backoff, outer);
          continue;
        }
        return transientErr(res.status, `Upstream error (${res.status})`);
      }
      if (res.status >= 400) {
        return {
          outcome: 'item_bad',
          status: res.status,
          message: `Request rejected (${res.status})`,
        };
      }
      try {
        const bytes = await readWithStall(res, deps.limits.CONNECTOR_HTTP_STALL_MS, outer);
        const headers: Record<string, string> = {};
        res.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        return {
          outcome: 'ok',
          status: res.status,
          headers,
          bodyText: new TextDecoder().decode(bytes),
          bodyBytes: bytes,
        };
      } catch (err) {
        if (attempt < deps.limits.CONNECTOR_HTTP_MAX_RETRIES && !outer.aborted) continue;
        return transientErr(res.status, err instanceof Error ? err.message : 'Stream stalled');
      }
    }
    return transientErr(null, 'Retries exhausted');
  };
}
