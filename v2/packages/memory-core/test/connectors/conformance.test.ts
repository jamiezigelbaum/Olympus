import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '../../../../testkit.ts';
import {
  type ConnectorTestHarness,
  runConnectorConformance,
  type ScriptedConnectorContextBuilder,
  verifyConnectorFollowsChangedLimit,
  verifyConnectorSync,
} from '../../conformance/connector.ts';
import { accountHelperFolder } from '../../src/account-files.ts';
import { createConnectorContext } from '../../src/connectors/context.ts';
import type { ConnectorHttpRequest, NormalizedBatch } from '../../src/contracts/connector.ts';
import type { Account } from '../../src/types.ts';
import {
  addAccount,
  descriptor,
  epoch,
  item,
  limits,
  makeCredentials,
  part,
  scriptedConnector,
  source,
  storedItems,
  withStore,
} from '../queue/fixture.ts';
import { withHttp } from './local-http-fixture.ts';

const httpHandler = () => ({
  outcome: 'ok' as const,
  status: 200,
  headers: {},
  bodyText: 'fixture-record',
});

const harness = (origin: string): ConnectorTestHarness => ({
  connector: scriptedConnector(
    async (ctx) => {
      const page = await ctx.http({ method: 'GET', url: `${origin}/records` });
      if (page.outcome !== 'ok') {
        return { outcome: page.outcome, items_emitted: 0 };
      }
      const items = ['first', 'second']
        .slice(0, ctx.limits.CONNECTOR_OVERLAP_STOP_ITEMS)
        .map((suffix) => ({
          ...item(`${page.bodyText}-${suffix}`),
          conversation_external_id: 'trail',
          sender: {
            is_from_me: false,
            identities: [
              { kind: 'handle' as const, value_norm: 'trail-walker', name_source: 'raw' as const },
            ],
          },
          ...(page.bodyText === 'deleted' ? { status: 'deleted' as const } : {}),
        }));
      const result = await ctx.emit({
        conversations: [{ external_id: 'trail', kind: 'group', title: 'Trail Chat' }],
        items,
        cursor: { page: 1 },
        done: true,
      });
      return { outcome: 'ok', items_emitted: result.accepted };
    },
    {
      ...descriptor,
      // Amendment 21: even a fixture request needs a declared origin.
      http: { signed: [origin] },
    },
  ),
  tombstoneScript: { httpHandler: () => ({ ...httpHandler(), bodyText: 'deleted' }) },
  script: {
    httpHandler,
  },
  limitsScript: {
    limitName: 'CONNECTOR_OVERLAP_STOP_ITEMS',
    overrideValue: 1,
    makeScript: () => ({ httpHandler }),
  },
});

runConnectorConformance(() => harness('https://fixture.invalid'), 'L11 scripted connector');

test('frozen happy path and changed-limit cases exercise the production context on real accounts', async () => {
  await withStore(async (store) => {
    await withHttp(
      (_request, response) => response.writeHead(200).end('fixture-record'),
      async (origin) => {
        const fixture = harness(origin);
        const accounts: Account[] = [];
        for (const id of ['baseline', 'limit-change', 'limit-control']) {
          accounts.push(
            await store.upsertAccount({
              source,
              part,
              external_account_id: id,
              display_name: id,
            }),
          );
        }
        const build: ScriptedConnectorContextBuilder = (sourceId, options) => {
          expect(sourceId).toBe(fixture.connector.descriptor.sourceId);
          const account = accounts.shift()!;
          const real = createConnectorContext({
            store,
            account,
            descriptor: fixture.connector.descriptor,
            credentialStore: makeCredentials(),
            limits: options?.limits ?? limits,
            signal: new AbortController().signal,
          });
          expect(Object.isFrozen(real)).toBe(true);
          for (const field of [
            'getCredential',
            'saveCredential',
            'saveCursor',
            'local',
            'sessionStore',
          ]) {
            expect(field in real).toBe(false);
          }
          const emittedBatches: NormalizedBatch[] = [];
          const committedCursors: Readonly<Record<string, unknown>>[] = [];
          const httpCalls: ConnectorHttpRequest[] = [];
          return {
            ctx: {
              ...real,
              http(request) {
                httpCalls.push(request);
                return real.http(request);
              },
              async emit(batch) {
                const result = await real.emit(batch);
                emittedBatches.push(batch);
                if (batch.cursor) committedCursors.push(batch.cursor);
                return result;
              },
            },
            emittedBatches,
            committedCursors,
            httpCalls,
            spendRecords: [],
            localCalls: [],
          };
        };
        await verifyConnectorSync(fixture, build);
        await verifyConnectorFollowsChangedLimit(fixture, build);
        const rows = await storedItems(store);
        expect(rows).toHaveLength(5);
        expect(
          rows.every((row) => row.is_from_me === false && row.sender_identity_id !== null),
        ).toBe(true);
      },
    );
  });
});

for (const [status, response, outcome] of [
  [401, '', 'auth_expired'],
  [429, '', 'rate_limited'],
  [200, 'deleted', 'ok'],
] as const) {
  test(`frozen sync outcome for HTTP ${status} through the production context`, async () => {
    await withStore(async (store) => {
      const account = await addAccount(store, { page: 0 });
      await withHttp(
        (_req, res) => res.writeHead(status).end(response),
        async (origin) => {
          const { connector } = harness(origin);
          const ctx = createConnectorContext({
            store,
            account,
            descriptor: connector.descriptor,
            credentialStore: makeCredentials(),
            limits: { ...limits, CONNECTOR_HTTP_MAX_RETRIES: 0 },
            signal: new AbortController().signal,
          });
          if (outcome === 'ok') {
            for (const suffix of ['first', 'second']) {
              await store.upsertItem({
                ...item(`deleted-${suffix}`),
                source,
                account_id: account.id,
                extract_status: 'ready',
              });
            }
            expect(await ctx.isKnownExternalId('deleted-first')).toBe(true);
          }
          const result = await connector.sync(ctx);
          expect(result.outcome).toBe(outcome);
          const rows = await storedItems(store);
          if (outcome === 'ok') {
            // The rows were live before the two tombstones arrived.
            expect(rows).toEqual([]);
            expect(await ctx.getCursor()).toEqual({ page: 1 });
          } else {
            expect(result.items_emitted).toBe(0);
            expect(rows).toEqual([]);
            expect(await ctx.getCursor()).toEqual({ page: 0 });
          }
        },
      );
    });
  });
}

test('A17 and A18 through the production context guard local paths and commit only valid aliases', async () => {
  await withStore(async (store, dataDir) => {
    const account = await addAccount(store);
    const local = { helper: 'fixture-helper', handover: 'spool' };
    const options = {
      store,
      account,
      descriptor: { ...descriptor, local },
      credentialStore: makeCredentials(),
      limits,
      signal: new AbortController().signal,
    };
    const bare = createConnectorContext(options).local!;
    const record = 'spool/batch.jsonl';
    expect(
      await Promise.all([
        bare.list('spool'),
        bare.read(record),
        bare.remove(record),
        bare.run('probe'),
      ]).then((answers) => answers.map(({ outcome }) => outcome)),
    ).toEqual(Array(4).fill('item_bad'));
    const root = accountHelperFolder(dataDir, account.id);
    await mkdir(join(root, 'spool'), { recursive: true });
    const path = join(root, record);
    await writeFile(path, 'fixture');
    const ctx = createConnectorContext({ ...options, dataDir });
    for (const bad of [
      '',
      '/abs',
      '/',
      'a/',
      'a//b',
      '.',
      './a',
      'a/.',
      'a/./b',
      '..',
      '../a',
      'a/..',
      'a/../b',
      'a\\b',
      '\\a',
      'a\0b',
      '\0',
    ]) {
      const outcomes = await Promise.all(
        ['list', 'read', 'remove'].map(
          async (operation) =>
            (await ctx.local![operation as 'list' | 'read' | 'remove'](bad)).outcome,
        ),
      );
      expect(outcomes).toEqual(['item_bad', 'item_bad', 'item_bad']);
    }
    for (const bad of ['spool', 'beside.txt', 'spoolx/batch.jsonl']) {
      expect((await ctx.local!.remove(bad)).outcome).toBe('item_bad');
    }
    expect((await ctx.http({ method: 'GET', url: new URL(`file://${path}`).href })).outcome).toBe(
      'item_bad',
    );
    expect((await ctx.local!.list('spool')).outcome).toBe('ok');
    expect((await ctx.local!.read(record)).outcome).toBe('ok');

    const conversation = { external_id: 'trail', kind: 'dm', title: 'Trail Chat' } as const;
    expect(
      await ctx.emit({
        conversations: [{ ...conversation, alias_external_ids: ['old-trail', 'older-trail'] }],
        items: [],
        cursor: { step: 1 },
      }),
    ).toEqual({ accepted: 0 });
    const primary = await store.findConversation(account.id, 'trail');
    expect(primary?.id).toBeDefined();
    for (const alias of ['old-trail', 'older-trail']) {
      expect((await store.findConversation(account.id, alias))?.id).toBe(primary?.id);
    }
    for (const bad of [[''], ['duplicate', 'duplicate'], ['trail'], [123], 'not-a-list']) {
      await expect(
        ctx.emit({
          conversations: [{ ...conversation, alias_external_ids: bad as readonly string[] }],
          items: [],
          cursor: { step: 2 },
        }),
      ).rejects.toThrow();
      expect(await ctx.getCursor()).toEqual({ step: 1 });
    }
    expect(await readFile(path, 'utf8')).toBe('fixture');
    expect((await ctx.local!.remove(record)).outcome).toBe('ok');
    await expect(readFile(path, 'utf8')).rejects.toThrow('ENOENT');
  });
});

test('A21 through the production context signs only its signed origin and returns redirects', async () => {
  await withStore(async (store) => {
    const account = await addAccount(store);
    const calls: [string | undefined, string | undefined][] = [];
    let diverted = 0;
    await withHttp(
      (_req, res) => {
        diverted += 1;
        res.end('unexpected request');
      },
      async (undeclared) => {
        await withHttp(
          (req, res) => {
            calls.push([req.url, req.headers.authorization]);
            res.end('open');
          },
          async (open) => {
            await withHttp(
              (req, res) => {
                calls.push([req.url, req.headers.authorization]);
                if (req.url === '/redirect')
                  res.writeHead(302, { Location: `${undeclared}/bounce` });
                res.end('signed');
              },
              async (signed) => {
                const credentialStore = makeCredentials();
                await credentialStore.set(`${account.id}.oauth.access_token`, 'fixture-token', {
                  expires_at: epoch + 10_000,
                });
                const options = {
                  store,
                  account,
                  credentialStore,
                  limits,
                  nowMs: () => epoch,
                  signal: new AbortController().signal,
                };
                const ctx = createConnectorContext({
                  ...options,
                  descriptor: {
                    ...descriptor,
                    http: { signed: [signed], open: [open] },
                    auth: {
                      kind: 'oauth2',
                      authUrl: `${signed}/authorize`,
                      tokenUrl: `${signed}/token`,
                      scopes: ['fixture'],
                      pkce: true,
                      clientAuth: 'none',
                    },
                  },
                });
                const refused = await ctx.http({
                  method: 'GET',
                  url: `${undeclared}/fixture-path?fixture-query`,
                });
                expect(refused.outcome).toBe('item_bad');
                if (refused.outcome === 'item_bad') {
                  expect(refused.message).not.toContain('fixture-path');
                  expect(refused.message).not.toContain('fixture-query');
                }
                expect(
                  (
                    await ctx.http({
                      method: 'GET',
                      url: signed,
                      headers: { authorization: 'caller' },
                    })
                  ).outcome,
                ).toBe('item_bad');
                expect(
                  (await ctx.http({ method: 'GET', url: `${signed}/v1/../v2/items` })).outcome,
                ).toBe('ok');
                expect((await ctx.http({ method: 'GET', url: `${open}/asset` })).outcome).toBe(
                  'ok',
                );
                const redirect = await ctx.http({ method: 'GET', url: `${signed}/redirect` });
                expect(redirect.status).toBe(302);
                if (redirect.outcome === 'ok')
                  expect(redirect.headers.location).toBe(`${undeclared}/bounce`);
                const bare = createConnectorContext({ ...options, descriptor });
                expect((await bare.http({ method: 'GET', url: signed })).outcome).toBe('item_bad');
                expect({ calls, diverted }).toEqual({
                  calls: [
                    ['/v2/items', 'Bearer fixture-token'],
                    ['/asset', undefined],
                    ['/redirect', 'Bearer fixture-token'],
                  ],
                  diverted: 0,
                });
              },
            );
          },
        );
      },
    );
  });
});
