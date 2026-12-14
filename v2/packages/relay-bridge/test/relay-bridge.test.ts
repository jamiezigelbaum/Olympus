import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import type { EngineSurfaceClient } from '@olympus/olympus/mcp-client';
import { createToolTable } from '@olympus/olympus/tools';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import {
  AUTHENTICATED_RESPONSE_HEADER,
  AUTH_BOUND,
  SURFACE_RESPONSE_HEADER,
  createRelayBridge,
  decodeBodyFrame,
  encodeBodyFrame,
  loadOrCreateInstallIdentity,
  startRelayConsentServer,
  verifyInstallMessage,
  verifyRegistrationPow,
  type RelaySocketLike,
} from '../src/index.ts';

function fakeClient(): {
  client: EngineSurfaceClient;
  calls: Array<{ verb: string; turn: unknown }>;
} {
  const calls: Array<{ verb: string; turn: unknown }> = [];
  const client: EngineSurfaceClient = {
    baseUrl: 'http://127.0.0.1:18760',
    surfaceKind: 'relay',
    async health() {
      return { reachable: true, status: 'ok', engine_version: '2.0.0-alpha.0' };
    },
    async decideApproval() {
      return { approval_id: 'a1', status: 'approved' as const };
    },
    async manageTyped(op, turn) {
      calls.push({ verb: 'manage', turn });
      return { status: 'done', action: 'status', summary: String(op.action), data: {} as never };
    },
    async limits() {
      return {
        engine_version: '2.0.0-alpha.0',
        limits: Object.entries(DEFAULT_LIMITS).map(([name, value]) => ({
          name: name as keyof typeof DEFAULT_LIMITS,
          value,
          defaultValue: value,
          overridden: false,
          requiresOwnerTapToRaise: false,
        })),
      };
    },
    async list(_input, turn) {
      calls.push({ verb: 'list', turn });
      return {
        status: 'done',
        kind: 'items',
        items: [],
        total_matching: 0,
        next_cursor: null,
        freshness: { sources: [], all_fresh: true },
      };
    },
    async read(_input, turn) {
      calls.push({ verb: 'read', turn });
      return {
        status: 'done',
        mode: 'items',
        items: [],
        omitted_secure_count: 1,
        freshness: { sources: [], all_fresh: true },
      };
    },
    async search(_input, turn) {
      calls.push({ verb: 'search', turn });
      return {
        status: 'done',
        hits: [],
        total_matching: 0,
        pool_capped: false,
        facets: { by_source: [], by_year: [], by_person: [], by_folder: [] },
        degraded: [],
        coverage: {
          searched_sources: [],
          pending_extract_count: 0,
          pending_judge_count: 0,
          parked_failure_count: 0,
          unreadable_count: 0,
          partial_extract_count: 0,
          names_only_match_count: 0,
          stale_accounts: [],
        },
        freshness: { sources: [], all_fresh: true },
      };
    },
    async answer(_input, turn) {
      calls.push({ verb: 'answer', turn });
      return {
        status: 'done',
        answer: 'Synthesized reply',
        secure: false,
        citations: [],
        coverage: {
          searched_sources: [],
          items_considered: 0,
          names_only_count: 0,
          pending_extract_count: 0,
          pending_judge_count: 0,
          parked_failure_count: 0,
          unreadable_count: 0,
          partial_extract_count: 0,
          names_only_match_count: 0,
          stale_accounts: [],
        },
        model_used: 'test',
        freshness: { sources: [], all_fresh: true },
      };
    },
    async manage(_op, turn) {
      calls.push({ verb: 'manage', turn });
      return { status: 'done', action: 'status', summary: 'ok', data: {} as never };
    },
  };
  return { client, calls };
}

function makeMockSocket() {
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  const sent: Array<string | Uint8Array> = [];
  let readyState = 1;
  const socket: RelaySocketLike & {
    emit(type: string, ev?: unknown): void;
    readonly sent: Array<string | Uint8Array>;
  } = {
    get readyState() {
      return readyState;
    },
    sent,
    send(data) {
      sent.push(data);
    },
    close() {
      readyState = 3;
      for (const fn of listeners.get('close') ?? []) fn({});
    },
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    emit(type, ev) {
      for (const fn of listeners.get(type) ?? []) fn(ev);
    },
  };
  return socket;
}

describe('@olympus/relay-bridge (M5)', () => {
  test('OAuth PKCE exchange, rotation, hashed persistence, and Streamable HTTP /mcp routing', async () => {
    await withTempDir('olympus-relay-oauth-', async (dir) => {
      const { client, calls } = fakeClient();
      const bridge = createRelayBridge({
        dataDir: dir,
        relayUrl: 'https://mcp.olympusplugin.ai',
        client,
        limits: DEFAULT_LIMITS,
        tools: createToolTable({ limits: DEFAULT_LIMITS }),
      });

      const reloaded = loadOrCreateInstallIdentity(dir);
      expect(reloaded.installId).toBe(bridge.identity.installId);
      expect(reloaded.installId).toMatch(/^[a-z2-7]{32}$/);

      const verifier = 'pkce-verifier-random-value-0123456789';
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const code = bridge.oauth.issueAuthCode({
        clientId: 'chatgpt-client',
        redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
        codeChallenge: challenge,
        surface: 'chatgpt',
      });
      expect(code.startsWith(`oly2c.${bridge.identity.installId}.`)).toBe(true);

      const tokResp = await bridge.handleRequest({
        method: 'POST',
        path: '/connect/token',
        headers: [['content-type', 'application/x-www-form-urlencoded']],
        body: Buffer.from(
          new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            client_id: 'chatgpt-client',
            redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
            code_verifier: verifier,
          }).toString(),
        ),
      });
      expect(tokResp.status).toBe(200);
      const tokJson = JSON.parse(Buffer.from(tokResp.body).toString('utf8')) as {
        access_token: string;
        refresh_token: string;
      };
      expect(tokJson.access_token.startsWith(`oly2.${bridge.identity.installId}.`)).toBe(true);
      expect(tokJson.refresh_token.startsWith(`oly2r.${bridge.identity.installId}.`)).toBe(true);

      // Persisted file stores SHA-256 digests only (never plaintext tokens).
      const persisted = readFileSync(join(dir, 'relay-tokens.json'), 'utf8');
      expect(persisted).not.toContain(tokJson.access_token);
      expect(persisted).not.toContain(tokJson.refresh_token);

      // Missing bearer -> 401
      const unauth = await bridge.handleRequest({
        method: 'POST',
        path: '/mcp',
        headers: [['content-type', 'application/json']],
        body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })),
      });
      expect(unauth.status).toBe(401);

      // Valid bearer -> tools/list + tools/call with remote_mcp + authenticated headers
      const listResp = await bridge.handleRequest({
        method: 'POST',
        path: '/mcp',
        headers: [
          ['content-type', 'application/json'],
          ['authorization', `Bearer ${tokJson.access_token}`],
        ],
        body: Buffer.from(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'olympus_list', arguments: { limit: 5 } },
          }),
        ),
      });
      expect(listResp.status).toBe(200);
      const hdrMap = new Map(listResp.headers);
      expect(hdrMap.get(AUTHENTICATED_RESPONSE_HEADER)).toBe('1');
      expect(hdrMap.get(SURFACE_RESPONSE_HEADER)).toBe('chatgpt');
      expect(calls).toHaveLength(1);
      expect(
        (calls[0]?.turn as { session_kind: string; supports_direct_send: boolean }).session_kind,
      ).toBe('owner_dm');
      expect((calls[0]?.turn as { supports_direct_send: boolean }).supports_direct_send).toBe(
        false,
      );

      // Refresh token rotation invalidates old refresh token
      const refResp = await bridge.handleRequest({
        method: 'POST',
        path: '/connect/token',
        headers: [['content-type', 'application/x-www-form-urlencoded']],
        body: Buffer.from(
          new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: tokJson.refresh_token,
            client_id: 'chatgpt-client',
          }).toString(),
        ),
      });
      expect(refResp.status).toBe(200);
      const replay = await bridge.handleRequest({
        method: 'POST',
        path: '/connect/token',
        headers: [['content-type', 'application/x-www-form-urlencoded']],
        body: Buffer.from(
          new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: tokJson.refresh_token,
            client_id: 'chatgpt-client',
          }).toString(),
        ),
      });
      expect(replay.status).toBe(400);
    });
  });

  test('WebSocket tunnel completes hello -> unregistered -> register+PoW -> ready -> surfaces -> HTTP multiplex', async () => {
    await withTempDir('olympus-relay-ws-', async (dir) => {
      const { client } = fakeClient();
      const sockets: ReturnType<typeof makeMockSocket>[] = [];
      const bridge = createRelayBridge({
        dataDir: dir,
        relayUrl: 'https://mcp.olympusplugin.ai',
        client,
        limits: { ...DEFAULT_LIMITS, WORK_RETRY_BASE_MS: 10 },
        tools: createToolTable({ limits: DEFAULT_LIMITS }),
        createSocket: () => {
          const s = makeMockSocket();
          sockets.push(s);
          return s;
        },
      });

      bridge.tunnel.start();
      expect(sockets).toHaveLength(1);
      const ws1 = sockets[0]!;
      const nonce1 = 'nonce-hello-1';
      ws1.emit('message', {
        data: JSON.stringify({ type: 'challenge', v: 2, nonce: nonce1, pow: 4, auth: AUTH_BOUND }),
      });
      const hello = JSON.parse(ws1.sent[0] as string) as {
        type: string;
        installId: string;
        sig: string;
      };
      expect(hello.type).toBe('hello');
      expect(
        verifyInstallMessage(
          bridge.identity.publicKey,
          'hello',
          nonce1,
          hello.installId,
          'mcp.olympusplugin.ai',
          hello.sig,
          AUTH_BOUND,
        ),
      ).toBe(true);

      // Relay says unregistered and closes -> bridge reconnects and registers with PoW!
      ws1.emit('message', {
        data: JSON.stringify({ type: 'error', code: 'unregistered', message: 'Register first' }),
      });
      ws1.close();
      await new Promise((r) => setTimeout(r, 40));
      expect(sockets).toHaveLength(2);

      const ws2 = sockets[1]!;
      const nonce2 = 'nonce-register-2';
      ws2.emit('message', {
        data: JSON.stringify({ type: 'challenge', v: 2, nonce: nonce2, pow: 6, auth: AUTH_BOUND }),
      });
      await new Promise((r) => setTimeout(r, 30));
      const reg = JSON.parse(ws2.sent[0] as string) as {
        type: string;
        installId: string;
        sig: string;
        pow: string;
      };
      expect(reg.type).toBe('register');
      expect(verifyRegistrationPow(6, nonce2, reg.installId, 'mcp.olympusplugin.ai', reg.pow)).toBe(
        true,
      );

      ws2.emit('message', {
        data: JSON.stringify({
          type: 'ready',
          installId: bridge.identity.installId,
          features: ['surfaces'],
        }),
      });
      expect(bridge.tunnel.status().state).toBe('ready');
      const surfacesFrame = JSON.parse(ws2.sent[1] as string) as { type: string; v: number };
      expect(surfacesFrame.type).toBe('surfaces');
      expect(surfacesFrame.v).toBe(1);

      // Multiplexed HTTP GET /healthz through tunnel frames!
      ws2.emit('message', {
        data: JSON.stringify({
          type: 'request',
          id: 7,
          method: 'GET',
          path: '/healthz',
          headers: [],
        }),
      });
      ws2.emit('message', { data: JSON.stringify({ type: 'end', id: 7 }) });
      await new Promise((r) => setTimeout(r, 20));
      const respHead = JSON.parse(ws2.sent[2] as string) as {
        type: string;
        id: number;
        status: number;
      };
      expect(respHead.type).toBe('response-head');
      expect(respHead.id).toBe(7);
      expect(respHead.status).toBe(200);
      const bodyFrame = decodeBodyFrame(ws2.sent[3] as Uint8Array);
      expect(bodyFrame?.id).toBe(7);
      expect(JSON.parse(Buffer.from(bodyFrame!.payload).toString('utf8')).status).toBe('ok');
      const endFrame = JSON.parse(ws2.sent[4] as string) as { type: string; id: number };
      expect(endFrame.type).toBe('end');
      expect(endFrame.id).toBe(7);

      // Also verify encodeBodyFrame round-trip
      const sample = encodeBodyFrame(9, new Uint8Array([1, 2, 3]));
      expect(decodeBodyFrame(sample)?.id).toBe(9);
      bridge.tunnel.stop();
    });
  });

  test('Loopback consent server approves pinned ChatGPT OAuth and completes /connect/token + /mcp', async () => {
    await withTempDir('olympus-relay-consent-', async (dir) => {
      const { client } = fakeClient();
      const bridge = createRelayBridge({
        dataDir: dir,
        relayUrl: 'https://mcp.olympusplugin.ai',
        client,
        limits: DEFAULT_LIMITS,
        tools: createToolTable({ limits: DEFAULT_LIMITS }),
      });
      const consent = await startRelayConsentServer({
        oauth: bridge.oauth,
        relayUrl: 'https://mcp.olympusplugin.ai',
        tunnel: bridge.tunnel,
        port: 0,
      });
      try {
        const base = `http://${consent.host}:${consent.port}`;
        const meta = await fetch(`${base}/.well-known/oauth-authorization-server`);
        expect(meta.status).toBe(200);
        const metaJson = (await meta.json()) as { authorization_endpoint: string };
        expect(metaJson.authorization_endpoint).toBe(
          'https://mcp.olympusplugin.ai/connect/authorize',
        );

        const verifier = 'consent-pkce-verifier-0123456789abcdefghijk';
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        const clientId = 'https://chatgpt.com/oauth/client.json';
        const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';

        // Unknown client rejected with 400
        const bad = await fetch(
          `${base}/connect/authorize?${new URLSearchParams({
            response_type: 'code',
            client_id: 'https://evil.example/client.json',
            redirect_uri: 'https://evil.example/cb',
            code_challenge: challenge,
            code_challenge_method: 'S256',
          })}`,
        );
        expect(bad.status).toBe(400);

        // Pinned ChatGPT client renders consent form with CSRF token
        const page = await fetch(
          `${base}/connect/authorize?${new URLSearchParams({
            response_type: 'code',
            client_id: clientId,
            redirect_uri: redirectUri,
            code_challenge: challenge,
            code_challenge_method: 'S256',
            state: 'st-123',
          })}`,
        );
        expect(page.status).toBe(200);
        expect(page.headers.get('content-security-policy')).toContain(
          "form-action 'self' https://chatgpt.com",
        );
        const html = await page.text();
        expect(html).toContain('Connect ChatGPT to Olympus?');
        const csrfMatch = /name="csrf" value="([^"]+)"/.exec(html);
        expect(csrfMatch).not.toBeNull();

        // Approve mints oly2c code and redirects to ChatGPT
        const approved = await fetch(`${base}/connect/authorize`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ csrf: csrfMatch![1]!, decision: 'approve' }),
          redirect: 'manual',
        });
        expect(approved.status).toBe(302);
        const loc = new URL(approved.headers.get('location')!);
        expect(`${loc.origin}${loc.pathname}`).toBe(redirectUri);
        expect(loc.searchParams.get('state')).toBe('st-123');
        expect(loc.searchParams.get('iss')).toBe('https://mcp.olympusplugin.ai');
        const code = loc.searchParams.get('code')!;
        expect(code.startsWith(`oly2c.${bridge.identity.installId}.`)).toBe(true);

        // ChatGPT/Codex desktop native client with loopback callback port is also accepted
        const codexPage = await fetch(
          `${base}/connect/authorize?${new URLSearchParams({
            response_type: 'code',
            client_id: 'https://chatgpt.com/oauth/codex/client.json',
            redirect_uri: 'http://127.0.0.1:54321/callback',
            code_challenge: challenge,
            code_challenge_method: 'S256',
          })}`,
        );
        expect(codexPage.status).toBe(200);
        expect(codexPage.headers.get('content-security-policy')).toContain(
          "form-action 'self' http://127.0.0.1:54321",
        );
        expect(await codexPage.text()).toContain('Connect ChatGPT (desktop) to Olympus?');

        // Exchange code via /connect/token and call MCP ping + resources/list + DELETE
        const tokResp = await bridge.handleRequest({
          method: 'POST',
          path: '/connect/token',
          headers: [['content-type', 'application/x-www-form-urlencoded']],
          body: Buffer.from(
            new URLSearchParams({
              grant_type: 'authorization_code',
              code,
              client_id: clientId,
              redirect_uri: redirectUri,
              code_verifier: verifier,
            }).toString(),
          ),
        });
        expect(tokResp.status).toBe(200);
        const tok = JSON.parse(Buffer.from(tokResp.body).toString('utf8')) as {
          access_token: string;
        };

        const pingResp = await bridge.handleRequest({
          method: 'POST',
          path: '/mcp',
          headers: [
            ['content-type', 'application/json'],
            ['authorization', `Bearer ${tok.access_token}`],
          ],
          body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'ping' })),
        });
        expect(pingResp.status).toBe(200);
        expect(JSON.parse(Buffer.from(pingResp.body).toString('utf8')).result).toEqual({});

        const delResp = await bridge.handleRequest({
          method: 'DELETE',
          path: '/mcp',
          headers: [['authorization', `Bearer ${tok.access_token}`]],
          body: new Uint8Array(0),
        });
        expect(delResp.status).toBe(204);

        // ChatGPT-style null optional fields + top-level source filter normalize cleanly
        const searchWithNulls = await bridge.handleRequest({
          method: 'POST',
          path: '/mcp',
          headers: [
            ['content-type', 'application/json'],
            ['authorization', `Bearer ${tok.access_token}`],
          ],
          body: Buffer.from(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 43,
              method: 'tools/call',
              params: {
                name: 'olympus_search',
                arguments: {
                  query: '',
                  sources: ['demo'],
                  sort: 'newest',
                  cursor: null,
                  call_id: null,
                },
              },
            }),
          ),
        });
        expect(searchWithNulls.status).toBe(200);
        const searchJson = JSON.parse(Buffer.from(searchWithNulls.body).toString('utf8')) as {
          result: { isError?: boolean; content: Array<{ text: string }> };
        };
        expect(searchJson.result.isError).toBeUndefined();
        expect(JSON.parse(searchJson.result.content[0]!.text).kind).toBe('items');

        // Cached v1 ChatGPT olympus_search({ question, limit, detail }) aliases cleanly to v2 search
        const legacySearch = await bridge.handleRequest({
          method: 'POST',
          path: '/mcp',
          headers: [
            ['content-type', 'application/json'],
            ['authorization', `Bearer ${tok.access_token}`],
          ],
          body: Buffer.from(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 44,
              method: 'tools/call',
              params: {
                name: 'olympus_search',
                arguments: {
                  question: 'recent bookmarks',
                  limit: 10,
                  detail: 'brief',
                },
              },
            }),
          ),
        });
        expect(legacySearch.status).toBe(200);
        const legacyJson = JSON.parse(Buffer.from(legacySearch.body).toString('utf8')) as {
          result: { isError?: boolean; content: Array<{ text: string }> };
        };
        expect(legacyJson.result.isError).toBeUndefined();
        expect(Array.isArray(JSON.parse(legacyJson.result.content[0]!.text).hits)).toBe(true);
      } finally {
        await consent.close();
      }
    });
  });
});
