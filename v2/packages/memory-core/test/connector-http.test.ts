// L0 Amendment 21 unit tests: scripted ctx.http enforcement and optional SourceDescriptor.http
// fail-closed behaviour. Runs green under both `bun test` and `node --test`.

import { describe, expect, test } from '../../../testkit.ts';
import { createScriptedConnectorContext } from '../conformance/connector.ts';
import { type ConnectorHttpResponse, type SourceDescriptor } from '../src/index.ts';

describe('Amendment 21 (2/2): scripted ConnectorContext.http enforcement', () => {
  test('attaches sign-in on signed origins, omits on open origins, refuses undeclared and sign-in collisions, and never follows redirects', async () => {
    let handlerCalls = 0;
    const oauthHandle = createScriptedConnectorContext('synthetic-oauth', {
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
        open: ['https://*.cdn.example.net'],
      },
      scriptedCredential: 'secret-oauth-token',
      httpHandler: (req): ConnectorHttpResponse => {
        handlerCalls += 1;
        if (req.url === 'https://api.example.com/bounce') {
          return {
            outcome: 'ok',
            status: 302,
            headers: { location: 'https://evil.test/steal' },
            bodyText: '',
          };
        }
        return { outcome: 'ok', status: 200, headers: {}, bodyText: '{"ok":true}' };
      },
    });

    // 1. Signed origin receives Authorization header.
    const signedRes = await oauthHandle.ctx.http({
      method: 'GET',
      url: 'https://api.example.com/v1/items',
      headers: { Accept: 'application/json' },
    });
    expect(signedRes.outcome).toBe('ok');
    expect(oauthHandle.httpCalls).toHaveLength(1);
    expect(oauthHandle.httpCalls[0]?.headers?.Authorization).toBe('Bearer secret-oauth-token');
    expect(oauthHandle.httpCalls[0]?.headers?.Accept).toBe('application/json');

    // 2. Open origin receives NO Authorization header.
    const openRes = await oauthHandle.ctx.http({
      method: 'GET',
      url: 'https://img.cdn.example.net/photo.jpg',
    });
    expect(openRes.outcome).toBe('ok');
    expect(oauthHandle.httpCalls).toHaveLength(2);
    expect(oauthHandle.httpCalls[1]?.headers?.Authorization).toBeUndefined();

    // 3. Undeclared origin returns item_bad, nothing sent, message names host and never path/query.
    const undeclaredRes = await oauthHandle.ctx.http({
      method: 'GET',
      url: 'https://other.test/private/path?secret=leaked',
    });
    expect(undeclaredRes.outcome).toBe('item_bad');
    if (undeclaredRes.outcome === 'item_bad') {
      expect(undeclaredRes.message).toContain('other.test');
      expect(undeclaredRes.message).not.toContain('/private/path');
      expect(undeclaredRes.message).not.toContain('secret=leaked');
    }
    expect(handlerCalls).toBe(2);
    expect(oauthHandle.httpCalls).toHaveLength(2);

    // 4. Connector setting Authorization header itself is refused before sending.
    const headerCollision = await oauthHandle.ctx.http({
      method: 'GET',
      url: 'https://api.example.com/v1/items',
      headers: { authorization: 'Bearer forged' },
    });
    expect(headerCollision.outcome).toBe('item_bad');
    expect(handlerCalls).toBe(2);
    expect(oauthHandle.httpCalls).toHaveLength(2);

    // 5. Redirect comes back as a response and nothing follows it.
    const redirectRes = await oauthHandle.ctx.http({
      method: 'GET',
      url: 'https://api.example.com/bounce',
    });
    expect(redirectRes.outcome).toBe('ok');
    if (redirectRes.outcome === 'ok') {
      expect(redirectRes.status).toBe(302);
      expect(redirectRes.headers.location).toBe('https://evil.test/steal');
    }
    expect(handlerCalls).toBe(3);
    expect(oauthHandle.httpCalls).toHaveLength(3);
  });

  test('enforces api_key header and query placement signing and collision refusals', async () => {
    const headerHandle = createScriptedConnectorContext('synthetic-apikey-header', {
      auth: {
        kind: 'api_key',
        label: 'API Key',
        placement: { in: 'header', name: 'X-Api-Key', prefix: 'Token ' },
      },
      http: {
        signed: ['https://api.example.com'],
        open: ['https://public.example.com'],
      },
      scriptedCredential: 'key-123',
    });

    expect(
      (await headerHandle.ctx.http({ method: 'GET', url: 'https://api.example.com/items' }))
        .outcome,
    ).toBe('ok');
    expect(headerHandle.httpCalls[0]?.headers?.['X-Api-Key']).toBe('Token key-123');

    expect(
      (await headerHandle.ctx.http({ method: 'GET', url: 'https://public.example.com/items' }))
        .outcome,
    ).toBe('ok');
    expect(headerHandle.httpCalls[1]?.headers?.['X-Api-Key']).toBeUndefined();

    const headerCollide = await headerHandle.ctx.http({
      method: 'GET',
      url: 'https://api.example.com/items',
      headers: { 'x-api-key': 'forged' },
    });
    expect(headerCollide.outcome).toBe('item_bad');
    expect(headerHandle.httpCalls).toHaveLength(2);

    const queryHandle = createScriptedConnectorContext('synthetic-apikey-query', {
      auth: {
        kind: 'api_key',
        label: 'API Key',
        placement: { in: 'query', name: 'api_key' },
      },
      http: {
        signed: ['https://api.example.com'],
        open: ['https://public.example.com'],
      },
      scriptedCredential: 'qkey-456',
    });

    expect(
      (await queryHandle.ctx.http({ method: 'GET', url: 'https://api.example.com/items?page=1' }))
        .outcome,
    ).toBe('ok');
    expect(new URL(queryHandle.httpCalls[0]!.url).searchParams.get('api_key')).toBe('qkey-456');

    expect(
      (
        await queryHandle.ctx.http({
          method: 'GET',
          url: 'https://public.example.com/items?page=1',
        })
      ).outcome,
    ).toBe('ok');
    expect(new URL(queryHandle.httpCalls[1]!.url).searchParams.has('api_key')).toBe(false);

    const queryCollide = await queryHandle.ctx.http({
      method: 'GET',
      url: 'https://api.example.com/items?api_key=forged&other=1',
    });
    expect(queryCollide.outcome).toBe('item_bad');
    if (queryCollide.outcome === 'item_bad') {
      expect(queryCollide.message).toContain('api.example.com');
      expect(queryCollide.message).not.toContain('forged');
      expect(queryCollide.message).not.toContain('other=1');
    }
    expect(queryHandle.httpCalls).toHaveLength(2);
  });

  test('sends requests to the address as parsed (never the raw text given) and supports loopback http signing rules', async () => {
    const receivedUrls: string[] = [];
    const handle = createScriptedConnectorContext('synthetic-parsed-url', {
      auth: {
        kind: 'oauth2',
        authUrl: 'https://auth.example.com/authorize',
        tokenUrl: 'https://auth.example.com/token',
        scopes: ['read'],
        pkce: true,
        clientAuth: 'none',
      },
      http: {
        signed: ['https://api.example.com', 'http://127.0.0.1:8123'],
        open: ['https://*.cdn.example.net', 'http://[::1]:8123'],
      },
      scriptedCredential: 'tok-loopback',
      httpHandler: (req): ConnectorHttpResponse => {
        receivedUrls.push(req.url);
        return { outcome: 'ok', status: 200, headers: {}, bodyText: '{}' };
      },
    });

    // Non-canonical case, default port, dot-segments, leading/trailing spaces, expanded IPv6.
    expect(
      (
        await handle.ctx.http({
          method: 'GET',
          url: 'HTTPS://API.Example.COM:443/v1/../v2/items?a=1',
        })
      ).outcome,
    ).toBe('ok');
    expect(
      (
        await handle.ctx.http({
          method: 'GET',
          url: '  https://IMG.cdn.example.net/a/../photo.jpg  ',
        })
      ).outcome,
    ).toBe('ok');
    expect(
      (
        await handle.ctx.http({
          method: 'GET',
          url: 'http://127.1:8123/local/signed',
        })
      ).outcome,
    ).toBe('ok');
    expect(
      (
        await handle.ctx.http({
          method: 'GET',
          url: 'http://[0:0:0:0:0:0:0:1]:8123/local/open',
        })
      ).outcome,
    ).toBe('ok');

    expect(receivedUrls).toEqual([
      'https://api.example.com/v2/items?a=1',
      'https://img.cdn.example.net/photo.jpg',
      'http://127.0.0.1:8123/local/signed',
      'http://[::1]:8123/local/open',
    ]);
    expect(handle.httpCalls.map((c) => c.url)).toEqual(receivedUrls);
    // Loopback http is signed ONLY when listed in `signed`.
    expect(handle.httpCalls[2]?.headers?.Authorization).toBe('Bearer tok-loopback');
    expect(handle.httpCalls[3]?.headers?.Authorization).toBeUndefined();

    // Same loopback address on another port and localhost over http are refused without calling handler.
    expect(
      (await handle.ctx.http({ method: 'GET', url: 'http://127.0.0.1:8124/nope' })).outcome,
    ).toBe('item_bad');
    expect(
      (await handle.ctx.http({ method: 'GET', url: 'http://localhost:8123/nope' })).outcome,
    ).toBe('item_bad');
    expect(receivedUrls).toHaveLength(4);
  });

  test('descriptor with no http compiles for every auth kind and refuses every ctx.http call as item_bad without calling handler', async () => {
    const base = {
      sourceId: 'synthetic-no-http',
      displayName: 'Synthetic No HTTP',
      logoSvg: '<svg/>',
      capabilities: {
        folders: false,
        conversations: false,
        labels: false,
        senders: false,
        media: false,
        children: false,
      },
      ruleGroupings: ['source'] as const,
      parts: [
        {
          partId: 'default',
          displayName: 'Default',
          recordKind: 'text' as const,
          freshness: {
            mode: 'interval' as const,
            intervalLimit: 'SYNC_INTERVAL_DAILY_MS' as const,
          },
          costModel: { kind: 'free' as const },
        },
      ],
    };

    // SourceDescriptor.http is optional for every auth kind (no conditional type).
    const descriptors: readonly SourceDescriptor[] = [
      { ...base, auth: { kind: 'none' } },
      {
        ...base,
        auth: {
          kind: 'oauth2',
          authUrl: 'https://auth.example.com/a',
          tokenUrl: 'https://auth.example.com/t',
          scopes: [],
          pkce: true,
          clientAuth: 'none',
        },
      },
      {
        ...base,
        auth: { kind: 'api_key', label: 'Key', placement: { in: 'header', name: 'X-Key' } },
      },
      { ...base, auth: { kind: 'custom_session', label: 'Session' } },
    ];

    for (const descriptor of descriptors) {
      expect(descriptor.http).toBeUndefined();
      let handlerCalls = 0;
      const handle = createScriptedConnectorContext(descriptor.sourceId, {
        auth: descriptor.auth,
        httpHandler: (): ConnectorHttpResponse => {
          handlerCalls += 1;
          return { outcome: 'ok', status: 200, headers: {}, bodyText: '{}' };
        },
      });
      expect(
        (await handle.ctx.http({ method: 'GET', url: 'https://api.example.com/v1/items' })).outcome,
      ).toBe('item_bad');
      expect(
        (await handle.ctx.http({ method: 'GET', url: 'http://127.0.0.1:8123/v1/items' })).outcome,
      ).toBe('item_bad');
      expect((await handle.ctx.http({ method: 'GET', url: 'file:///etc/passwd' })).outcome).toBe(
        'item_bad',
      );
      expect(handlerCalls).toBe(0);
      expect(handle.httpCalls).toHaveLength(0);
    }
  });
});
