import { format } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  Connector,
  ConnectorContext,
  CredentialMetadata,
  CustomSessionAuth,
  ItemFilter,
  Limits,
  Queue,
  SourceDescriptor,
  Store,
} from '../../../memory-core/src/index.ts';
import {
  accountHelperFolder,
  createConnectorRegistry,
  DEFAULT_LIMITS,
} from '../../../memory-core/src/index.ts';
import { expect, withTempDir } from '../../../../testkit.ts';
import type { Gate, GateCaller, GateModule } from '../../src/contracts.ts';
import { ENGINE_V1_ROUTES, type ManageOperation } from '../../src/engine/api-types.ts';
import type { TurnFacts } from '../../../memory-core/src/index.ts';
type CredentialStore = import('../../../memory-core/src/index.ts').CredentialStore;
const turn: TurnFacts = {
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
      spawn(
        argv: string[],
        options: { stdout: 'pipe' },
      ): {
        exited: Promise<number>;
        stdout: ReadableStream<Uint8Array>;
      };
      file(url: URL): { exists(): Promise<boolean> };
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

// Amendment 44 wire shape, until its types reach this branch.
export type SignInStep =
  | { kind: 'open_address'; address: string }
  | { kind: 'show_code'; form: 'qr' | 'code'; code: string }
  | { kind: 'owner_step'; step: 'app_registration_at_terminal' }
  | { kind: 'done' };

export function step(reply: Awaited<ReturnType<Gate['manage']>>): SignInStep | undefined {
  const result = settled(reply);
  return (result as typeof result & { sign_in?: SignInStep }).sign_in;
}

function route(name: 'signInSecret' | 'signInCallback') {
  const path = (ENGINE_V1_ROUTES as Record<string, string>)[name];
  if (!path) throw new Error(`Amendment 44 route ${name} is absent`);
  return path;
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

function recordingCredentials() {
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
        writes.push(key);
        await backing.set(key, value, metadata);
      },
      async delete(key: string) {
        writes.push(key);
        return backing.delete(key);
      },
    },
  };
}

function provider(holdToken: boolean) {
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
        if (holdToken) await tokenRelease.promise;
        return Response.json({
          access_token: access,
          refresh_token: refresh,
          token_type: 'Bearer',
        });
      }
      return new Response(path === '/revoke' ? null : 'synthetic provider');
    },
  });
  return { server, requests, undeclared, undeclaredRequests, tokenEntered, tokenRelease };
}

export interface SourceOperationsDeps {
  store: Store;
  credentialStore: ReturnType<typeof recordingCredentials>['store'];
  queue: Pick<Queue, 'requestFreshness'>;
  limits: Limits;
  connectorRegistry: ReturnType<typeof createConnectorRegistry>;
  connectors: readonly Connector[];
  dataDir: string;
  dashboardBaseUrl: string;
  signInCallbackPath: string;
  nowMs: () => number;
}

async function sourceOperationsFactory() {
  // A single adapter for the new composition export. No operation is invoked here.
  const sourceEntry = '../../src/sources/index.ts';
  if (!(await bun.file(new URL(sourceEntry, import.meta.url)).exists())) {
    throw new Error('L16 source operations entry src/sources/index.ts is absent');
  }
  // @ts-ignore The L16 composition entry is intentionally absent before the build.
  const { createSourceOperations } = await import('../../src/sources/index.ts');
  if (typeof createSourceOperations !== 'function') {
    throw new Error('L16 createSourceOperations composition export is absent');
  }
  return createSourceOperations;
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
  runPair?: boolean;
  failUnlink?: boolean;
  freshness?: Queue['requestFreshness'];
}

async function startFixture(dataDir: string, options: FixtureOptions) {
  const createSourceOperations = await sourceOperationsFactory();
  const { startEngineDaemon } = await import('../../src/engine/index.ts');
  const { allocateTestInstall, createFakeEngineHarness, createMemoryFolderHolder } = await import(
    '../engine-test-helpers.ts'
  );
  const { issue } = await import('../engine-second-step-fixture.ts');
  // @ts-ignore The L12 package implementation is merged independently.
  const gateModule: GateModule = await import('../../src/gate/index.ts');
  // @ts-ignore The L1 package implementation is merged independently.
  const { openStore } = await import('../../../memory-core/src/store/index.ts');
  const { createScriptedSecretScreen } = await import('../../../memory-core/conformance/store.ts');
  const credentials = recordingCredentials();
  const { server, requests, undeclared, undeclaredRequests, tokenEntered, tokenRelease } = provider(
    options.holdToken ?? false,
  );
  const origin = server.url.origin;
  const oauth = fakeConnector({
    ...descriptor(oauthSource, {
      kind: 'oauth2',
      authUrl: origin + '/authorize',
      tokenUrl: origin + '/token',
      revocationUrl: origin + '/revoke',
      scopes: ['fixture.read'],
      pkce: true,
      clientAuth: 'header',
    }),
    http: { signed: [origin] },
  });
  const sessionCalls: string[] = [];
  const helperOutput: string[] = [];
  const unlinkFailure = 'synthetic unlink provider text';
  const custom: CustomSessionAuth = {
    async begin(ctx) {
      sessionCalls.push('begin');
      if (options.runPair) {
        const paired = await ctx.local?.run('pair');
        if (paired?.outcome !== 'ok') {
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
      sessionCalls.push('complete');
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
      sessionCalls.push('validate');
      return { status: (await ctx.sessionStore.get('session')) === session ? 'ok' : 'needs_owner' };
    },
    async revoke(ctx) {
      if (options.failUnlink) {
        sessionCalls.push('unlink');
        await ctx.local?.run('unlink');
        throw new Error(unlinkFailure);
      }
      await ctx.sessionStore.delete('session');
    },
  };
  const chat = {
    ...fakeConnector({
      ...descriptor(sessionSource, { kind: 'custom_session', label: 'Fixture pairing' }),
      local: { helper: 'fixture-bridge', handover },
    }),
    session: custom,
  };
  const connectors = [oauth, chat];
  const connectorRegistry = createConnectorRegistry(connectors.map(({ descriptor }) => descriptor));
  const queueCalls: { filter: ItemFilter | undefined; force: boolean | undefined }[] = [];
  const release = Promise.withResolvers<Awaited<ReturnType<Queue['requestFreshness']>>>();
  const entered = Promise.withResolvers<void>();
  let now = 1;
  let realStore: Store | undefined;
  let realGate: Gate | undefined;
  const nowMs = () => now;
  const install = await allocateTestInstall(dataDir);
  const baseUrl = `http://${install.host}:${install.port}`;
  const { deps } = createFakeEngineHarness({ dataDir, credentials: credentials.store });
  let queue: Queue;
  let composedByDaemon = false;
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
          realStore = opened;
          return opened;
        },
        gate: {
          ...gateModule,
          createGate(engineDeps) {
            if (composedByDaemon) {
              realGate = gateModule.createGate(engineDeps);
              return realGate;
            }
            // Before L4 step ten, compose the real gate for manage-only tests here.
            // HTTP requests always go to the daemon's own router.
            const store = realStore;
            if (!store) throw new Error('Expected the daemon to open the store before the gate');
            const { executor } = createSourceOperations({
              store,
              queue,
              connectorRegistry,
              connectors,
              dataDir,
              dashboardBaseUrl: baseUrl,
              signInCallbackPath: route('signInCallback'),
              credentialStore: credentials.store,
              limits: engineDeps.limits,
              nowMs,
            });
            realGate = gateModule.createGate({
              ...engineDeps,
              store,
              dataDir,
              dashboardBaseUrl: baseUrl,
              executors: [...(engineDeps.executors ?? []), executor],
            });
            return realGate;
          },
        },
        queue: {
          ...deps.queue,
          createQueue(queueDeps) {
            const fixtureQueue = {
              ...deps.queue.createQueue(queueDeps),
              async requestFreshness(
                ...[filter, requestOptions]: Parameters<Queue['requestFreshness']>
              ) {
                queueCalls.push({ filter, force: requestOptions?.force });
                entered.resolve();
                if (options.freshness) return options.freshness(filter, requestOptions);
                return release.promise;
              },
              // Amendment 46's queue seam. The local action really starts a Bun process.
              async withConnector<T>(
                accountId: string,
                run: (connector: Connector, ctx: ConnectorContext) => Promise<T>,
              ) {
                const unavailable = async () => ({
                  outcome: 'item_bad' as const,
                  message: 'Fixture helper only runs actions',
                });
                const prefix = `${accountId}.session.`;
                return run(chat, {
                  accountId,
                  sourceId: sessionSource,
                  partId: part,
                  limits: queueDeps.limits,
                  signal: new AbortController().signal,
                  nowMs,
                  http: async () => ({ outcome: 'item_bad', status: 0, message: 'Fixture' }),
                  getCursor: async () => ({}),
                  isKnownExternalId: async () => false,
                  emit: async () => ({ accepted: 0 }),
                  sessionStore: {
                    get: async (key) => (await credentials.store.get(prefix + key))?.secret ?? null,
                    set: (key, secret) =>
                      credentials.store.set(prefix + key, secret, { account_id: accountId }),
                    delete: (key) => credentials.store.delete(prefix + key),
                    keys: async () =>
                      (await credentials.store.listKeys(prefix)).map((key) =>
                        key.slice(prefix.length),
                      ),
                  },
                  local: {
                    list: unavailable,
                    async read(rel) {
                      if (rel !== join(handover, handoverFile)) return unavailable();
                      const path = join(accountHelperFolder(dataDir, accountId), rel);
                      try {
                        const bytes = await readFile(path);
                        return { outcome: 'ok', bytes, modified_ms: nowMs() };
                      } catch (error) {
                        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                        return unavailable();
                      }
                    },
                    remove: unavailable,
                    async run(action) {
                      const helper = bun.spawn(
                        [process.execPath, '-e', 'console.log(process.argv.at(-1))', action],
                        { stdout: 'pipe' },
                      );
                      const output = (await new Response(helper.stdout).text()).trim();
                      helperOutput.push(output);
                      return { outcome: 'ok', exit_code: await helper.exited, output };
                    },
                  },
                });
              },
            };
            queue = fixtureQueue;
            return fixtureQueue;
          },
        },
        // Amendment 43/44 composition: the daemon builds the executor and the sign-in handlers
        // together from the same made parts. The fixture never handles either HTTP route.
        ...{
          createSourceOperations(parts: SourceOperationsDeps) {
            composedByDaemon = true;
            return createSourceOperations({
              ...parts,
              connectors,
              connectorRegistry,
              signInCallbackPath: route('signInCallback'),
            });
          },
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
      async tap(operation: ManageOperation, beforeManage?: (expiry: number) => void) {
        const check = await gate.checkApproval(owner, { verb: 'manage', operation, turn });
        if (!check) throw new Error('Expected the gate to ask for a tap');
        const approved = await gate.decideApproval(owner, check.approval_id, 'approve', 'openclaw');
        beforeManage?.(approved.expires_at);
        const reply = await gate.manage(owner, operation);
        return { reply, expires: approved.expires_at };
      },
      expire(expires: number) {
        now = expires + 1;
      },
      setNow(ms: number) {
        now = ms;
      },
      async register(token?: string) {
        const bearer = token ?? (await issue(engine, 'cli'));
        return fetch(new URL(route('signInSecret'), base), {
          method: 'POST',
          headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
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
        const url = new URL(route('signInCallback'), base);
        url.search = new URLSearchParams({ state, ...params }).toString();
        const response = await fetch(url, { headers: cookie ? { cookie } : undefined });
        return { status: response.status, text: await response.text() };
      },
      async plantHandover(accountId: string) {
        const dir = join(accountHelperFolder(dataDir, accountId), handover);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, handoverFile), '{"status":"paired"}');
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
        return store.upsertItem({
          account_id: accountId,
          source: oauthSource,
          external_id: externalId,
          media_kind: 'document',
          title: externalId,
          body_text: body,
          body_hash: hash,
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
