// Must-hold class tests for Amendment 44 (GET /v1/sign-in/callback, POST /v1/sign-in/secret,
// Host header enforcement) and Amendment 43 Gate.needsYou(caller) on management status.

import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { request as httpRequest } from 'node:http';
import { expect, test, withTempDir } from '../../../testkit.ts';
import type { GateCaller, SignInCallbackInput, SignInDoor } from '../src/contracts.ts';
import {
  type ApiErrorResponse,
  ENGINE_V1_ROUTES as routes,
  type ManageResponse,
  type NeedsYouItem,
  type SignInSecretRequest,
} from '../src/engine/api-types.ts';
import { startEngineDaemon } from '../src/engine/index.ts';
import {
  allocateTestInstall,
  createFakeEngineHarness,
  createMemoryCredentialStore,
  createMemoryFolderHolder,
  createTestWebAuthnVerifier,
  extractSessionCookie,
} from './engine-test-helpers.ts';
import { endpoint, json, turn } from './engine-wall-fixture.ts';

interface RawHttpResult {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

function sendRawHttp(opts: {
  readonly port: number;
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly hostHeader: string;
  readonly bearer?: string;
  readonly cookie?: string;
  readonly body?: string;
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: opts.hostHeader };
    if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`;
    if (opts.cookie) headers.Cookie = opts.cookie;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(opts.body));
    }
    const req = httpRequest(
      { host: '127.0.0.1', port: opts.port, method: opts.method, path: opts.path, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

async function captureConsole<T>(fn: () => Promise<T>): Promise<{ result: T; logs: string }> {
  const lines: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origWarn = console.warn;
  const record = (...args: unknown[]): void => {
    lines.push(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
  };
  console.log = record;
  console.error = record;
  console.warn = record;
  try {
    const result = await fn();
    return { result, logs: lines.join('\n') };
  } finally {
    console.log = origLog;
    console.error = origErr;
    console.warn = origWarn;
  }
}

test('must-hold: status reads needs_you from Gate.needsYou with the caller', async () => {
  await withTempDir('engine-a43-needs-you-', async (dataDir) => {
    const harness = createFakeEngineHarness({ dataDir });
    const install = await allocateTestInstall(dataDir);
    const seenCallers: GateCaller[] = [];
    const expectedItem: NeedsYouItem = {
      id: 'ny-1',
      kind: 'pending_approval',
      title: 'Approve sign-in',
      detail: 'One item needs your tap',
      action_label: 'Review',
      target_id: 'apr-1',
    };
    const baseGate = harness.deps.gate;
    const daemon = await startEngineDaemon({
      ...install,
      holdDataFolder: createMemoryFolderHolder(),
      passkeyVerifier: createTestWebAuthnVerifier(),
      deps: {
        ...harness.deps,
        gate: {
          ...baseGate,
          createGate(engineDeps) {
            const inner = baseGate.createGate(engineDeps);
            return {
              ...inner,
              async needsYou(caller) {
                seenCallers.push(caller);
                return [expectedItem];
              },
            };
          },
        },
      },
    });
    try {
      const cli = await daemon.tokens.issue({ surface: 'cli', label: 'cli' });
      const manageRes = await endpoint(daemon.url, routes.manage, cli.token, {
        operation: { action: 'status' },
        turn,
      });
      expect(manageRes.status).toBe(200);
      const manageBody = await json<Extract<ManageResponse, { action: 'status' }>>(manageRes);
      expect(manageBody.data.needs_you).toEqual([expectedItem]);
      expect(manageBody.data.summary_line).toContain('1');
      expect(seenCallers).toHaveLength(1);
      expect(seenCallers[0]!.token).toEqual(cli.record);
      expect(seenCallers[0]!.turn).toEqual(turn);
    } finally {
      await daemon.stop();
    }
  });
});

test('must-hold: sign-in callback enforces state, query keys, Host, and fixed pages without logging or echoing', async () => {
  await withTempDir('engine-a44-callback-', async (dataDir) => {
    const pendingStates = new Map<string, 'ok' | 'throw'>([
      ['state-good-secret-1', 'ok'],
      ['state-err-secret-2', 'ok'],
      ['state-throw-secret-3', 'throw'],
    ]);
    const callbackCalls: SignInCallbackInput[] = [];
    let outboundExchanges = 0;
    let credentialWrites = 0;
    const credentials = createMemoryCredentialStore();

    const cookieValue = 'fixture-callback-cookie';
    const signInDoor: SignInDoor = {
      async openSignIn() {
        return {
          kind: 'redirect',
          location: 'http://127.0.0.1/unused-provider',
          cookie_value: cookieValue,
          expires_at: Date.now() + DEFAULT_LIMITS.APPROVAL_EXPIRY_MS,
        };
      },
      async completeCallback(input) {
        if (input.cookie !== cookieValue) throw new Error('Expected the sign-in cookie');
        callbackCalls.push(input);
        const mode = pendingStates.get(input.state);
        if (!mode) return 'refused';
        // Consume state before any exchange.
        pendingStates.delete(input.state);
        if (mode === 'throw') {
          throw new Error('provider-internal-secret-boom');
        }
        if (input.error !== undefined || !input.code) {
          return 'refused';
        }
        outboundExchanges += 1;
        credentialWrites += 1;
        await credentials.set('oauth:demo', input.code);
        return 'done';
      },
      async storeSecret() {},
    };

    const harness = createFakeEngineHarness({ dataDir, credentials, signInDoor });
    const install = await allocateTestInstall(dataDir);
    const daemon = await startEngineDaemon({
      ...install,
      holdDataFolder: createMemoryFolderHolder(),
      deps: harness.deps,
    });

    try {
      const open = await fetch(`${daemon.url}${routes.signInOpen}?token=fixture`, {
        redirect: 'manual',
      });
      expect(open.status).toBe(302);
      const cookie = open.headers.getSetCookie()[0]?.split(';')[0];
      expect(cookie).toBeDefined();
      await open.text();
      const callbackGet = (url: string) => fetch(url, { headers: { Cookie: cookie ?? '' } });
      const { logs } = await captureConsole(async () => {
        const sensitiveTokens = [
          'state-good-secret-1',
          'state-err-secret-2',
          'state-throw-secret-3',
          'unknown-state-secret',
          'code-secret-value-xyz',
          'provider-err-secret-xyz',
          'extra-param-secret-xyz',
          'provider-internal-secret-boom',
        ];

        const assertNoLeak = (text: string, hdrs: Headers | Record<string, unknown>): void => {
          const combined = `${text}\n${JSON.stringify(hdrs)}`;
          for (const secret of sensitiveTokens) {
            expect(combined).not.toContain(secret);
          }
        };

        // Baseline refused page: unknown state (no bearer required).
        const unknownRes = await callbackGet(
          `${daemon.url}${routes.signInCallback}?state=unknown-state-secret&code=code-secret-value-xyz`,
        );
        const refusedStatus = unknownRes.status;
        const refusedBody = await unknownRes.text();
        expect(refusedStatus).toBe(400);
        expect(unknownRes.headers.get('content-type')).toContain('text/html');
        expect(unknownRes.headers.get('cache-control')).toBe('no-store');
        assertNoLeak(refusedBody, unknownRes.headers);
        expect(outboundExchanges).toBe(0);
        expect(credentialWrites).toBe(0);

        // Missing state -> same fixed refused page, SignInDoor not called.
        const callsBeforeMissing = callbackCalls.length;
        const missingRes = await callbackGet(
          `${daemon.url}${routes.signInCallback}?code=code-secret-value-xyz`,
        );
        expect(missingRes.status).toBe(refusedStatus);
        expect(await missingRes.text()).toBe(refusedBody);
        expect(callbackCalls.length).toBe(callsBeforeMissing);

        // Extra query key -> same fixed refused page, SignInDoor not called, valid state NOT consumed!
        const callsBeforeExtra = callbackCalls.length;
        const extraRes = await callbackGet(
          `${daemon.url}${routes.signInCallback}?state=state-good-secret-1&code=code-secret-value-xyz&extra=extra-param-secret-xyz`,
        );
        const extraBody = await extraRes.text();
        expect(extraRes.status).toBe(refusedStatus);
        expect(extraBody).toBe(refusedBody);
        assertNoLeak(extraBody, extraRes.headers);
        expect(callbackCalls.length).toBe(callsBeforeExtra);
        expect(outboundExchanges).toBe(0);
        expect(credentialWrites).toBe(0);

        // Duplicate query key -> same fixed refused page, SignInDoor not called.
        const dupRes = await callbackGet(
          `${daemon.url}${routes.signInCallback}?state=state-good-secret-1&state=second&code=code-secret-value-xyz`,
        );
        expect(dupRes.status).toBe(refusedStatus);
        expect(await dupRes.text()).toBe(refusedBody);
        expect(callbackCalls.length).toBe(callsBeforeExtra);

        // Wrong Host headers -> same fixed refused page, SignInDoor not called, valid state NOT consumed!
        for (const badHost of [
          `evil.example:${daemon.port}`,
          'evil.example',
          `127.0.0.1.evil.example:${daemon.port}`,
          '127.0.0.1:1',
        ]) {
          const badHostRes = await sendRawHttp({
            port: daemon.port,
            method: 'GET',
            path: `${routes.signInCallback}?state=state-good-secret-1&code=code-secret-value-xyz`,
            hostHeader: badHost,
            cookie,
          });
          expect(badHostRes.status).toBe(refusedStatus);
          expect(badHostRes.body).toBe(refusedBody);
          assertNoLeak(badHostRes.body, badHostRes.headers);
          expect(callbackCalls.length).toBe(callsBeforeExtra);
          expect(outboundExchanges).toBe(0);
          expect(credentialWrites).toBe(0);
        }

        // Provider error on valid state -> same fixed refused page, error not echoed.
        const errRes = await callbackGet(
          `${daemon.url}${routes.signInCallback}?state=state-err-secret-2&error=provider-err-secret-xyz`,
        );
        const errBody = await errRes.text();
        expect(errRes.status).toBe(refusedStatus);
        expect(errBody).toBe(refusedBody);
        assertNoLeak(errBody, errRes.headers);

        // Throwing SignInDoor -> same fixed refused page, thrown message not echoed or logged.
        const throwRes = await callbackGet(
          `${daemon.url}${routes.signInCallback}?state=state-throw-secret-3&code=code-secret-value-xyz`,
        );
        const throwBody = await throwRes.text();
        expect(throwRes.status).toBe(refusedStatus);
        expect(throwBody).toBe(refusedBody);
        assertNoLeak(throwBody, throwRes.headers);

        // Valid single-use state (still unconsumed!) -> 200 done page, no query echoed.
        const goodRes = await callbackGet(
          `${daemon.url}${routes.signInCallback}?state=state-good-secret-1&code=code-secret-value-xyz`,
        );
        const goodBody = await goodRes.text();
        expect(goodRes.status).toBe(200);
        expect(goodRes.headers.get('content-type')).toContain('text/html');
        expect(goodBody).not.toBe(refusedBody);
        assertNoLeak(goodBody, goodRes.headers);
        expect(outboundExchanges).toBe(1);
        expect(credentialWrites).toBe(1);

        // Replaying the consumed state -> exact same refused page, no second exchange or write!
        const replayRes = await callbackGet(
          `${daemon.url}${routes.signInCallback}?state=state-good-secret-1&code=code-secret-value-xyz`,
        );
        expect(replayRes.status).toBe(refusedStatus);
        expect(await replayRes.text()).toBe(refusedBody);
        expect(outboundExchanges).toBe(1);
        expect(credentialWrites).toBe(1);
      });

      expect(logs).not.toContain('state-good-secret-1');
      expect(logs).not.toContain('code-secret-value-xyz');
      expect(logs).not.toContain('provider-err-secret-xyz');
      expect(logs).not.toContain('extra-param-secret-xyz');
      expect(logs).not.toContain('provider-internal-secret-boom');
    } finally {
      await daemon.stop();
    }
  });
});

test('must-hold: POST /v1/sign-in/secret allows CLI or unlocked dashboard only and never leaks values', async () => {
  await withTempDir('engine-a44-secret-', async (dataDir) => {
    const credentials = createMemoryCredentialStore();
    const stored: SignInSecretRequest[] = [];
    let failNextStore = false;

    const signInDoor: SignInDoor = {
      async openSignIn() {
        return { kind: 'refused' };
      },
      async completeCallback() {
        return 'refused';
      },
      async storeSecret(req) {
        if (failNextStore) {
          failNextStore = false;
          throw new Error(`vault write failed for ${req.client_secret ?? req.client_id}`);
        }
        stored.push(req);
        await credentials.set(`oauth_app:${req.source}`, JSON.stringify(req));
      },
    };

    const harness = createFakeEngineHarness({ dataDir, credentials, signInDoor });
    const install = await allocateTestInstall(dataDir);
    const daemon = await startEngineDaemon({
      ...install,
      holdDataFolder: createMemoryFolderHolder(),
      passkeyVerifier: createTestWebAuthnVerifier(),
      deps: harness.deps,
    });

    try {
      const cli = await daemon.tokens.issue({ surface: 'cli', label: 'cli' });
      const dashboard = await daemon.tokens.issue({ surface: 'dashboard', label: 'dashboard' });
      const openclaw = await daemon.tokens.issue({ surface: 'openclaw', label: 'openclaw' });
      const mcp = await daemon.tokens.issue({ surface: 'mcp', label: 'mcp' });
      const relay = await daemon.tokens.issue({ surface: 'relay', label: 'relay' });
      const push = await daemon.tokens.issue({
        surface: 'cli',
        label: 'push',
        grant: { kind: 'ingest', source: 'demo' },
      });

      const payload: SignInSecretRequest = {
        kind: 'oauth_app',
        source: 'demo-source',
        client_id: 'secret-client-id-alpha',
        client_secret: 'secret-client-value-beta',
      };

      const { logs } = await captureConsole(async () => {
        // Unauthorized / forbidden tokens.
        expect((await endpoint(daemon.url, routes.signInSecret, undefined, payload)).status).toBe(
          401,
        );
        expect((await endpoint(daemon.url, routes.signInSecret, 'wrong', payload)).status).toBe(
          401,
        );
        for (const denied of [openclaw.token, mcp.token, relay.token, push.token]) {
          const res = await endpoint(daemon.url, routes.signInSecret, denied, payload);
          expect(res.status).toBe(403);
          expect((await json<ApiErrorResponse>(res)).error.code).toBe('forbidden');
        }

        // Dashboard token WITHOUT unlocked session cookie -> 403 unlock_required.
        const lockedRes = await endpoint(daemon.url, routes.signInSecret, dashboard.token, payload);
        expect(lockedRes.status).toBe(403);
        expect((await json<ApiErrorResponse>(lockedRes)).error.code).toBe('unlock_required');
        expect(stored).toHaveLength(0);

        // Wrong Host header on CLI request -> 403 forbidden.
        const badHost = await sendRawHttp({
          port: daemon.port,
          method: 'POST',
          path: routes.signInSecret,
          hostHeader: `evil.example:${daemon.port}`,
          bearer: cli.token,
          body: JSON.stringify(payload),
        });
        expect(badHost.status).toBe(403);
        expect(stored).toHaveLength(0);

        // Invalid payload -> 400 bad_request.
        const badBody = await endpoint(daemon.url, routes.signInSecret, cli.token, {
          kind: 'oauth_app',
          source: 'demo-source',
          client_id: 'cid',
          extra: 'nope',
        });
        expect(badBody.status).toBe(400);
        expect(stored).toHaveLength(0);

        // CLI token -> 200 { ok: true }, value stored in credential store only.
        const cliRes = await endpoint(daemon.url, routes.signInSecret, cli.token, payload);
        expect(cliRes.status).toBe(200);
        const cliText = await cliRes.text();
        expect(JSON.parse(cliText)).toEqual({ ok: true });
        expect(cliText).not.toContain('secret-client-id-alpha');
        expect(cliText).not.toContain('secret-client-value-beta');
        expect(stored).toEqual([payload]);

        // Unlock dashboard via phrase, then POST /v1/sign-in/secret succeeds with optional secret omitted.
        const setup = await endpoint(daemon.url, routes.unlockVerifyPhrase, dashboard.token, {
          purpose: 'setup',
          phrase: 'synthetic phrase for sign-in secret test',
        });
        expect(setup.ok).toBe(true);
        const cookie = extractSessionCookie(setup.headers.get('set-cookie'));
        await setup.text();

        const publicPayload: SignInSecretRequest = {
          kind: 'oauth_app',
          source: 'demo-public',
          client_id: 'secret-public-client-gamma',
        };
        const dashRes = await endpoint(
          daemon.url,
          routes.signInSecret,
          dashboard.token,
          publicPayload,
          cookie,
        );
        expect(dashRes.status).toBe(200);
        const dashText = await dashRes.text();
        expect(JSON.parse(dashText)).toEqual({ ok: true });
        expect(dashText).not.toContain('secret-public-client-gamma');
        expect(stored).toHaveLength(2);

        // Unexpected failure during storeSecret never leaks the secret in reply or logs.
        failNextStore = true;
        const failRes = await endpoint(daemon.url, routes.signInSecret, cli.token, payload);
        expect(failRes.status).toBe(500);
        const failText = await failRes.text();
        expect(failText).not.toContain('secret-client-id-alpha');
        expect(failText).not.toContain('secret-client-value-beta');
      });

      expect(logs).not.toContain('secret-client-id-alpha');
      expect(logs).not.toContain('secret-client-value-beta');
      expect(logs).not.toContain('secret-public-client-gamma');

      // Wrong Host on /v1/health is also refused.
      const badHealth = await sendRawHttp({
        port: daemon.port,
        method: 'GET',
        path: routes.health,
        hostHeader: `evil.example:${daemon.port}`,
      });
      expect(badHealth.status).toBe(403);
    } finally {
      await daemon.stop();
    }
  });
});
