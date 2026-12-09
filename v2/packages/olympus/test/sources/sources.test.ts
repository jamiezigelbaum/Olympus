// Door-level tests for Lane L16 source operations (`createSourceOperations` + CLI `sign-in`).
// Exercises must-holds (a)-(k) directly through the exported ManageExecutor, SignInDoor, and CLI.

import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { format } from 'node:util';
import {
  type Account,
  type AccountHealthPatch,
  type CallerContext,
  type Connector,
  type CredentialMetadata,
  type CredentialStore,
  type CustomSessionAuth,
  type FreshnessReport,
  type ItemFilter,
  type SourceDescriptor,
  type Store,
  type UpsertAccountInput,
  DEFAULT_LIMITS,
  accountHelperFolder,
  createConnectorRegistry,
} from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../../testkit.ts';
import type { ManageExecution } from '../../src/contracts.ts';
import type { ManageResult, ManageSetupOp } from '../../src/engine/api-types.ts';
import { ENGINE_V1_ROUTES } from '../../src/engine/api-types.ts';
import { surfaceTokenPath } from '../../src/install-defaults.ts';
import { createSourceOperations } from '../../src/sources/index.ts';
import { runCli } from '../../src/surfaces/cli/main.ts';
import { runCliSignIn } from '../../src/surfaces/cli/sign-in.ts';

type SetupResult = Extract<ManageResult, { readonly action: 'setup' }>;

const OAUTH_SOURCE = 'synthetic-oauth';
const SESSION_SOURCE = 'synthetic-session';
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

function makeDescriptor(sourceId: string, auth: SourceDescriptor['auth']): SourceDescriptor {
  return {
    sourceId,
    displayName: sourceId,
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

function createMemoryStore() {
  const accounts = new Map<string, Account>();
  const items = new Map<string, { readonly account_id: string; readonly body: string }>();

  const store = {
    async upsertAccount(input: UpsertAccountInput): Promise<Account> {
      const id = input.id ?? `acct_${accounts.size + 1}`;
      const existing = accounts.get(id);
      const record: Account = {
        id,
        source: input.source,
        part: input.part ?? 'default',
        external_account_id: input.external_account_id,
        display_name: input.display_name,
        status: input.status ?? existing?.status ?? 'active',
        cursor_json: input.cursor_json ?? existing?.cursor_json ?? '{}',
        config_json: input.config_json ?? existing?.config_json ?? '{}',
        last_success_at: existing?.last_success_at ?? null,
        last_attempt_at: existing?.last_attempt_at ?? null,
        next_attempt_at: existing?.next_attempt_at ?? null,
        consecutive_failures: existing?.consecutive_failures ?? 0,
        last_error: existing?.last_error ?? null,
        created_at: existing?.created_at ?? 1,
        updated_at: 2,
      };
      accounts.set(id, record);
      return record;
    },
    async getAccount(accountId: string): Promise<Account | null> {
      return accounts.get(accountId) ?? null;
    },
    async listAccounts(filter?: {
      readonly source?: string;
      readonly status?: Account['status'];
    }): Promise<readonly Account[]> {
      return [...accounts.values()].filter(
        (a) =>
          (!filter?.source || a.source === filter.source) &&
          (!filter?.status || a.status === filter.status),
      );
    },
    async updateAccountHealth(accountId: string, patch: AccountHealthPatch): Promise<Account> {
      const existing = accounts.get(accountId);
      if (!existing) throw new Error(`Missing account ${accountId}`);
      const updated: Account = {
        ...existing,
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.next_attempt_at !== undefined ? { next_attempt_at: patch.next_attempt_at } : {}),
        ...(patch.consecutive_failures !== undefined
          ? { consecutive_failures: patch.consecutive_failures }
          : {}),
        ...(patch.last_error !== undefined ? { last_error: patch.last_error } : {}),
      };
      accounts.set(accountId, updated);
      return updated;
    },
  } as unknown as Store;

  return { store, accounts, items };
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

async function withHarness(
  run: (h: {
    dataDir: string;
    ops: ReturnType<typeof createSourceOperations>;
    store: Store;
    items: Map<string, { readonly account_id: string; readonly body: string }>;
    credentials: ReturnType<typeof createRecordingCredentials>;
    requests: { path: string; authorization: string | null; body: string }[];
    undeclaredRequests: string[];
    sessionCalls: string[];
    queueCalls: { filter?: ItemFilter; force?: boolean }[];
    setNow: (ms: number) => void;
    setNextFreshness: (report: FreshnessReport | Promise<FreshnessReport>) => void;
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

    const { store, items } = createMemoryStore();
    const credentials = createRecordingCredentials();
    const sessionCalls: string[] = [];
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
        ...makeDescriptor(SESSION_SOURCE, { kind: 'custom_session', label: 'Synthetic chat' }),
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

    const ops = createSourceOperations({
      store,
      credentialStore: credentials.store,
      queue: {
        async requestFreshness(filter, options) {
          queueCalls.push({ filter, force: options?.force });
          return nextFreshness;
        },
      },
      limits: DEFAULT_LIMITS,
      connectorRegistry,
      connectors,
      dataDir,
      dashboardBaseUrl: DASHBOARD_BASE,
      signInCallbackPath: ENGINE_V1_ROUTES.signInCallback,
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
        items,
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

test('L16 (b, i, j): OAuth2 PKCE connect, single-use/expiry/race safety, redirect stop, zero leaks', async () => {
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
    const begun = settled(await h.ops.executor.execute(connectOp, ownerCaller, 'given'));
    expect(begun.sign_in?.kind).toBe('open_address');
    const authUrl = new URL((begun.sign_in as { kind: 'open_address'; address: string }).address);
    expect(authUrl.origin + authUrl.pathname).toBe(`${h.oauthOrigin}/authorize`);
    expect(authUrl.searchParams.get('scope')).toBe('read.items');
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('code_challenge')).toBeTruthy();
    expect(authUrl.searchParams.get('redirect_uri')).toBe(`${DASHBOARD_BASE}/v1/sign-in/callback`);
    expect(JSON.stringify(begun.detail ?? {})).not.toContain(authUrl.toString());
    expect(await h.store.listAccounts()).toEqual([]);
    expect(h.credentials.writes).toEqual([]);

    // Unknown and expired states refused with zero requests and zero writes.
    expect(await h.ops.signInDoor.completeCallback({ state: 'unknown', code: CALLBACK_CODE })).toBe(
      'refused',
    );
    const expiredBegun = settled(await h.ops.executor.execute(connectOp, ownerCaller, 'given'));
    const expiredState = new URL(
      (expiredBegun.sign_in as { kind: 'open_address'; address: string }).address,
    ).searchParams.get('state')!;
    h.setNow(1_000 + DEFAULT_LIMITS.APPROVAL_EXPIRY_MS + 1);
    expect(
      await h.ops.signInDoor.completeCallback({ state: expiredState, code: CALLBACK_CODE }),
    ).toBe('refused');
    expect(h.requests).toEqual([]);

    // Fresh state: concurrent duplicate arrivals exchange exactly once.
    const freshBegun = settled(await h.ops.executor.execute(connectOp, ownerCaller, 'given'));
    const freshState = new URL(
      (freshBegun.sign_in as { kind: 'open_address'; address: string }).address,
    ).searchParams.get('state')!;
    const race = await Promise.all([
      h.ops.signInDoor.completeCallback({ state: freshState, code: CALLBACK_CODE }),
      h.ops.signInDoor.completeCallback({ state: freshState, code: CALLBACK_CODE }),
    ]);
    expect(race.sort()).toEqual(['done', 'refused']);
    expect(
      await h.ops.signInDoor.completeCallback({ state: freshState, code: CALLBACK_CODE }),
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

    // Redirect from /token to undeclared origin is stopped with zero undeclared requests or writes.
    const writesBefore = [...h.credentials.writes];
    const redirBegun = settled(await h.ops.executor.execute(connectOp, ownerCaller, 'given'));
    const redirState = new URL(
      (redirBegun.sign_in as { kind: 'open_address'; address: string }).address,
    ).searchParams.get('state')!;
    expect(
      await h.ops.signInDoor.completeCallback({ state: redirState, code: 'redirect-me' }),
    ).toBe('refused');
    expect(h.undeclaredRequests).toEqual([]);
    expect(h.credentials.writes).toEqual(writesBefore);
    expect(await h.store.listAccounts()).toHaveLength(1);

    // Provider error query refused and never logged.
    const errBegun = settled(await h.ops.executor.execute(connectOp, ownerCaller, 'given'));
    const errState = new URL(
      (errBegun.sign_in as { kind: 'open_address'; address: string }).address,
    ).searchParams.get('state')!;
    expect(
      await h.ops.signInDoor.completeCallback({ state: errState, error: 'synthetic-provider-err' }),
    ).toBe('refused');

    const dump = JSON.stringify([h.logs, begun, freshBegun, accounts]);
    for (const secret of [
      ACCESS_TOKEN,
      REFRESH_TOKEN,
      CLIENT_SECRET,
      CALLBACK_CODE,
      'synthetic-provider-err',
    ]) {
      expect(dump).not.toContain(secret);
    }
  });
});

test('L16 (c): custom session pairing drives begin, complete, validate and guards local paths', async () => {
  await withHarness(async (h) => {
    const newOp: ManageSetupOp = { action: 'setup', op: 'connect_source', source: SESSION_SOURCE };
    const first = settled(await h.ops.executor.execute(newOp, ownerCaller, 'given'));
    expect(first.sign_in).toEqual({ kind: 'show_code', form: 'qr', code: PAIRING_CODE });
    expect(JSON.stringify(first.detail ?? {})).not.toContain(PAIRING_CODE);
    expect(h.sessionCalls).toEqual(['begin']);
    expect(await h.store.listAccounts()).toEqual([]);
    expect(h.credentials.writes).toEqual([]);

    const known = await h.store.upsertAccount({
      id: 'chat-acct-1',
      source: SESSION_SOURCE,
      part: PART,
      external_account_id: 'ext-chat',
      display_name: 'Chat Account',
      status: 'auth_error',
    });
    const reconnOp: ManageSetupOp = {
      action: 'setup',
      op: 'connect_source',
      source: SESSION_SOURCE,
      account_id: known.id,
    };
    const reconnect = settled(await h.ops.executor.execute(reconnOp, ownerCaller, 'given'));
    expect(reconnect.sign_in?.kind).toBe('show_code');

    // While pending, check reports no_tap_needed and before handover it stays waiting.
    expect(await h.ops.executor.execute(reconnOp, ownerCaller, 'check')).toEqual({
      status: 'no_tap_needed',
    });
    const stillWaiting = settled(await h.ops.executor.execute(reconnOp, ownerCaller, 'none'));
    expect(stillWaiting.sign_in?.kind).toBe('show_code');

    // Symlink in handover is never followed.
    const helperHandover = join(accountHelperFolder(h.dataDir, known.id), HANDOVER);
    await mkdir(helperHandover, { recursive: true });
    await writeFile(join(h.dataDir, 'outside.json'), '{"status":"paired"}');
    await symlink(join(h.dataDir, 'outside.json'), join(helperHandover, HANDOVER_FILE));
    const symlinkBlocked = settled(await h.ops.executor.execute(reconnOp, ownerCaller, 'none'));
    expect(symlinkBlocked.sign_in?.kind).toBe('show_code');

    // Replace with real handover file -> completes and validates.
    await h.plantHandover('chat-acct-2');
    const known2 = await h.store.upsertAccount({
      id: 'chat-acct-2',
      source: SESSION_SOURCE,
      part: PART,
      external_account_id: 'ext-chat-2',
      display_name: 'Chat Account 2',
      status: 'auth_error',
    });
    const reconn2: ManageSetupOp = {
      action: 'setup',
      op: 'connect_source',
      source: SESSION_SOURCE,
      account_id: known2.id,
    };
    settled(await h.ops.executor.execute(reconn2, ownerCaller, 'given'));
    const done = settled(await h.ops.executor.execute(reconn2, ownerCaller, 'none'));
    expect(done.sign_in).toEqual({ kind: 'done' });
    expect(h.sessionCalls).toContain('complete');
    expect(h.sessionCalls).toContain('validate');
    expect((await h.store.getAccount(known2.id))?.status).toBe('active');
    expect(h.credentials.writes).toEqual([`${known2.id}.session.session`]);
    expect((await h.credentials.store.get(`${known2.id}.session.session`))?.secret).toBe(
      SESSION_SECRET,
    );
    expect(JSON.stringify([h.logs, first, reconnect, done])).not.toContain(SESSION_SECRET);
  });
});

test('L16 (d, e): disconnect revokes and keeps items; sync_now coalesces and flags disconnected/expired', async () => {
  await withHarness(async (h) => {
    const acct = await h.store.upsertAccount({
      id: 'acct-held-1',
      source: OAUTH_SOURCE,
      part: PART,
      external_account_id: 'ext-1',
      display_name: 'Held Account',
      status: 'active',
    });
    h.items.set('item-1', { account_id: acct.id, body: 'Held body' });
    await h.credentials.store.set(`${acct.id}.oauth.access_token`, ACCESS_TOKEN);
    await h.credentials.store.set(`${acct.id}.oauth.refresh_token`, REFRESH_TOKEN, {
      client_id: CLIENT_ID,
    });
    await h.credentials.store.set(`${acct.id}.oauth.client_secret`, CLIENT_SECRET);

    // Sync now coalescing.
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
    settled(await firstSync);

    // Auth error account tells owner to reconnect without calling queue.
    await h.store.updateAccountHealth(acct.id, { status: 'auth_error' });
    const expiredSync = settled(await h.ops.executor.execute(syncOp, ownerCaller, 'none'));
    expect(expiredSync.summary).toMatch(/reconnect/i);
    expect(h.queueCalls).toHaveLength(1);

    // Disconnect revokes refresh token, deletes all keys, pauses account, keeps held items.
    await h.store.updateAccountHealth(acct.id, { status: 'active' });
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
    expect(h.items.get('item-1')?.body).toBe('Held body');

    // Sync after disconnect asks to reconnect without calling queue.
    const afterDisconnect = settled(await h.ops.executor.execute(syncOp, ownerCaller, 'none'));
    expect(afterDisconnect.summary).toMatch(/reconnect/i);
    expect(h.queueCalls).toHaveLength(1);
  });
});

test('L16 (h): CLI sign-in validates arguments, posts with CLI bearer, and never echoes secrets', async () => {
  await withTempDir('olympus-l16-cli-', async (dir) => {
    const missing = await runCli(['sign-in']);
    expect(missing.exitCode).toBe(2);

    const token = 'synthetic-cli-token';
    const tokenFile = surfaceTokenPath(dir, 'cli');
    await mkdir(dirname(tokenFile), { recursive: true });
    await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });

    const seen: { url: string; auth: string | null; body: unknown }[] = [];
    const res = await runCliSignIn({
      source: OAUTH_SOURCE,
      dataDir: dir,
      port: 41999,
      promptValues: async () => ({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seen.push({
          url: String(url),
          auth: headers.get('authorization'),
          body: JSON.parse(String(init?.body)),
        });
        return Response.json({ ok: true });
      }) as typeof fetch,
    });
    expect(res).toEqual({ ok: true, source: OAUTH_SOURCE });
    expect(seen).toEqual([
      {
        url: `http://127.0.0.1:41999${ENGINE_V1_ROUTES.signInSecret}`,
        auth: `Bearer ${token}`,
        body: {
          kind: 'oauth_app',
          source: OAUTH_SOURCE,
          client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET,
        },
      },
    ]);

    // 403 error never echoes client id or secret.
    let errText = '';
    try {
      await runCliSignIn({
        source: OAUTH_SOURCE,
        dataDir: dir,
        port: 41999,
        promptValues: async () => ({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }),
        fetchImpl: (async () =>
          Response.json(
            { error: { code: 'forbidden', message: 'Forbidden.' } },
            { status: 403 },
          )) as typeof fetch,
      });
    } catch (err) {
      errText = err instanceof Error ? err.message : String(err);
    }
    expect(errText).toContain('Forbidden');
    expect(errText).not.toContain(CLIENT_ID);
    expect(errText).not.toContain(CLIENT_SECRET);
  });
});
