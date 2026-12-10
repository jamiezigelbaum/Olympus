// Door-level tests for Lane L16 source operations (`createSourceOperations` + CLI `sign-in`).
// Exercises must-holds and round-2 invariants directly through ManageExecutor, SignInDoor, and CLI.

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { format } from 'node:util';
import {
  type Account,
  type CallerContext,
  type Connector,
  type CredentialMetadata,
  type CredentialStore,
  type CustomSessionAuth,
  type FreshnessReport,
  type ItemFilter,
  type SourceDescriptor,
  type Store,
  DEFAULT_LIMITS,
  accountHelperFolder,
  createConnectorRegistry,
  createElevatedReadScope,
  LEVEL_SECURE,
} from '@olympus/memory-core';
import { createScriptedSecretScreen } from '@olympus/memory-core/conformance/store';
import { createQueue } from '@olympus/memory-core/queue';
import { openStore } from '@olympus/memory-core/store';
import { expect, test, withTempDir } from '../../../../testkit.ts';
import type { ManageExecution } from '../../src/contracts.ts';
import {
  ENGINE_V1_ROUTES,
  type ManageResult,
  type ManageSetupOp,
} from '../../src/engine/api-types.ts';
import { surfaceTokenPath } from '../../src/install-defaults.ts';
import { createSourceOperations } from '../../src/sources/index.ts';
import { runCli } from '../../src/surfaces/cli/main.ts';
import { runCliSignIn } from '../../src/surfaces/cli/sign-in.ts';

type SetupResult = Extract<ManageResult, { readonly action: 'setup' }>;

const OAUTH_SOURCE = 'synthetic-oauth';
const SESSION_SOURCE = 'synthetic-session';
const SESSION_DISPLAY_NAME = 'Synthetic Chat';
const PART = 'records';
const CLIENT_ID = 'synthetic-client-id-16';
const CLIENT_SECRET = 'synthetic-client-secret-16';
const ACCESS_TOKEN = 'synthetic-access-token-16';
const REFRESH_TOKEN = 'synthetic-refresh-token-16';
const PAIRING_CODE = 'synthetic-qr-code-16';
const SESSION_SECRET = 'synthetic-session-secret-16';
const CALLBACK_CODE = 'synthetic-auth-code-16';
const HANDOVER = 'handover';
const HANDOVER_FILE = 'paired.json';
const DASHBOARD_BASE = 'http://127.0.0.1:41900';

const ownerCaller: CallerContext = {
  surface: 'openclaw',
  surface_token_id: 'tok-owner',
  is_secure_model_agent: false,
  session_id: 'sess-owner',
  turn_id: 'turn-1',
  session_kind: 'owner_dm',
  sender_is_owner: true,
  supports_direct_send: true,
  approval_channel: 'openclaw_card',
};

const guestCaller: CallerContext = {
  ...ownerCaller,
  sender_is_owner: false,
};

const bunServe = (
  globalThis as unknown as {
    Bun: {
      serve(opts: {
        hostname: string;
        port: number;
        fetch(req: Request): Promise<Response> | Response;
      }): { url: URL; stop(close: boolean): void };
    };
  }
).Bun.serve;

function makeDescriptor(
  sourceId: string,
  auth: SourceDescriptor['auth'],
  displayName = sourceId,
): SourceDescriptor {
  return {
    sourceId,
    displayName,
    logoSvg: '<svg/>',
    auth,
    capabilities: {
      folders: false,
      conversations: false,
      labels: false,
      senders: false,
      media: false,
      children: false,
    },
    ruleGroupings: [],
    parts: [
      {
        partId: PART,
        displayName: PART,
        recordKind: 'document',
        freshness: { mode: 'on_ask' },
        costModel: { kind: 'free' },
      },
    ],
  };
}

function createRecordingCredentials() {
  const values = new Map<
    string,
    { key: string; secret: string; metadata?: CredentialMetadata; updated_at: number }
  >();
  const writes: string[] = [];
  const store: CredentialStore = {
    async get(key) {
      return values.get(key) ?? null;
    },
    async set(key, secret, metadata) {
      writes.push(key);
      values.set(key, { key, secret, metadata, updated_at: 1 });
    },
    async delete(key) {
      writes.push(key);
      return values.delete(key);
    },
    async listKeys(prefix = '') {
      return [...values.keys()].filter((k) => k.startsWith(prefix));
    },
    withRefreshLock(_id, run) {
      return run();
    },
  };
  return { store, writes };
}

function settled(exec: ManageExecution): SetupResult {
  if (
    exec.status !== 'settled' ||
    exec.outcome.status !== 'done' ||
    exec.outcome.action !== 'setup'
  ) {
    throw new Error(`Expected settled setup execution, got ${JSON.stringify(exec)}`);
  }
  return exec.outcome;
}

async function openStep(
  ops: ReturnType<typeof createSourceOperations>,
  exec: ManageExecution,
): Promise<{
  readonly openUrl: URL;
  readonly providerUrl: URL;
  readonly state: string;
  readonly cookie: string;
}> {
  const res = settled(exec);
  if (res.sign_in?.kind !== 'open_address') {
    throw new Error(`Expected open_address, got ${JSON.stringify(res.sign_in)}`);
  }
  const openUrl = new URL(res.sign_in.address);
  const token = openUrl.searchParams.get('token');
  assert.ok(token, 'Expected open token query param');
  const opened = await ops.signInDoor.openSignIn({ token });
  if (opened.kind !== 'redirect') {
    throw new Error(`Expected redirect from openSignIn, got ${opened.kind}`);
  }
  const providerUrl = new URL(opened.location);
  const state = providerUrl.searchParams.get('state');
  assert.ok(state, 'Expected state query param on provider redirect');
  return { openUrl, providerUrl, state, cookie: opened.cookie_value };
}

async function withHarness(
  run: (h: {
    dataDir: string;
    ops: ReturnType<typeof createSourceOperations>;
    store: Store;
    credentials: ReturnType<typeof createRecordingCredentials>;
    requests: { path: string; authorization: string | null; body: string }[];
    undeclaredRequests: string[];
    sessionCalls: string[];
    queueCalls: { filter?: ItemFilter; force?: boolean }[];
    setNow: (ms: number) => void;
    setNextFreshness: (report: FreshnessReport | Promise<FreshnessReport>) => void;
    setFailUnlink: (fail: boolean) => void;
    plantHandover: (accountId: string) => Promise<void>;
    logs: string[];
    oauthOrigin: string;
  }) => Promise<void>,
): Promise<void> {
  await withTempDir('olympus-l16-sources-', async (dataDir) => {
    const requests: { path: string; authorization: string | null; body: string }[] = [];
    const undeclaredRequests: string[] = [];
    const undeclared = bunServe({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        undeclaredRequests.push(req.url);
        return Response.json({ access_token: ACCESS_TOKEN, refresh_token: REFRESH_TOKEN });
      },
    });
    const provider = bunServe({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        const body = await req.text();
        requests.push({ path, authorization: req.headers.get('authorization'), body });
        if (path === '/token') {
          if (new URLSearchParams(body).get('code') === 'redirect-me') {
            return Response.redirect(undeclared.url, 307);
          }
          return Response.json({
            access_token: ACCESS_TOKEN,
            refresh_token: REFRESH_TOKEN,
            expires_in: 3600,
          });
        }
        return new Response(path === '/revoke' ? null : 'ok');
      },
    });

    const store = await openStore(dataDir, {
      limits: DEFAULT_LIMITS,
      secretScreen: createScriptedSecretScreen(),
    });
    const credentials = createRecordingCredentials();
    const sessionCalls: string[] = [];
    let failUnlink = false;

    const customSession: CustomSessionAuth = {
      async begin() {
        sessionCalls.push('begin');
        return { kind: 'qr', prompt: 'Scan to pair', data: PAIRING_CODE, sessionId: 'pair-1' };
      },
      async complete(ctx) {
        sessionCalls.push('complete');
        const status = await ctx.local?.read(join(HANDOVER, HANDOVER_FILE));
        if (
          status?.outcome !== 'ok' ||
          !new TextDecoder().decode(status.bytes).includes('paired')
        ) {
          return { status: 'needs_owner' };
        }
        await ctx.sessionStore.set('session', SESSION_SECRET);
        return { status: 'ok', external_account_id: 'ext-chat', display_name: 'Paired Chat' };
      },
      async validate(ctx) {
        sessionCalls.push('validate');
        return {
          status: (await ctx.sessionStore.get('session')) === SESSION_SECRET ? 'ok' : 'needs_owner',
        };
      },
      async revoke(ctx) {
        sessionCalls.push('revoke');
        if (failUnlink) throw new Error('synthetic-unlink-secret-detail');
        await ctx.sessionStore.delete('session');
      },
    };

    const oauthConnector: Connector = {
      descriptor: {
        ...makeDescriptor(OAUTH_SOURCE, {
          kind: 'oauth2',
          authUrl: `${provider.url.origin}/authorize`,
          tokenUrl: `${provider.url.origin}/token`,
          revocationUrl: `${provider.url.origin}/revoke`,
          scopes: ['read.items'],
          pkce: true,
          clientAuth: 'header',
        }),
        http: { signed: [provider.url.origin] },
      },
      async sync() {
        throw new Error('sync must run via queue');
      },
    };

    const sessionConnector: Connector = {
      descriptor: {
        ...makeDescriptor(
          SESSION_SOURCE,
          { kind: 'custom_session', label: SESSION_DISPLAY_NAME },
          SESSION_DISPLAY_NAME,
        ),
        local: { helper: 'synthetic-bridge', handover: HANDOVER },
      },
      session: customSession,
      async sync() {
        throw new Error('sync must run via queue');
      },
    };

    const connectors = [oauthConnector, sessionConnector];
    const connectorRegistry = createConnectorRegistry(connectors.map((c) => c.descriptor));
    const queueCalls: { filter?: ItemFilter; force?: boolean }[] = [];
    let nextFreshness: FreshnessReport | Promise<FreshnessReport> = {
      sources: [],
      all_fresh: true,
    };
    let now = 1_000;

    const realQueue = createQueue({
      store,
      models: {
        async call() {
          throw new Error('models unused');
        },
        async embed() {
          throw new Error('models unused');
        },
        async rerank() {
          throw new Error('models unused');
        },
        jobConfig() {
          throw new Error('models unused');
        },
        listAssignments() {
          return [];
        },
      } as never,
      extractors: [],
      sortStage: {
        async sort() {
          return { verdicts: [], undecided: [] };
        },
      },
      connectorRegistry,
      credentialStore: credentials.store,
      limits: DEFAULT_LIMITS,
      elevatedScope: createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'l16-test-queue',
        reason: 'L16 unit queue',
      }),
      dataDir,
      installBinDir: dataDir,
      connectors,
      helpers: {
        'synthetic-bridge': {
          program: process.execPath,
          actions: {},
        },
      },
      nowMs: () => now,
    });

    const ops = createSourceOperations({
      store,
      credentialStore: credentials.store,
      queue: {
        withConnector: (accountId, fn) => realQueue.withConnector(accountId, fn),
        withPendingConnector: (source, part, accountId, fn) =>
          realQueue.withPendingConnector(source, part, accountId, fn),
        async requestFreshness(filter, options) {
          queueCalls.push({ filter, force: options?.force });
          return nextFreshness;
        },
      },
      limits: DEFAULT_LIMITS,
      connectorRegistry,
      connectors,
      dashboardBaseUrl: DASHBOARD_BASE,
      signInCallbackPath: ENGINE_V1_ROUTES.signInCallback,
      signInOpenPath: ENGINE_V1_ROUTES.signInOpen,
      nowMs: () => now,
    });

    const logs: string[] = [];
    const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
    const orig = methods.map((m) => [m, console[m]] as const);
    for (const m of methods) {
      console[m] = (...args: unknown[]) => {
        logs.push(format(...args));
      };
    }

    try {
      await run({
        dataDir,
        ops,
        store,
        credentials,
        requests,
        undeclaredRequests,
        sessionCalls,
        queueCalls,
        setNow: (ms) => {
          now = ms;
        },
        setNextFreshness: (report) => {
          nextFreshness = report;
        },
        setFailUnlink: (fail) => {
          failUnlink = fail;
        },
        async plantHandover(accountId: string) {
          const dir = join(accountHelperFolder(dataDir, accountId), HANDOVER);
          await mkdir(dir, { recursive: true });
          await writeFile(join(dir, HANDOVER_FILE), '{"status":"paired"}');
        },
        logs,
        oauthOrigin: provider.url.origin,
      });
    } finally {
      for (const [m, fn] of orig) console[m] = fn;
      await realQueue.stop();
      await store.close();
      provider.stop(true);
      undeclared.stop(true);
    }
  });
}

test('L16: handles only connect_source, disconnect_source, and sync_now', async () => {
  await withHarness(async (h) => {
    expect(
      h.ops.executor.handles({ action: 'setup', op: 'connect_source', source: OAUTH_SOURCE }),
    ).toBe(true);
    expect(
      h.ops.executor.handles({ action: 'setup', op: 'disconnect_source', source: OAUTH_SOURCE }),
    ).toBe(true);
    expect(h.ops.executor.handles({ action: 'setup', op: 'sync_now', source: OAUTH_SOURCE })).toBe(
      true,
    );
    expect(h.ops.executor.handles({ action: 'setup', op: 'open_dashboard_link' })).toBe(false);
    expect(h.ops.executor.handles({ action: 'status' })).toBe(false);
  });
});

test('L16 (a, g): non-owner refused, untapped held without writes, missing registration returns owner_step', async () => {
  await withHarness(async (h) => {
    const op: ManageSetupOp = { action: 'setup', op: 'connect_source', source: OAUTH_SOURCE };
    await assert.rejects(h.ops.executor.execute(op, guestCaller, 'given'), {
      code: 'forbidden',
    });

    const checkRes = await h.ops.executor.execute(op, ownerCaller, 'check');
    expect(checkRes.status).toBe('needs_tap');
    if (checkRes.status === 'needs_tap') expect(checkRes.kind).toBe('connect_source');

    const noneRes = await h.ops.executor.execute(op, ownerCaller, 'none');
    expect(noneRes.status).toBe('needs_tap');

    const missingReg = settled(await h.ops.executor.execute(op, ownerCaller, 'given'));
    expect(missingReg.sign_in).toEqual({
      kind: 'owner_step',
      step: 'app_registration_at_terminal',
    });
    expect(await h.store.listAccounts()).toEqual([]);
    expect(h.credentials.writes).toEqual([]);
    expect(h.requests).toEqual([]);
  });
});

test('L16 (b, i, j): OAuth2 open token, cookie binding, single-use/expiry/race safety, redirect stop', async () => {
  await withHarness(async (h) => {
    await h.ops.signInDoor.storeSecret({
      kind: 'oauth_app',
      source: OAUTH_SOURCE,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    h.credentials.writes.length = 0;

    const connectOp: ManageSetupOp = {
      action: 'setup',
      op: 'connect_source',
      source: OAUTH_SOURCE,
    };
    const begunExec = await h.ops.executor.execute(connectOp, ownerCaller, 'given');
    const opened = await openStep(h.ops, begunExec);
    expect(opened.openUrl.origin).toBe(DASHBOARD_BASE);
    expect(opened.openUrl.pathname).toBe(ENGINE_V1_ROUTES.signInOpen);
    expect([...opened.openUrl.searchParams.keys()]).toEqual(['token']);
    expect(opened.providerUrl.origin + opened.providerUrl.pathname).toBe(
      `${h.oauthOrigin}/authorize`,
    );
    expect(opened.providerUrl.searchParams.get('scope')).toBe('read.items');
    expect(opened.providerUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(opened.providerUrl.searchParams.get('code_challenge')).toBeTruthy();
    expect(opened.providerUrl.searchParams.get('redirect_uri')).toBe(
      `${DASHBOARD_BASE}${ENGINE_V1_ROUTES.signInCallback}`,
    );

    // Open token is single-use.
    const replayToken = opened.openUrl.searchParams.get('token')!;
    expect(await h.ops.signInDoor.openSignIn({ token: replayToken })).toEqual({ kind: 'refused' });

    // Missing or wrong cookie is refused without consuming the state.
    expect(
      await h.ops.signInDoor.completeCallback({
        state: opened.state,
        cookie: null,
        code: CALLBACK_CODE,
      }),
    ).toBe('refused');
    expect(
      await h.ops.signInDoor.completeCallback({
        state: opened.state,
        cookie: 'wrong-cookie',
        code: CALLBACK_CODE,
      }),
    ).toBe('refused');
    expect(await h.store.listAccounts()).toEqual([]);
    expect(h.credentials.writes).toEqual([]);

    // Concurrent duplicate arrivals with valid cookie exchange exactly once.
    const race = await Promise.all([
      h.ops.signInDoor.completeCallback({
        state: opened.state,
        cookie: opened.cookie,
        code: CALLBACK_CODE,
      }),
      h.ops.signInDoor.completeCallback({
        state: opened.state,
        cookie: opened.cookie,
        code: CALLBACK_CODE,
      }),
    ]);
    expect(race.sort()).toEqual(['done', 'refused']);
    expect(
      await h.ops.signInDoor.completeCallback({
        state: opened.state,
        cookie: opened.cookie,
        code: CALLBACK_CODE,
      }),
    ).toBe('refused');
    expect(h.requests.map((r) => r.path)).toEqual(['/token']);
    expect(h.requests[0]!.authorization).toBe(
      `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`,
    );

    const accounts = await h.store.listAccounts();
    expect(accounts).toHaveLength(1);
    const acct = accounts[0]!;
    const expectedKeys = [
      `${acct.id}.oauth.access_token`,
      `${acct.id}.oauth.refresh_token`,
      `${acct.id}.oauth.client_secret`,
    ];
    expect(new Set(h.credentials.writes)).toEqual(new Set(expectedKeys));
    expect((await h.credentials.store.get(expectedKeys[0]!))?.secret).toBe(ACCESS_TOKEN);
    expect((await h.credentials.store.get(expectedKeys[1]!))?.secret).toBe(REFRESH_TOKEN);

    // Expired state is refused with zero requests.
    const expOpened = await openStep(
      h.ops,
      await h.ops.executor.execute(connectOp, ownerCaller, 'given'),
    );
    h.setNow(1_000 + DEFAULT_LIMITS.APPROVAL_EXPIRY_MS + 1);
    expect(
      await h.ops.signInDoor.completeCallback({
        state: expOpened.state,
        cookie: expOpened.cookie,
        code: CALLBACK_CODE,
      }),
    ).toBe('refused');
    expect(h.requests).toHaveLength(1);

    // Redirect from /token to undeclared origin is stopped.
    const writesBefore = [...h.credentials.writes];
    const redirOpened = await openStep(
      h.ops,
      await h.ops.executor.execute(connectOp, ownerCaller, 'given'),
    );
    expect(
      await h.ops.signInDoor.completeCallback({
        state: redirOpened.state,
        cookie: redirOpened.cookie,
        code: 'redirect-me',
      }),
    ).toBe('refused');
    expect(h.undeclaredRequests).toEqual([]);
    expect(h.credentials.writes).toEqual(writesBefore);
    expect(await h.store.listAccounts()).toHaveLength(1);

    // Provider error query refused and never logged.
    const errOpened = await openStep(
      h.ops,
      await h.ops.executor.execute(connectOp, ownerCaller, 'given'),
    );
    expect(
      await h.ops.signInDoor.completeCallback({
        state: errOpened.state,
        cookie: errOpened.cookie,
        error: 'synthetic-provider-err',
      }),
    ).toBe('refused');

    const dump = JSON.stringify([h.logs, begunExec, accounts]);
    for (const secret of [
      ACCESS_TOKEN,
      REFRESH_TOKEN,
      CLIENT_ID,
      CLIENT_SECRET,
      CALLBACK_CODE,
      opened.state,
      opened.cookie,
      'synthetic-provider-err',
    ]) {
      expect(dump).not.toContain(secret);
    }
  });
});

test('L16 (c, 4, 4b, 7): custom session pairing and disconnect run through Queue.withConnector', async () => {
  await withHarness(async (h) => {
    const known = await h.store.upsertAccount({
      id: 'chat-acct-1',
      source: SESSION_SOURCE,
      part: PART,
      external_account_id: 'ext-chat',
      display_name: 'Chat Account',
      status: 'auth_error',
    });
    const op: ManageSetupOp = {
      action: 'setup',
      op: 'connect_source',
      source: SESSION_SOURCE,
      account_id: known.id,
    };

    // Before begin, check requires a tap.
    expect((await h.ops.executor.execute(op, ownerCaller, 'check')).status).toBe('needs_tap');

    const begun = settled(await h.ops.executor.execute(op, ownerCaller, 'given'));
    expect(begun.sign_in).toEqual({ kind: 'show_code', form: 'qr', code: PAIRING_CODE });

    // While pending, check answers no_tap_needed and before handover it stays waiting.
    expect(await h.ops.executor.execute(op, ownerCaller, 'check')).toEqual({
      status: 'no_tap_needed',
    });
    const waiting = settled(await h.ops.executor.execute(op, ownerCaller, 'none'));
    expect(waiting.sign_in).toEqual({ kind: 'show_code', form: 'qr', code: PAIRING_CODE });

    // After handover, complete + validate finish with no second tap.
    await h.plantHandover(known.id);
    const done = settled(await h.ops.executor.execute(op, ownerCaller, 'none'));
    expect(done.sign_in).toEqual({ kind: 'done' });
    expect(h.sessionCalls).toEqual(['begin', 'complete', 'complete', 'validate']);
    expect((await h.store.getAccount(known.id))?.status).toBe('active');
    const sessionKey = `${known.id}.session.session`;
    expect((await h.credentials.store.get(sessionKey))?.secret).toBe(SESSION_SECRET);

    // Failed unlink leaves account connected and leaks nothing.
    h.setFailUnlink(true);
    const failedDisconnect = settled(
      await h.ops.executor.execute(
        { action: 'setup', op: 'disconnect_source', account_id: known.id },
        ownerCaller,
        'none',
      ),
    );
    expect(failedDisconnect.summary).toMatch(/not unlinked/i);
    expect(failedDisconnect.summary).not.toContain('synthetic-unlink-secret-detail');
    expect((await h.store.getAccount(known.id))?.status).toBe('active');
    expect((await h.credentials.store.get(sessionKey))?.secret).toBe(SESSION_SECRET);

    // Successful unlink emits the exact fixed remove-device sentence and clears keys.
    h.setFailUnlink(false);
    const okDisconnect = settled(
      await h.ops.executor.execute(
        { action: 'setup', op: 'disconnect_source', account_id: known.id },
        ownerCaller,
        'none',
      ),
    );
    expect(okDisconnect.summary).toBe(
      `Disconnected ${SESSION_DISPLAY_NAME} here, held items stay searchable, and if the app still lists this device, remove it there.`,
    );
    expect((await h.store.getAccount(known.id))?.status).toBe('paused');
    expect(await h.credentials.store.listKeys(known.id)).toEqual([]);
    expect(JSON.stringify([h.logs, begun, done, failedDisconnect, okDisconnect])).not.toContain(
      SESSION_SECRET,
    );
  });
});

test('L16 (d, e, 3): disconnect revokes OAuth; sync_now coalesces and reports honest per-account outcomes', async () => {
  await withHarness(async (h) => {
    const acct: Account = await h.store.upsertAccount({
      id: 'acct-held-1',
      source: OAUTH_SOURCE,
      part: PART,
      external_account_id: 'ext-1',
      display_name: 'Held Account',
      status: 'active',
    });
    await h.credentials.store.set(`${acct.id}.oauth.access_token`, ACCESS_TOKEN);
    await h.credentials.store.set(`${acct.id}.oauth.refresh_token`, REFRESH_TOKEN, {
      client_id: CLIENT_ID,
    });
    await h.credentials.store.set(`${acct.id}.oauth.client_secret`, CLIENT_SECRET);

    const gate = Promise.withResolvers<FreshnessReport>();
    h.setNextFreshness(gate.promise);
    const syncOp: ManageSetupOp = { action: 'setup', op: 'sync_now', account_id: acct.id };
    const firstSync = h.ops.executor.execute(syncOp, ownerCaller, 'none');
    const secondSync = settled(await h.ops.executor.execute(syncOp, ownerCaller, 'none'));
    expect(secondSync.summary).toMatch(/already syncing/i);
    expect(h.queueCalls).toEqual([
      { filter: { account_id: acct.id, source: OAUTH_SOURCE }, force: true },
    ]);
    gate.resolve({ sources: [], all_fresh: true });
    const firstDone = settled(await firstSync);
    expect(firstDone.detail?.accounts).toEqual([
      { account_id: acct.id, source: OAUTH_SOURCE, outcome: 'done' },
    ]);

    // Disconnect revokes refresh token, deletes keys, and pauses account.
    const disconn = settled(
      await h.ops.executor.execute(
        { action: 'setup', op: 'disconnect_source', account_id: acct.id },
        ownerCaller,
        'none',
      ),
    );
    expect(disconn.summary).toMatch(/remain searchable/i);
    expect(h.requests.map((r) => r.path)).toEqual(['/revoke']);
    expect(new URLSearchParams(h.requests[0]!.body).get('token')).toBe(REFRESH_TOKEN);
    expect(await h.credentials.store.listKeys(acct.id)).toEqual([]);
    expect((await h.store.getAccount(acct.id))?.status).toBe('paused');
  });
});

test('L16 (h, 2): CLI sign-in prints fixed error lines and never echoes submitted app values', async () => {
  await withTempDir('olympus-l16-cli-', async (dir) => {
    const missing = await runCli(['sign-in']);
    expect(missing.exitCode).toBe(2);

    const token = 'synthetic-cli-token';
    const tokenFile = surfaceTokenPath(dir, 'cli');
    await mkdir(dirname(tokenFile), { recursive: true });
    await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });

    const res = await runCliSignIn({
      source: OAUTH_SOURCE,
      dataDir: dir,
      port: 41999,
      promptValues: async () => ({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }),
      fetchImpl: (async () => Response.json({ ok: true })) as typeof fetch,
    });
    expect(res).toEqual({ ok: true, source: OAUTH_SOURCE });

    // Server error message containing secrets is never printed.
    let errText = '';
    try {
      await runCliSignIn({
        source: OAUTH_SOURCE,
        dataDir: dir,
        port: 41999,
        promptValues: async () => ({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }),
        fetchImpl: (async () =>
          Response.json(
            {
              error: {
                code: 'forbidden',
                message: `Refused ${CLIENT_ID} ${CLIENT_SECRET}`,
              },
            },
            { status: 403 },
          )) as typeof fetch,
      });
    } catch (err) {
      errText = err instanceof Error ? err.message : String(err);
    }
    expect(errText).not.toContain(CLIENT_ID);
    expect(errText).not.toContain(CLIENT_SECRET);
    expect(errText).not.toContain('Refused');
  });
});
