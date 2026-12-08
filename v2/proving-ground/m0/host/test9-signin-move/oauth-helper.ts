/**
 * Shared OAuth2 token refresh + cheap authenticated probe helper for M0 Test 9.
 *
 * Maps every provider error to a closed SigninCode enum and NEVER prints, logs,
 * or returns raw tokens or provider response text.
 */

import type { SigninCode } from './schema.ts';

export interface OAuthRefreshOutcome {
  ok: boolean;
  code: SigninCode;
  accessToken?: string;
  rotatedRefreshToken?: string;
}

export async function refreshOAuthToken(options: {
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  refreshToken: string;
  exchangeVia?: 'publisher_endpoint';
  publisherRefreshUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<OAuthRefreshOutcome> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000);

  try {
    let resp: Response;
    if (options.exchangeVia === 'publisher_endpoint') {
      const url = options.publisherRefreshUrl ?? 'https://auth.olympusplugin.ai/exchange/google/refresh';
      resp = await fetchImpl(url, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: options.refreshToken }),
        signal: controller.signal,
      });
    } else {
      const body = new URLSearchParams();
      body.set('grant_type', 'refresh_token');
      body.set('refresh_token', options.refreshToken);
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      };
      if (options.clientSecret) {
        headers.Authorization = `Basic ${Buffer.from(`${options.clientId}:${options.clientSecret}`).toString('base64')}`;
      } else {
        body.set('client_id', options.clientId);
      }
      resp = await fetchImpl(options.tokenUrl, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      });
    }

    const rawText = await resp.text();
    let parsed: Record<string, unknown> | undefined;
    try {
      const val = JSON.parse(rawText);
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        parsed = val as Record<string, unknown>;
      }
    } catch {
      parsed = undefined;
    }

    if (!resp.ok) {
      const errField = typeof parsed?.error === 'string' ? parsed.error.toLowerCase() : '';
      if (errField === 'invalid_grant') return { ok: false, code: 'oauth_invalid_grant' };
      if (errField === 'invalid_client' || errField === 'unauthorized_client') {
        return { ok: false, code: 'oauth_invalid_client' };
      }
      return { ok: false, code: 'oauth_refresh_http_error' };
    }

    const accessToken = typeof parsed?.access_token === 'string' ? parsed.access_token.trim() : '';
    if (!accessToken) return { ok: false, code: 'oauth_refresh_http_error' };
    const rotated = typeof parsed?.refresh_token === 'string' && parsed.refresh_token.trim().length > 0
      ? parsed.refresh_token.trim()
      : undefined;

    return {
      ok: true,
      code: 'ok',
      accessToken,
      ...(rotated ? { rotatedRefreshToken: rotated } : {}),
    };
  } catch (err) {
    const isAbort = (err instanceof Error && err.name === 'AbortError') || controller.signal.aborted;
    return { ok: false, code: isAbort ? 'oauth_refresh_timeout' : 'oauth_refresh_network_error' };
  } finally {
    clearTimeout(timer);
  }
}

export async function cheapBearerGet(options: {
  url: string;
  accessToken: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; code: SigninCode }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000);
  try {
    const resp = await fetchImpl(options.url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${options.accessToken}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    // Discard body completely; only status determines code.
    await resp.arrayBuffer().catch(() => undefined);
    if (resp.ok) return { ok: true, code: 'ok' };
    if (resp.status === 401) return { ok: false, code: 'api_unauthorized' };
    if (resp.status === 403) return { ok: false, code: 'api_forbidden' };
    if (resp.status === 429) return { ok: false, code: 'api_rate_limited' };
    return { ok: false, code: 'api_http_error' };
  } catch {
    return { ok: false, code: 'api_network_error' };
  } finally {
    clearTimeout(timer);
  }
}
