// Connector HTTP origin/signing enforcement and Amendment 21 conformance cases.
// Split from conformance/connector.ts so each conformance file stays well under the 800-line ceiling.

import { expect, test } from '../../../testkit.ts';
import {
  checkConnectorUrl,
  type ConnectorHttpRequest,
  type ConnectorHttpResponse,
  type SourceAuthSpec,
  type SourceHttpSpec,
} from '../src/contracts/connector.ts';
import { createScriptedConnectorContext, type ConnectorFactory } from './connector.ts';

const DEFAULT_SCRIPTED_OAUTH_TOKEN = 'scripted-oauth2-token';
const DEFAULT_SCRIPTED_API_KEY = 'scripted-api-key';

export type ScriptedHttpPrepResult =
  | { readonly ok: true; readonly request: ConnectorHttpRequest }
  | { readonly ok: false; readonly response: ConnectorHttpResponse };

function hasHeaderCaseInsensitive(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): boolean {
  if (!headers) return false;
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) return true;
  }
  return false;
}

/**
 * Enforces Amendment 21 on the scripted `ctx.http`:
 * - Checks `req.url` through `checkConnectorUrl(httpSpec, req.url)` (the sole address check).
 * - Refuses requests where the connector sets the sign-in header or query parameter itself.
 * - Attaches the scripted sign-in only for origins in `httpSpec.signed` (never `httpSpec.open`).
 * - Sends the request to the address as parsed (`parsed.href`), never to the raw text given.
 */
export function prepareScriptedHttpRequest(
  req: ConnectorHttpRequest,
  httpSpec: SourceHttpSpec | undefined,
  auth: SourceAuthSpec | undefined,
  scriptedCredential: string | undefined,
): ScriptedHttpPrepResult {
  const checked = checkConnectorUrl(httpSpec, req.url);
  if (!checked.ok) {
    return {
      ok: false,
      response: {
        outcome: 'item_bad',
        status: 0,
        message: checked.reason,
      },
    };
  }

  const parsed = new URL(req.url);
  const normalizedReq: ConnectorHttpRequest = { ...req, url: parsed.href };

  if (auth?.kind === 'oauth2') {
    if (hasHeaderCaseInsensitive(req.headers, 'authorization')) {
      return {
        ok: false,
        response: {
          outcome: 'item_bad',
          status: 0,
          message: `connector request to host "${parsed.hostname}" must not set sign-in header "Authorization"`,
        },
      };
    }
    if (checked.signed) {
      const token = scriptedCredential ?? DEFAULT_SCRIPTED_OAUTH_TOKEN;
      return {
        ok: true,
        request: {
          ...normalizedReq,
          headers: {
            ...(req.headers ?? {}),
            Authorization: `Bearer ${token}`,
          },
        },
      };
    }
    return { ok: true, request: normalizedReq };
  }

  if (auth?.kind === 'api_key') {
    const { placement } = auth;
    const value = `${placement.prefix ?? ''}${scriptedCredential ?? DEFAULT_SCRIPTED_API_KEY}`;
    if (placement.in === 'header') {
      if (hasHeaderCaseInsensitive(req.headers, placement.name)) {
        return {
          ok: false,
          response: {
            outcome: 'item_bad',
            status: 0,
            message: `connector request to host "${parsed.hostname}" must not set sign-in header "${placement.name}"`,
          },
        };
      }
      if (checked.signed) {
        return {
          ok: true,
          request: {
            ...normalizedReq,
            headers: {
              ...(req.headers ?? {}),
              [placement.name]: value,
            },
          },
        };
      }
      return { ok: true, request: normalizedReq };
    }

    if (parsed.searchParams.has(placement.name)) {
      return {
        ok: false,
        response: {
          outcome: 'item_bad',
          status: 0,
          message: `connector request to host "${parsed.hostname}" must not set sign-in query parameter "${placement.name}"`,
        },
      };
    }
    if (checked.signed) {
      parsed.searchParams.set(placement.name, value);
      return {
        ok: true,
        request: {
          ...normalizedReq,
          url: parsed.href,
        },
      };
    }
    return { ok: true, request: normalizedReq };
  }

  return { ok: true, request: normalizedReq };
}

export function registerConnectorHttpConformance(makeConnector: ConnectorFactory): void {
  test('A21: scripted http enforces declared origins, sign-in isolation, and non-following redirects', async () => {
    const { connector } = await makeConnector();
    let handlerCalls = 0;
    const handle = createScriptedConnectorContext(connector.descriptor.sourceId, {
      auth: {
        kind: 'oauth2',
        authUrl: 'https://auth.example.com/authorize',
        tokenUrl: 'https://auth.example.com/token',
        scopes: ['read'],
        pkce: true,
        clientAuth: 'none',
      },
      http: {
        signed: ['https://api.example.com'],
        open: ['https://cdn.example.net'],
      },
      scriptedCredential: 'tok-conformance',
      httpHandler: (req): ConnectorHttpResponse => {
        handlerCalls += 1;
        if (req.url.includes('/redirect')) {
          return {
            outcome: 'ok',
            status: 302,
            headers: { location: 'https://undeclared.invalid/bounce' },
            bodyText: '',
          };
        }
        return { outcome: 'ok', status: 200, headers: {}, bodyText: '{}' };
      },
    });

    const bad = await handle.ctx.http({
      method: 'GET',
      url: 'https://undeclared.invalid/secret/path?token=leaked',
    });
    expect(bad.outcome).toBe('item_bad');
    if (bad.outcome === 'item_bad') {
      expect(bad.message).toContain('undeclared.invalid');
      expect(bad.message).not.toContain('/secret/path');
      expect(bad.message).not.toContain('token=leaked');
    }
    expect(handlerCalls).toBe(0);
    expect(handle.httpCalls).toHaveLength(0);

    const collision = await handle.ctx.http({
      method: 'GET',
      url: 'https://api.example.com/v1/items',
      headers: { authorization: 'Bearer forged' },
    });
    expect(collision.outcome).toBe('item_bad');
    expect(handlerCalls).toBe(0);
    expect(handle.httpCalls).toHaveLength(0);

    const signedRes = await handle.ctx.http({
      method: 'GET',
      url: 'HTTPS://API.Example.COM:443/v1/../v2/items',
    });
    expect(signedRes.outcome).toBe('ok');
    expect(handle.httpCalls[0]?.url).toBe('https://api.example.com/v2/items');
    expect(handle.httpCalls[0]?.headers?.Authorization).toBe('Bearer tok-conformance');

    const openRes = await handle.ctx.http({
      method: 'GET',
      url: 'https://cdn.example.net/media/1.png',
    });
    expect(openRes.outcome).toBe('ok');
    expect(handle.httpCalls[1]?.headers?.Authorization).toBeUndefined();

    const redirectRes = await handle.ctx.http({
      method: 'GET',
      url: 'https://api.example.com/redirect',
    });
    expect(redirectRes.outcome).toBe('ok');
    if (redirectRes.outcome === 'ok') {
      expect(redirectRes.status).toBe(302);
      expect(redirectRes.headers.location).toBe('https://undeclared.invalid/bounce');
    }
    expect(handlerCalls).toBe(3);
    expect(handle.httpCalls).toHaveLength(3);

    // Descriptor with no http: every call is item_bad and the handler is never called.
    let noHttpHandlerCalls = 0;
    const noHttpHandle = createScriptedConnectorContext(connector.descriptor.sourceId, {
      httpHandler: (): ConnectorHttpResponse => {
        noHttpHandlerCalls += 1;
        return { outcome: 'ok', status: 200, headers: {}, bodyText: '{}' };
      },
    });
    expect(
      (await noHttpHandle.ctx.http({ method: 'GET', url: 'https://api.example.com/v1/items' }))
        .outcome,
    ).toBe('item_bad');
    expect(
      (await noHttpHandle.ctx.http({ method: 'GET', url: 'http://127.0.0.1:8123/ping' })).outcome,
    ).toBe('item_bad');
    expect(noHttpHandlerCalls).toBe(0);
    expect(noHttpHandle.httpCalls).toHaveLength(0);
  });
}
