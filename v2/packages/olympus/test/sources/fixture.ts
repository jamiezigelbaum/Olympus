import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { format } from 'node:util';
import type {
  Connector,
  ConnectorContext,
  CredentialMetadata,
  CredentialStore,
  CustomSessionAuth,
  ItemFilter,
  Queue,
  SourceDescriptor,
  Store,
  TurnFacts,
} from '@olympus/memory-core';
import {
  accountHelperFolder,
  createConnectorRegistry,
  DEFAULT_LIMITS,
  isCustomSessionContext,
  LEVEL_PRIVATE,
} from '@olympus/memory-core';
import { createScriptedSecretScreen } from '@olympus/memory-core/conformance/store';
import { createQueue } from '@olympus/memory-core/queue';
import { openStore } from '@olympus/memory-core/store';
import { expect, withTempDir } from '../../../../testkit.ts';
import type { Gate, GateCaller } from '../../src/contracts.ts';
import { ENGINE_V1_ROUTES, type ManageOperation } from '../../src/engine/api-types.ts';
import { startEngineDaemon } from '../../src/engine/index.ts';
import * as gateModule from '../../src/gate/index.ts';
import { createSourceOperations } from '../../src/sources/index.ts';
import { issue } from '../engine-second-step-fixture.ts';
import {
  allocateTestInstall,
  createFakeEngineHarness,
  createMemoryFolderHolder,
} from '../engine-test-helpers.ts';

export const turn: TurnFacts = {
  session_id: 'fixture-session',
  turn_id: 'fixture-turn',
  session_kind: 'owner_dm',
  sender_is_owner: true,
  supports_direct_send: true,
  approval_channel: 'openclaw_card',
};
const bun = (
  globalThis as unknown as {
    Bun: {
      serve(options: {
        hostname: string;
        port: number;
        fetch(request: Request): Promise<Response>;
      }): { url: URL; stop(closeConnections: boolean): void };
    };
  }
).Bun;

export const oauthSource = 'fixture-oauth';
export const sessionSource = 'fixture-session';
export const part = 'records';
export const clientId = 'synthetic-app-id-L16';
export const clientSecret = 'synthetic-app-secret-L16';
export const access = 'synthetic-access-token-L16';
export const refresh = 'synthetic-refresh-token-L16';
export const pairing = 'synthetic-scan-code-L16';
const session = 'synthetic-session-secret-L16';
export const callbackCode = 'synthetic-callback-code-L16';
const handover = 'handover';
const handoverFile = 'paired.json';
export const sessionDisplayName = 'Fixture pairing';
const helperName = 'fixture-bridge';
const helperPath = 'helper-action.ts';
export const limits = DEFAULT_LIMITS;

export const owner: GateCaller = {
  token: {
    id: 'fixture-host',
    surface: 'openclaw',
    label: 'Fixture host',
    is_secure_model_agent: false,
    may_vouch_owner_turn: true,
    approval_channels: ['openclaw'],
    created_at: 0,
    revoked_at: null,
  },
  turn,
  unlock: { unlocked: false, fresh_touch: false },
};

export function connect(source = oauthSource, account_id?: string): ManageOperation {
  return { action: 'setup', op: 'connect_source', source, account_id };
}

export function settled(reply: Awaited<ReturnType<Gate['manage']>>) {
  if (reply.status !== 'done' || reply.action !== 'setup') {
    throw new Error('Expected one settled setup result');
  }
  return reply;
}

export function step(reply: Awaited<ReturnType<Gate['manage']>>) {
  return settled(reply).sign_in;
}

export function setupAddress(reply: Awaited<ReturnType<Gate['manage']>>): URL {
  const next = step(reply);
  if (next?.kind !== 'open_address') throw new Error('Expected a sign-in address');
  const result = settled(reply);
  expect(JSON.stringify(result.detail ?? {})).not.toContain(next.address);
  return new URL(next.address);
}

function descriptor(sourceId: string, auth: SourceDescriptor['auth']): SourceDescriptor {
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
        partId: part,
        displayName: part,
        recordKind: 'document',
        freshness: { mode: 'on_ask' },
        costModel: { kind: 'free' },
      },
    ],
  };
}

function fakeConnector(descriptor: SourceDescriptor): Connector {
  return {
    descriptor,
    async sync() {
      throw new Error('Only the queue may start a sync');
    },
  };
}

function recordingCredentials(beforeWrite?: (step: string) => void) {
  const values = new Map<string, Awaited<ReturnType<CredentialStore['get']>>>();
  const backing: CredentialStore = {
    async get(key) {
      return values.get(key) ?? null;
    },
    async set(key, secret, metadata) {
      values.set(key, { key, secret, metadata, updated_at: 1 });
    },
    async delete(key) {
      return values.delete(key);
    },
    async listKeys(prefix = '') {
      return [...values.keys()].filter((key) => key.startsWith(prefix));
    },
    withRefreshLock(_id, run) {
      return run();
    },
  };
  const writes: string[] = [];
  return {
    writes,
    store: {
      ...backing,
      async set(key: string, value: string, metadata?: CredentialMetadata) {
        beforeWrite?.('credential.set');
        writes.push(key);
        await backing.set(key, value, metadata);
      },
      async delete(key: string) {
        beforeWrite?.('credential.delete');
        writes.push(key);
        return backing.delete(key);
      },
    },
  };
}

export interface SourceDoor {
  readonly name: string;
  readonly write: boolean;
}

export type Revocation = 'confirmed' | 'failed' | 'timed out' | 'undeclared';

function recordDoors<T extends object>(
  target: T,
  prefix: string,
  writes: readonly string[],
  visit: NonNullable<FixtureOptions['visit']>,
): T {
  return new Proxy(
    { ...target },
    {
      get(object, property) {
        const value = Reflect.get(object, property);
        if (typeof value !== 'function' || typeof property !== 'string') return value;
        return async (...args: unknown[]) => {
          await visit({ name: `${prefix}.${property}`, write: writes.includes(property) });
          return Reflect.apply(value, object, args);
        };
      },
    },
  );
}

function provider(options: FixtureOptions) {
  const requests: { path: string; authorization: string | null; body: string }[] = [];
  const undeclaredRequests: string[] = [];
  const tokenEntered = Promise.withResolvers<void>();
  const tokenRelease = Promise.withResolvers<void>();
  const undeclared = bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      undeclaredRequests.push(request.url);
      return Response.json({ access_token: access, refresh_token: refresh, token_type: 'Bearer' });
    },
  });
  const server = bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body = await request.text();
      requests.push({ path, authorization: request.headers.get('authorization'), body });
      if (path === '/token') {
        if (new URLSearchParams(body).get('code') === 'redirect-me') {
          return Response.redirect(undeclared.url, 307);
        }
        tokenEntered.resolve();
        if (options.holdToken) await tokenRelease.promise;
        try {
          await options.visit?.({ name: 'provider.token', write: false });
        } catch {
          return new Response('synthetic token rejection', { status: 400 });
        }
        return Response.json({
          access_token: access,
          refresh_token: refresh,
          token_type: 'Bearer',
        });
      }
      if (path === '/revoke') {
        if (options.revocation === 'failed') {
          return new Response('synthetic revocation rejected', { status: 400 });
        }
        if (options.revocation === 'timed out') await tokenRelease.promise;
        return new Response(null);
      }
      return new Response('synthetic provider');
    },
  });
  return { server, requests, undeclared, undeclaredRequests, tokenEntered, tokenRelease };
}

async function absentFromFiles(dir: string, values: readonly string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await absentFromFiles(path, values);
    if (!entry.isFile()) continue;
    const bytes = await readFile(path);
    for (const value of values) expect(bytes.includes(value)).toBe(false);
  }
}

interface FixtureOptions {
  holdToken?: boolean;
  visit?: (door: SourceDoor) => void | Promise<void>;
  afterManage?: (operation: ManageOperation) => void;
  stallPair?: boolean;
  revocation?: Revocation;
  runPair?: boolean;
  failUnlink?: boolean;
  freshness?: Queue['requestFreshness'];
  beforeWrite?: (step: string) => void;
}

async function startFixture(dataDir: string, options: FixtureOptions) {
  const credentials = recordingCredentials(options.beforeWrite);
  const { server, requests, undeclared, undeclaredRequests, tokenEntered, tokenRelease } =
    provider(options);
  const visit = options.visit;
  if (options.stallPair || options.revocation === 'timed out') {
    const stallLimit = limits.LOCAL_MODEL_START_POLL_MS;
    await writeFile(
      join(dataDir, 'limits.yaml'),
      `HELPER_COMMAND_STALL_MS: ${stallLimit}\nCONNECTOR_HTTP_STALL_MS: ${stallLimit}\n`,
    );
  }
  const origin = server.url.origin;
  const oauth = fakeConnector({
    ...descriptor(oauthSource, {
      kind: 'oauth2',
      authUrl: origin + '/authorize',
      tokenUrl: origin + '/token',
      ...(options.revocation === 'undeclared' ? {} : { revocationUrl: origin + '/revoke' }),
      scopes: ['fixture.read'],
      pkce: true,
      clientAuth: 'header',
    }),
    http: { signed: [origin] },
  });
  const sessionCalls: string[] = [];
  const pairingAccountIds: string[] = [];
  const helperOutput: string[] = [];
  const helperProgram = join(dataDir, helperPath);
  await writeFile(
    helperProgram,
    options.stallPair
      ? 'setInterval(() => {}, Number(process.argv.at(-2)));'
      : 'console.log(process.argv.at(-1));',
  );
  async function runHelper(ctx: Parameters<CustomSessionAuth['begin']>[0], action: string) {
    await visit?.({ name: `helper.${action}`, write: false });
    const result = await ctx.local?.run(action);
    if (options.stallPair) {
      helperOutput.push(result?.outcome === 'transient' ? result.message : 'helper did not stall');
    }
    if (result?.outcome === 'ok' && result.exit_code === 0) {
      helperOutput.push(result.output.trim());
      return true;
    }
    return false;
  }
  const unlinkFailure = 'synthetic unlink provider text';
  const custom: CustomSessionAuth = {
    async begin(ctx) {
      pairingAccountIds.push(ctx.accountId);
      await visit?.({ name: 'connector.begin', write: false });
      sessionCalls.push('begin');
      if (options.runPair) {
        if (!(await runHelper(ctx, 'pair'))) {
          return {
            kind: 'instructions',
            prompt: 'Pairing helper did not run',
            sessionId: 'fixture',
          };
        }
      }
      return { kind: 'qr', prompt: 'Scan to pair', data: pairing, sessionId: 'fixture-pairing' };
    },
    async complete(ctx) {
      await visit?.({ name: 'connector.complete', write: false });
      sessionCalls.push('complete');
      await visit?.({ name: 'helper.read', write: false });
      const status = await ctx.local?.read(join(handover, handoverFile));
      if (status?.outcome !== 'ok' || !new TextDecoder().decode(status.bytes).includes('paired')) {
        return { status: 'needs_owner' };
      }
      await ctx.sessionStore.set('session', session);
      return {
        status: 'ok',
        external_account_id: 'paired-account',
        display_name: 'Paired account',
      };
    },
    async validate(ctx) {
      await visit?.({ name: 'connector.validate', write: false });
      sessionCalls.push('validate');
      return { status: (await ctx.sessionStore.get('session')) === session ? 'ok' : 'needs_owner' };
    },
    async revoke(ctx) {
      sessionCalls.push('unlink');
      await runHelper(ctx, 'unlink');
      if (options.failUnlink) throw new Error(unlinkFailure);
      await ctx.sessionStore.delete('session');
    },
  };
  const chat = {
    ...fakeConnector({
      ...descriptor(sessionSource, { kind: 'custom_session', label: 'Fixture pairing' }),
      displayName: sessionDisplayName,
      local: { helper: helperName, handover },
    }),
    session: custom,
  };
  const connectors = [oauth, chat];
  const connectorRegistry = createConnectorRegistry(connectors.map(({ descriptor }) => descriptor));
  const queueCalls: { filter: ItemFilter | undefined; force: boolean | undefined }[] = [];
  const release = Promise.withResolvers<Awaited<ReturnType<Queue['requestFreshness']>>>();
  const entered = Promise.withResolvers<void>();
  let now = Date.now();
  let realStore: Store | undefined;
  let realGate: Gate | undefined;
  const nowMs = () => now;
  const install = await allocateTestInstall(dataDir);
  const credentialDoor = visit
    ? recordDoors(credentials.store, 'credential', ['set', 'delete'], visit)
    : credentials.store;
  const { deps } = createFakeEngineHarness({ dataDir, credentials: credentialDoor });
  const logs: string[] = [];
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const original = methods.map((method) => [method, console[method]] as const);
  for (const method of methods)
    console[method] = (...args) => {
      logs.push(format(...args));
    };
  const restore = () => {
    tokenRelease.resolve();
    for (const [method, log] of original) console[method] = log;
    server.stop(true);
    undeclared.stop(true);
  };
  try {
    const engine = await startEngineDaemon({
      ...install,
      nowMs,
      holdDataFolder: createMemoryFolderHolder(),
      deps: {
        ...deps,
        connectorRegistry,
        async openStore(mergedLimits) {
          const opened: Store = await openStore(dataDir, {
            limits: mergedLimits,
            secretScreen: createScriptedSecretScreen(),
          });
          realStore = {
            ...opened,
            async upsertAccount(input) {
              options.beforeWrite?.('account.upsert');
              return opened.upsertAccount(input);
            },
            async updateAccountHealth(id, patch) {
              options.beforeWrite?.('account.updateHealth');
              return opened.updateAccountHealth(id, patch);
            },
          };
          return realStore;
        },
        gate: {
          ...gateModule,
          createGate(engineDeps) {
            // The merged L12 build still takes the first L4 executor as settings.
            const gateDeps = { ...engineDeps, settings: engineDeps.executors[0]! };
            realGate = gateModule.createGate(gateDeps);
            return realGate;
          },
        },
        queue: {
          ...deps.queue,
          createQueue(queueDeps) {
            const queue = createQueue({
              ...queueDeps,
              connectors,
              helpers: {
                [helperName]: {
                  program: process.execPath,
                  actions: {
                    pair: {
                      args: [helperProgram, String(limits.HELPER_COMMAND_STALL_MS), 'pair'],
                      wait: true,
                    },
                    unlink: { args: [helperProgram, 'unlink'], wait: true },
                  },
                },
              },
            });
            return {
              ...queue,
              async requestFreshness(filter, requestOptions) {
                queueCalls.push({ filter, force: requestOptions?.force });
                entered.resolve();
                if (options.freshness) return options.freshness(filter, requestOptions);
                return release.promise;
              },
            };
          },
        },
        createExecutors(parts) {
          function recordSession(ctx: ConnectorContext) {
            if (!visit || !isCustomSessionContext(ctx)) return ctx;
            const sessionStore = recordDoors(ctx.sessionStore, 'session', [], visit);
            return { ...ctx, sessionStore };
          }
          const queue: Queue = visit
            ? {
                ...parts.queue,
                async withConnector(accountId, fn) {
                  await visit({ name: 'queue.withConnector', write: false });
                  return parts.queue.withConnector(accountId, async (connector, ctx) => {
                    await visit({ name: 'queue.connectorContext', write: false });
                    return fn(connector, recordSession(ctx));
                  });
                },
                async withPendingConnector(source, part, accountId, fn) {
                  await visit({ name: 'queue.withPendingConnector', write: false });
                  return parts.queue.withPendingConnector(
                    source,
                    part,
                    accountId,
                    async (connector, ctx) => {
                      await visit({ name: 'queue.pendingConnectorContext', write: false });
                      return fn(connector, recordSession(ctx));
                    },
                  );
                },
              }
            : parts.queue;
          const { executor, signInDoor } = createSourceOperations({
            ...parts,
            connectors,
            store: visit
              ? recordDoors(parts.store, 'account', ['upsertAccount', 'updateAccountHealth'], visit)
              : parts.store,
            credentialStore: parts.credentials,
            queue,
            signInCallbackPath: ENGINE_V1_ROUTES.signInCallback,
            ...{ signInOpenPath: ENGINE_V1_ROUTES.signInOpen },
          });
          return {
            executors: [
              options.afterManage
                ? {
                    ...executor,
                    execute(...args) {
                      const result = executor.execute(...args);
                      options.afterManage?.(args[0]);
                      return result;
                    },
                  }
                : executor,
            ],
            signInDoor: {
              // L4 requires the method at boot. On the first build this branch
              // only reports the missing seam if the test reaches the open route.
              ...signInDoor,
              async openSignIn(input) {
                if (typeof signInDoor.openSignIn !== 'function') {
                  throw new Error('L16 SignInDoor.openSignIn is absent');
                }
                return signInDoor.openSignIn(input);
              },
            },
          };
        },
      },
    });
    if (!realStore || !realGate) throw new Error('Engine did not compose the store and gate');
    const base = engine.url;
    const store: Store = realStore;
    const gate: Gate = realGate;
    return {
      dataDir,
      base,
      install,
      gate,
      store,
      requests,
      undeclaredRequests,
      oauth,
      sessionCalls,
      pairingAccountIds,
      helperOutput,
      unlinkFailure,
      tokenEntered,
      tokenRelease,
      issue: (surface: Parameters<typeof issue>[1]) => issue(engine, surface),
      credentials,
      logs,
      queueCalls,
      release,
      entered,
      session,
      async close() {
        tokenRelease.resolve();
        release.resolve({ sources: [], all_fresh: true });
        try {
          await engine.stop();
        } finally {
          restore();
        }
      },
      async tap(operation: ManageOperation) {
        const check = await gate.checkApproval(owner, { verb: 'manage', operation, turn });
        if (!check) throw new Error('Expected the gate to ask for a tap');
        await gate.decideApproval(owner, check.approval_id, 'approve', 'openclaw');
        const reply = await gate.manage(owner, operation);
        return { reply };
      },
      nowMs,
      setNow(ms: number) {
        now = ms;
      },
      async register(token?: string) {
        const bearer = token ?? (await issue(engine, 'cli'));
        return fetch(new URL(ENGINE_V1_ROUTES.signInSecret, base), {
          method: 'POST',
          headers: {
            authorization: `Bearer ${bearer}`,
            'content-type': 'application/json',
            connection: 'close',
          },
          body: JSON.stringify({
            kind: 'oauth_app',
            source: oauthSource,
            client_id: clientId,
            client_secret: clientSecret,
          }),
        });
      },
      async callback(
        state: string,
        params: Record<string, string> = { code: callbackCode },
        cookie?: string,
      ) {
        const url = new URL(ENGINE_V1_ROUTES.signInCallback, base);
        url.search = new URLSearchParams({ state, ...params }).toString();
        const headers = { connection: 'close', ...(cookie ? { cookie } : {}) };
        const response = await fetch(url, { headers });
        return { status: response.status, text: await response.text() };
      },
      async plantHandover(accountId: string) {
        const dir = join(accountHelperFolder(dataDir, accountId), handover);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, handoverFile), '{"status":"paired"}');
      },
      async seedSession(status: 'active' | 'auth_error') {
        return store.upsertAccount({
          id: 'fixture-chat-account',
          source: sessionSource,
          part,
          external_account_id: 'paired-account',
          display_name: 'Fixture account label',
          status,
        });
      },
      async seed(status: 'active' | 'auth_error' = 'active') {
        return store.upsertAccount({
          id: 'fixture-held-account',
          source: oauthSource,
          part,
          external_account_id: 'external-fixture',
          display_name: 'Held account',
          status,
        });
      },
      async seedItem(accountId: string, externalId: string) {
        const body = `Held body for ${externalId}`;
        const hash = createHash('sha256').update(body).digest('hex');
        return store.importSettledItem({
          account_id: accountId,
          source: oauthSource,
          external_id: externalId,
          media_kind: 'document',
          title: externalId,
          body_text: body,
          body_hash: hash,
          settled_tier: LEVEL_PRIVATE,
          settled_tier_source: 'judge',
          screened_hash: hash,
          extract_status: 'ready',
        });
      },
      async assertNoLeak(values: readonly string[], ...replies: unknown[]) {
        const publicOutput = JSON.stringify([logs, ...replies]);
        for (const value of values) expect(publicOutput).not.toContain(value);
        await absentFromFiles(dataDir, values);
      },
    };
  } catch (error) {
    restore();
    throw error;
  }
}

export async function openSignIn(base: string, address: URL) {
  assert.equal(address.origin, new URL(base).origin, 'Expected the engine sign-in open address');
  assert.equal(address.pathname, ENGINE_V1_ROUTES.signInOpen);
  const response = await fetch(address, { redirect: 'manual', headers: { connection: 'close' } });
  const location = response.headers.get('location');
  assert.ok(location, 'Engine sign-in open route did not redirect');
  const provider = new URL(location);
  const state = provider.searchParams.get('state');
  assert.ok(state, 'Provider redirect is missing the callback state');
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie, 'Engine sign-in open route did not set a browser cookie');
  return { provider, state, cookie };
}

export type Fixture = Awaited<ReturnType<typeof startFixture>>;

export async function withSources(
  run: (fixture: Fixture) => Promise<void>,
  options: FixtureOptions = {},
) {
  await withTempDir('olympus-source-must-hold-', async (dir) => {
    const fixture = await startFixture(dir, options);
    try {
      await run(fixture);
    } finally {
      await fixture.close();
    }
  });
}
