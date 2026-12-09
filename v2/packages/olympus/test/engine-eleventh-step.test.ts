// must-hold: sign-in errors hide submitted values — POST /v1/sign-in/secret.
// must-hold: the engine makes the sort stage — startEngineDaemon.
// must-hold: startup requires the SignInDoor — startEngineDaemon.
// must-hold: startup requires a dashboardBaseUrl — startEngineDaemon.
// must-hold: limits come from startup without asking the gate — GET /v1/limits.
// must-hold: status is the unlocked dashboard's bare gate data — GET /v1/status.
// must-hold: sign-in open checks Host and sets the scoped cookie — GET /v1/sign-in/open.
// must-hold: sign-in callback forwards the open cookie — GET /v1/sign-in/open and /callback.

import { once } from 'node:events';
import { createServer } from 'node:http';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { DEFAULT_LIMITS, mergeLimitsOverrides, type QueueDeps } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { EngineApiError, type GateCaller, type SignInCallbackInput } from '../src/contracts.ts';
import {
  type ApiErrorResponse,
  ENGINE_V1_ROUTES as routes,
  type HealthResponse,
  type LimitsResponse,
  type SignInSecretRequest,
  type StatusResponse,
} from '../src/engine/api-types.ts';
import { type EngineDaemonConfig, startEngineDaemon } from '../src/engine/index.ts';
import { issue, phrase, source, startSecondStep } from './engine-second-step-fixture.ts';
import {
  allocateTestInstall,
  createFakeEngineHarness,
  createMemoryCredentialStore,
  createMemoryFolderHolder,
  extractSessionCookie,
} from './engine-test-helpers.ts';
import { endpoint, json, refusingGate } from './engine-wall-fixture.ts';

const refusingSignIn = {
  async openSignIn() {
    return { kind: 'refused' } as const;
  },
  async completeCallback() {
    return 'refused' as const;
  },
  async storeSecret() {},
};

test('must-hold: sign-in errors hide submitted values', async () => {
  await withTempDir('engine-secret-error-', async (dir) => {
    const payload: SignInSecretRequest = {
      kind: 'oauth_app',
      source,
      client_id: 'fixture-client',
      client_secret: 'synthetic-sensitive-value',
    };
    const otherPayload = { ...payload, client_secret: 'different-fixture-value' };
    const seen: SignInSecretRequest[] = [];
    const engine = await startSecondStep(dir, {
      signInDoor: {
        ...refusingSignIn,
        async storeSecret(request) {
          seen.push(request);
          throw new EngineApiError('internal_error', `Cannot save ${request.client_secret}`, {
            submitted: request.client_secret,
          });
        },
      },
    });
    try {
      const cli = await issue(engine, 'cli');
      const logs: string[] = [];
      const record = (...args: unknown[]) => {
        logs.push(inspect(args, { depth: null }));
      };
      const { error, warn, info, log, debug } = console;
      const responses: Response[] = [];
      try {
        Object.assign(console, {
          error: record,
          warn: record,
          info: record,
          log: record,
          debug: record,
        });
        for (const input of [payload, otherPayload]) {
          responses.push(await endpoint(engine.url, routes.signInSecret, cli, input));
        }
      } finally {
        Object.assign(console, { error, warn, info, log, debug });
      }
      expect(seen).toEqual([payload, otherPayload]);
      const messages: string[] = [];
      for (const [index, response] of responses.entries()) {
        const value = seen[index]?.client_secret;
        expect(logs.join('\n')).not.toContain(value);
        expect(response.status).toBe(500);
        expect(inspect([...response.headers])).not.toContain(value);
        const body = await json<ApiErrorResponse>(response);
        expect(JSON.stringify(body)).not.toContain(value);
        expect(body.ok).toBe(false);
        expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
        expect(body.error.code).toBe('internal_error');
        expect(body.error.message).toBeTruthy();
        messages.push(body.error.message);
      }
      expect(new Set(messages).size).toBe(1);
    } finally {
      await engine.stop();
    }
  });
});

async function startupConfig(dataDir: string) {
  const { deps } = createFakeEngineHarness({ dataDir });
  const install = await allocateTestInstall(dataDir);
  return {
    ...install,
    dashboardBaseUrl: 'https://dashboard.example.test',
    holdDataFolder: createMemoryFolderHolder(),
    deps,
  } satisfies EngineDaemonConfig;
}

async function startThenStop(config: EngineDaemonConfig) {
  const engine = await startEngineDaemon(config);
  await engine.stop();
}

test('must-hold: the engine makes the sort stage', async () => {
  await withTempDir('engine-sort-stage-', async (dir) => {
    const config = await startupConfig(dir);
    const calls: string[] = [];
    const stage = {
      async sort() {
        return { verdicts: [], undecided: [] };
      },
    };
    const queueDeps = { ...config.deps.queue.deps };
    Reflect.deleteProperty(queueDeps, 'sortStage');
    const overrides = { SURFACE_WAIT_BUDGET_MS: DEFAULT_LIMITS.SURFACE_WAIT_BUDGET_MS - 1 };
    await writeFile(
      join(dir, 'limits.yaml'),
      `SURFACE_WAIT_BUDGET_MS: ${overrides.SURFACE_WAIT_BUDGET_MS}\n`,
    );
    const expected = mergeLimitsOverrides(overrides).values;
    let madeWith: unknown;
    let queuedWith: QueueDeps | undefined;
    const deps = {
      ...config.deps,
      createSortStage(parts: unknown) {
        calls.push('sort stage');
        madeWith = parts;
        return stage;
      },
      queue: {
        deps: queueDeps,
        createQueue(input: QueueDeps) {
          calls.push('queue');
          queuedWith = input;
          return config.deps.queue.createQueue(input);
        },
      },
    };
    await startThenStop({ ...config, deps });
    expect(calls).toEqual(['sort stage', 'queue']);
    const parts = madeWith as Pick<QueueDeps, 'limits' | 'store' | 'models' | 'elevatedScope'>;
    expect(parts.limits).toEqual(expected);
    expect(queuedWith?.limits).toBe(parts.limits);
    expect(queuedWith?.store).toBe(parts.store);
    expect(queuedWith?.models).toBe(parts.models);
    expect(queuedWith?.elevatedScope).toBe(parts.elevatedScope);
    expect(queuedWith?.sortStage).toBe(stage);
  });
});

test('must-hold: startup requires the SignInDoor', async () => {
  await withTempDir('engine-missing-sign-in-', async (dir) => {
    const config = await startupConfig(dir);
    const calls: string[] = [];
    const incomplete = {
      ...config.deps,
      createExecutors() {
        calls.push('executors');
        return { executors: [] };
      },
      gate: {
        ...config.deps.gate,
        createGate(...args: Parameters<typeof config.deps.gate.createGate>) {
          calls.push('gate');
          return config.deps.gate.createGate(...args);
        },
      },
    };
    const start = () =>
      startThenStop({ ...config, deps: incomplete as unknown as EngineDaemonConfig['deps'] });
    const error = await start().then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(calls[0]).toBe('executors');
    expect(error instanceof Error ? error.message : '').toMatch(/sign[\s_-]*in[\s_-]*door/i);
    expect(calls).toEqual(['executors']);
  });
});

test('must-hold: startup requires a dashboardBaseUrl', async () => {
  await withTempDir('engine-no-dashboard-address-', async (dir) => {
    const config = await startupConfig(dir);
    Reflect.deleteProperty(config, 'dashboardBaseUrl');
    await expect(startThenStop(config)).rejects.toThrow(
      /dashboard[\s_-]*base[\s_-]*(?:url|address)/i,
    );
  });
});

test('must-hold: limits come from startup without asking the gate', async () => {
  await withTempDir('engine-public-limits-', async (dir) => {
    const name = 'SURFACE_WAIT_BUDGET_MS';
    const value = DEFAULT_LIMITS[name] - 1;
    const file = join(dir, 'limits.yaml');
    await writeFile(file, `${name}: ${value}\n`);
    const expected = mergeLimitsOverrides({ [name]: value }).entries;
    const gateCalls: string[] = [];
    const engine = await startSecondStep(dir, {
      createGate: () => ({
        ...refusingGate,
        async manage() {
          gateCalls.push('manage');
          throw new Error('Public limits should be served without asking the gate');
        },
      }),
    });
    try {
      await writeFile(file, `${name}: ${value - 1}\n`);
      const cli = await issue(engine, 'cli');
      const response = await endpoint(engine.url, routes.limits, cli);
      expect(response.status).toBe(200);
      const body = await json<LimitsResponse>(response);
      const health = await json<HealthResponse>(await endpoint(engine.url, routes.health, cli));
      expect(body).toEqual({ engine_version: health.engine_version, limits: expected });
      expect(gateCalls).toEqual([]);
    } finally {
      await engine.stop();
    }
  });
});

test("must-hold: status is the unlocked dashboard's bare gate data", async () => {
  await withTempDir('engine-dashboard-status-', async (dir) => {
    const status: StatusResponse = {
      engine_version: 'fixture-engine',
      uptime_ms: 1,
      summary_line: 'Fixture gate status',
      sources: [],
      needs_you: [],
      in_progress: {
        extracting: 0,
        judging: 0,
        embedding: 0,
        downloading_models: 0,
        estimated_remaining_ms: null,
      },
      spending: [],
      models: [],
      limits: [],
    };
    const calls: Array<[GateCaller, unknown]> = [];
    const engine = await startSecondStep(dir, {
      createGate: () => ({
        ...refusingGate,
        async manage(caller, operation) {
          calls.push([caller, operation]);
          return { status: 'done', action: 'status', summary: 'Fixture wrapper', data: status };
        },
      }),
    });
    try {
      const dashboard = await engine.tokens.issue({
        surface: 'dashboard',
        label: 'Dashboard fixture',
      });
      const cli = await issue(engine, 'cli');
      const setup = await endpoint(engine.url, routes.unlockVerifyPhrase, dashboard.token, {
        purpose: 'setup',
        phrase,
      });
      expect(setup.ok).toBe(true);
      const cookie = extractSessionCookie(setup.headers.get('set-cookie'));
      await setup.text();

      const surface = await endpoint(engine.url, routes.status, cli, undefined, cookie);
      expect(surface.ok).toBe(false);
      await surface.text();
      const locked = await endpoint(engine.url, routes.status, dashboard.token);
      expect(locked.ok).toBe(false);
      await locked.text();
      expect(calls).toEqual([]);

      const response = await endpoint(
        engine.url,
        routes.status,
        dashboard.token,
        undefined,
        cookie,
      );
      expect(response.status).toBe(200);
      expect(await json<StatusResponse>(response)).toEqual(status);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.[0]?.token).toEqual(dashboard.record);
      expect(calls[0]?.[0]?.unlock.unlocked).toBe(true);
      expect(calls[0]?.[1]).toEqual({ action: 'status' });
    } finally {
      await engine.stop();
    }
  });
});

function signInOpen(url: string, token: string, headers?: Record<string, string>) {
  const query = new URLSearchParams({ token });
  return fetch(`${url}${routes.signInOpen}?${query}`, { redirect: 'manual', headers });
}

const cookieValue = 'opaque-fixture-cookie';

test('must-hold: sign-in open checks Host and sets the scoped cookie', async () => {
  await withTempDir('engine-sign-in-open-', async (dir) => {
    let outbound = 0;
    const provider = createServer((_request, reply) => {
      outbound += 1;
      reply.end('Fixture provider');
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const credentials = createMemoryCredentialStore();
    const seen: Array<{ token: string }> = [];
    const now = new Date('2026-12-09T12:00:00Z').getTime();
    const lifetime = DEFAULT_LIMITS.APPROVAL_EXPIRY_MS;
    const expires = now + lifetime;

    const acceptedToken = 'fixture-open-token';
    try {
      const address = provider.address();
      if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
      const location = `http://127.0.0.1:${address.port}/authorize`;
      const engine = await startSecondStep(dir, {
        credentials,
        nowMs: () => now,
        signInDoor: {
          ...refusingSignIn,
          async openSignIn(input) {
            seen.push(input);
            if (input.token !== acceptedToken) return { kind: 'refused' };
            return { kind: 'redirect', location, cookie_value: cookieValue, expires_at: expires };
          },
        },
      });
      try {
        const before = (await readdir(dir)).sort();
        const keys = await credentials.listKeys();
        const redirect = await signInOpen(engine.url, acceptedToken);
        expect(redirect.status).toBe(302);
        expect(redirect.headers.get('location')).toBe(location);
        const cookies = redirect.headers.getSetCookie();
        expect(cookies).toHaveLength(1);
        const header = cookies[0] ?? '';
        const [pair, ...attributes] = header.split(';').map((part) => part.trim());
        expect(pair).toMatch(new RegExp(`^[^=]+=${cookieValue}$`));
        expect(attributes).toContain('HttpOnly');
        expect(attributes).toContain('SameSite=Lax');
        expect(attributes).toContain('Path=/v1/sign-in/');
        const expiry = attributes.find((item) => item.startsWith('Expires='));
        const maxAge = attributes.find((item) => item.startsWith('Max-Age='));
        if (expiry) expect(Date.parse(expiry.slice('Expires='.length))).toBe(expires);
        if (maxAge) expect(Number(maxAge.slice('Max-Age='.length)) * 1_000).toBe(lifetime);
        expect(Boolean(expiry || maxAge)).toBe(true);
        await redirect.text();
        expect(seen).toEqual([{ token: acceptedToken }]);

        const badHost = await signInOpen(engine.url, acceptedToken, { Host: 'wrong.example.test' });
        expect(badHost.ok).toBe(false);
        expect(badHost.headers.get('location')).toBeNull();
        await badHost.text();
        expect(seen).toHaveLength(1);

        const refused = await signInOpen(engine.url, 'fixture-unknown-token');
        const page = await refused.text();
        expect(refused.status).toBe(400);
        expect(refused.headers.get('content-type')).toContain('text/html');
        expect(refused.headers.getSetCookie()).toEqual([]);
        expect(refused.headers.get('location')).toBeNull();
        expect(page).toContain('Sign-in not completed');
        expect(page).not.toContain('fixture-unknown-token');
        const alias = await fetch(`${engine.url}${routes.signInOpen}?state=${acceptedToken}`, {
          redirect: 'manual',
        });
        expect(alias.status).toBe(refused.status);
        expect(await alias.text()).toBe(page);
        expect(seen).toEqual([{ token: acceptedToken }, { token: 'fixture-unknown-token' }]);
        expect(outbound).toBe(0);
        expect((await readdir(dir)).sort()).toEqual(before);
        expect(await credentials.listKeys()).toEqual(keys);
      } finally {
        await engine.stop();
      }
    } finally {
      provider.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        provider.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
  });
});

test('must-hold: sign-in callback forwards the open cookie', async () => {
  await withTempDir('engine-sign-in-cookie-', async (dir) => {
    const inputs: SignInCallbackInput[] = [];
    const engine = await startSecondStep(dir, {
      signInDoor: {
        ...refusingSignIn,
        async openSignIn() {
          return {
            kind: 'redirect',
            location: 'http://127.0.0.1/unused-provider',
            cookie_value: cookieValue,
            expires_at: Date.now() + DEFAULT_LIMITS.APPROVAL_EXPIRY_MS,
          };
        },
        async completeCallback(input) {
          inputs.push(input);
          return input.cookie === cookieValue ? 'done' : 'refused';
        },
      },
    });
    try {
      const state = 'fixture-callback-state';
      const code = 'fixture-callback-code';
      const query = new URLSearchParams({ state, code });
      const path = `${routes.signInCallback}?${query}`;
      const missing = await endpoint(engine.url, path);
      expect(missing.status).toBe(400);
      expect(await missing.text()).toContain('Sign-in not completed');
      expect(inputs.every((input) => input.cookie === null)).toBe(true);
      inputs.length = 0;

      const open = await signInOpen(engine.url, 'fixture-callback-open-token');
      const cookie = open.headers.getSetCookie()[0]?.split(';')[0];
      await open.text();
      const callback = await endpoint(engine.url, path, undefined, undefined, cookie);
      expect(inputs).toEqual([{ state, code, cookie: cookieValue }]);
      expect(callback.status).toBe(200);
      expect(await callback.text()).toContain('Sign-in complete');
    } finally {
      await engine.stop();
    }
  });
});
