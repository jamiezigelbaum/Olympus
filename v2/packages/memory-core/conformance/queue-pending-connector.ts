// Amendment 57. Run through the real queue and store using synthetic sign-in state.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import { accountHelperFolder } from '../src/account-files.ts';
import { isCustomSessionContext } from '../src/connectors/session-context.ts';
import type { Connector, ConnectorContext, SourceDescriptor } from '../src/contracts/connector.ts';
import type { CredentialStore } from '../src/contracts/credential-store.ts';
import type { Queue } from '../src/contracts/queue.ts';
import type { Store } from '../src/contracts/store.ts';
import type { QueueStageHelpers } from './queue-stages.ts';

type Helpers = Pick<QueueStageHelpers, 'makeQueue' | 'buildDeps' | 'makeElevatedScope'> & {
  readonly makeOnAskDescriptor: (sourceId: string) => SourceDescriptor;
};

const source = 'synthetic-pending-session';
const unsignedSource = 'synthetic-pending-no-auth';
const part = 'default';
const pendingId = 'synthetic-pending-account';
const handover = 'spool';
const sessionKey = 'fixture-key';
const sessionValue = 'fixture-value';
const origin = 'https://pending-session.example.test';
const signedOrigin = 'https://signed-pending-session.example.test';

function sessionHandles(ctx: ConnectorContext) {
  if (!isCustomSessionContext(ctx) || !ctx.local) {
    fail('Expected both sessionStore and local for the custom-session connector');
  }
  return { sessionStore: ctx.sessionStore, local: ctx.local };
}

function upsertFixtureAccount(store: Store) {
  return store.upsertAccount({
    id: pendingId,
    source,
    part,
    external_account_id: 'synthetic-external-account',
    display_name: 'Synthetic account',
  });
}

export function registerQueuePendingConnectorConformance(helpers: Helpers): void {
  const { makeQueue, buildDeps, makeElevatedScope, makeOnAskDescriptor } = helpers;

  async function withPendingFixture(
    fn: (queue: Queue, store: Store, dir: string, credentials: CredentialStore) => Promise<void>,
  ) {
    await withTempDir('olympus-queue-pending-connector-', async (dir) => {
      const harness = await makeQueue(dir);
      try {
        const sessionConnector: Connector = {
          descriptor: {
            ...makeOnAskDescriptor(source),
            auth: { kind: 'custom_session', label: 'Synthetic session' },
            http: { signed: [signedOrigin], open: [origin] },
            local: { helper: harness.localHelper ?? 'whatsapp-bridge', handover },
          },
          async sync() {
            return { outcome: 'ok', items_emitted: 0 };
          },
          session: {
            async begin() {
              return { kind: 'code', prompt: 'Enter code', sessionId: 'synthetic-session' };
            },
            async complete() {
              return { status: 'ok' };
            },
            async validate() {
              return { status: 'ok' };
            },
            async revoke() {},
          },
        };
        const unsignedConnector: Connector = {
          descriptor: makeOnAskDescriptor(unsignedSource),
          sync: sessionConnector.sync,
        };
        const queue = harness.createQueue(
          buildDeps(harness, dir, {
            connectors: [sessionConnector, unsignedConnector],
            sortStage: {
              async sort() {
                return { verdicts: [], undecided: [] };
              },
            },
            elevatedScope: makeElevatedScope('conformance-queue-pending-connector'),
          }),
        );
        try {
          await fn(queue, harness.store, dir, harness.credentialStore);
        } finally {
          await queue.stop();
        }
      } finally {
        await harness.cleanup?.();
      }
    });
  }

  test('A57: withConnector reads the pending session key and helper file after account upsert', async () => {
    await withPendingFixture(async (queue, store, dir) => {
      const fixtureFile = 'fixture.txt';
      await queue.withPendingConnector(source, part, pendingId, async (_connector, ctx) => {
        const { sessionStore } = sessionHandles(ctx);
        await sessionStore.set(sessionKey, sessionValue);
        const handoverDir = join(accountHelperFolder(dir, pendingId), handover);
        await mkdir(handoverDir, { recursive: true, mode: 0o700 });
        await writeFile(join(handoverDir, fixtureFile), 'fixture contents');
      });

      const account = await upsertFixtureAccount(store);
      expect(account.id).toBe(pendingId);
      await queue.withConnector(account.id, async (_connector, ctx) => {
        const { sessionStore, local } = sessionHandles(ctx);
        expect(await sessionStore.get(sessionKey)).toBe(sessionValue);
        const listing = await local.list(handover);
        if (listing.outcome !== 'ok') fail(`Could not list helper files: ${listing.outcome}`);
        expect(listing.entries.map((entry) => entry.name)).toEqual([fixtureFile]);
      });
    });
  });

  test('A57: a pending context rejects emit, getCursor and isKnownExternalId', async () => {
    await withPendingFixture(async (queue) => {
      await queue.withPendingConnector(source, part, pendingId, async (_connector, ctx) => {
        const externalId = 'synthetic-item';
        await expect(
          ctx.emit({
            items: [
              {
                part,
                external_id: externalId,
                media_kind: 'bookmark',
                title: 'Synthetic bookmark',
                saved_at: ctx.nowMs(),
              },
            ],
          }),
        ).rejects.toThrow();
        await expect(ctx.getCursor()).rejects.toThrow();
        await expect(ctx.isKnownExternalId(externalId)).rejects.toThrow();
      });
    });
  });

  test('A57: pending HTTP sends no sign-in header to a declared signed origin', async () => {
    await withPendingFixture(async (queue, _store, _dir, credentials) => {
      const token = 'synthetic-pending-token';
      await credentials.set(`${pendingId}.oauth.access_token`, token, {
        account_id: pendingId,
      });
      const url = `${signedOrigin}/fixture`;
      const calls: { url: string; headers: Headers; body: string }[] = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const request = new Request(input, init);
          calls.push({ url: request.url, headers: request.headers, body: await request.text() });
          return new Response('fixture response');
        },
        { preconnect: () => {} },
      );
      try {
        await queue.withPendingConnector(source, part, pendingId, async (_connector, ctx) => {
          expect((await ctx.http({ method: 'GET', url })).outcome).toBe('ok');
        });
        expect(calls.map((call) => call.url)).toEqual([url]);
        for (const call of calls) {
          expect(call.url).not.toContain(token);
          expect(call.headers.get('authorization')).toBeNull();
          for (const [name, value] of call.headers) {
            expect(name).not.toContain(token);
            expect(value).not.toContain(token);
          }
          expect(call.body).not.toContain(token);
        }
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  test('A57: an existing account or a non-session source is refused before fn runs', async () => {
    await withPendingFixture(async (queue, store) => {
      const account = await upsertFixtureAccount(store);
      const calls: string[] = [];
      const fn = async (_connector: Connector, ctx: ConnectorContext) => {
        calls.push(ctx.accountId);
      };

      await expect(queue.withPendingConnector(source, part, account.id, fn)).rejects.toThrow();
      await expect(
        queue.withPendingConnector(unsignedSource, part, 'synthetic-unregistered-account', fn),
      ).rejects.toThrow();
      expect(calls).toEqual([]);
    });
  });

  test('A57: kept pending sessionStore, local and http refuse after their unit settles', async () => {
    await withPendingFixture(async (queue, _store, dir) => {
      const originalFetch = globalThis.fetch;
      const request = { method: 'GET', url: `${origin}/fixture` } as const;
      let transportCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          transportCalls += 1;
          return new Response('fixture response');
        },
        { preconnect: () => {} },
      );
      try {
        const handoverDir = join(accountHelperFolder(dir, pendingId), handover);
        await mkdir(handoverDir, { recursive: true, mode: 0o700 });
        const { sessionStore, local, http } = await queue.withPendingConnector(
          source,
          part,
          pendingId,
          async (_connector, ctx) => {
            const handles = sessionHandles(ctx);
            await handles.sessionStore.set(sessionKey, sessionValue);
            expect(await handles.sessionStore.get(sessionKey)).toBe(sessionValue);
            expect((await handles.local.list(handover)).outcome).toBe('ok');
            expect((await ctx.http(request)).outcome).toBe('ok');
            return { ...handles, http: ctx.http.bind(ctx) };
          },
        );
        await expect(sessionStore.get(sessionKey)).rejects.toThrow();
        await expect(local.list(handover)).rejects.toThrow();
        await expect(http(request)).rejects.toThrow();
        expect(transportCalls).toBe(1);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  test('A57: pending calls for the same id start one at a time', async () => {
    await withPendingFixture(async (queue) => {
      const firstEntered = Promise.withResolvers<void>();
      const releaseFirst = Promise.withResolvers<void>();
      const events: string[] = [];
      const first = queue.withPendingConnector(source, part, pendingId, async () => {
        events.push('first-start');
        firstEntered.resolve();
        await releaseFirst.promise;
        events.push('first-end');
      });
      const calls = [first];
      try {
        await Promise.race([firstEntered.promise, first]);
        expect(events).toEqual(['first-start']);
        const second = queue.withPendingConnector(source, part, pendingId, async () => {
          events.push('second-start');
        });
        calls.push(second);
        void second.catch(() => undefined);

        await setImmediate();
        expect(events).toEqual(['first-start']);
        releaseFirst.resolve();
        await Promise.all(calls);
        expect(events).toEqual(['first-start', 'first-end', 'second-start']);
      } finally {
        releaseFirst.resolve();
        await Promise.allSettled(calls);
      }
    });
  });
}
