// Queue conformance case for Queue.withConnector (L0 Amendments 46 and 53).
// Split from conformance/queue.ts so each conformance file stays well under the 800-line ceiling.

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { accountHelperFolder } from '../src/account-files.ts';
import { createConnectorRegistry } from '../src/connectors/registry.ts';
import { isCustomSessionContext } from '../src/connectors/session-context.ts';
import type {
  Connector,
  ConnectorContext,
  ConnectorLocalEntry,
  SourceDescriptor,
} from '../src/contracts/connector.ts';
import type { SortStage } from '../src/contracts/sort-stage.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import type { QueueStageHelpers } from './queue-stages.ts';

type WithConnectorHelpers = Pick<
  QueueStageHelpers,
  'makeQueue' | 'buildDeps' | 'makeElevatedScope' | 'sleepMs'
>;

const DEFAULT_LOCAL_HELPER = 'whatsapp-bridge';
const SYNC_ENTER_TIMEOUT_MS = 5_000;

export function registerQueueWithConnectorConformance(helpers: WithConnectorHelpers): void {
  const { makeQueue, buildDeps, makeElevatedScope, sleepMs } = helpers;

  test(
    'A53: withConnector serialises with account syncs, sees the same account state,' +
      ' and refuses handles from the settled sync',
    async () => {
      await withTempDir('olympus-queue-with-connector-', async (dir) => {
        const harness = await makeQueue(dir);
        try {
          const sourceId = 'synthetic-with-connector';
          const handover = 'spool';
          const fixtureFile = 'fixture.txt';
          const sessionKey = 'fixture-key';
          const sessionValue = 'fixture-value';
          const descriptor: SourceDescriptor = {
            sourceId,
            displayName: 'Synthetic WithConnector',
            logoSvg: '<svg/>',
            auth: { kind: 'custom_session', label: 'Synthetic session' },
            capabilities: {
              folders: false,
              conversations: false,
              labels: false,
              senders: false,
              media: false,
              children: false,
            },
            ruleGroupings: ['source'],
            parts: [
              {
                partId: 'default',
                displayName: 'Default',
                recordKind: 'text',
                freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
                costModel: { kind: 'free' },
              },
            ],
            local: {
              helper: harness.localHelper ?? DEFAULT_LOCAL_HELPER,
              handover,
            },
          };

          const events: string[] = [];
          const syncEntered = Promise.withResolvers<void>();
          const releaseSync = Promise.withResolvers<void>();
          let syncCtx: ConnectorContext | undefined;
          let syncEntries: readonly ConnectorLocalEntry[] | undefined;

          const testConnector: Connector = {
            descriptor,
            async sync(ctx) {
              syncCtx = ctx;
              events.push('sync-start');
              syncEntered.resolve();
              if (!isCustomSessionContext(ctx) || !ctx.local) {
                throw new Error('Sync is missing its session store or local handle');
              }
              await ctx.sessionStore.set(sessionKey, sessionValue);
              const listing = await ctx.local.list(handover);
              if (listing.outcome !== 'ok') {
                throw new Error(`Sync could not list the hand-over: ${listing.outcome}`);
              }
              expect(listing.entries.map((entry) => entry.name)).toEqual([fixtureFile]);
              syncEntries = listing.entries;
              await releaseSync.promise;
              events.push('sync-end');
              return { outcome: 'ok', items_emitted: 0 };
            },
            session: {
              async begin() {
                return { kind: 'code', prompt: 'Enter code', sessionId: 'sess-1' };
              },
              async complete() {
                return { status: 'ok', external_account_id: 'acct-ext', display_name: 'Account' };
              },
              async validate() {
                return { status: 'ok', external_account_id: 'acct-ext', display_name: 'Account' };
              },
              async revoke() {},
            },
          };

          const account = await harness.store.upsertAccount({
            source: sourceId,
            part: 'default',
            external_account_id: 'acct-with-connector',
            display_name: 'WithConnector Account',
          });
          const handoverDir = join(accountHelperFolder(dir, account.id), handover);
          await mkdir(handoverDir, { recursive: true, mode: 0o700 });
          await writeFile(join(handoverDir, fixtureFile), 'fixture contents');

          const noopSort: SortStage = {
            async sort() {
              return { verdicts: [], undecided: [] };
            },
          };

          const queue = harness.createQueue(
            buildDeps(harness, dir, {
              sortStage: noopSort,
              elevatedScope: makeElevatedScope('conformance-queue-with-connector'),
              connectors: [testConnector],
              connectorRegistry: createConnectorRegistry([descriptor]),
              limits: Object.freeze({
                ...DEFAULT_LIMITS,
                WORK_RETRY_BASE_MS: 5,
                WORK_RETRY_MAX_MS: 20,
                ON_ASK_FRESHNESS_WAIT_MS: SYNC_ENTER_TIMEOUT_MS,
              }),
            }),
          );

          let fnStarted = false;
          let withConnConnector: Connector | undefined;
          let withConnCtx: ConnectorContext | undefined;
          let returnedValue: string | undefined;

          try {
            const syncPromise = queue.requestFreshness({ account_id: account.id }, { force: true });
            await Promise.race([
              syncEntered.promise,
              sleepMs(SYNC_ENTER_TIMEOUT_MS).then(() => {
                throw new Error('Timed out waiting for held account sync to start');
              }),
            ]);

            const withConnPromise = queue.withConnector(account.id, async (connector, ctx) => {
              fnStarted = true;
              events.push('fn-start');
              withConnConnector = connector;
              withConnCtx = ctx;
              if (!isCustomSessionContext(ctx) || !ctx.local) {
                throw new Error('withConnector is missing its session store or local handle');
              }
              expect(await ctx.sessionStore.get(sessionKey)).toBe(sessionValue);
              const listing = await ctx.local.list(handover);
              if (listing.outcome !== 'ok') {
                throw new Error(`withConnector could not list the hand-over: ${listing.outcome}`);
              }
              expect(listing.entries).toEqual(syncEntries);

              if (!syncCtx || !isCustomSessionContext(syncCtx) || !syncCtx.local) {
                throw new Error(
                  'Sync context was not captured with its session store and local handle',
                );
              }
              await expect(syncCtx.sessionStore.get(sessionKey)).rejects.toThrow();
              await expect(syncCtx.local.list(handover)).rejects.toThrow();
              // An undeclared origin keeps this call offline even if the stale guard is missing.
              await expect(
                syncCtx.http({ url: 'https://fixture.invalid/', method: 'GET' }),
              ).rejects.toThrow();
              return 'with-connector-ok';
            });
            void withConnPromise.catch(() => undefined);

            await setImmediate();
            expect(fnStarted).toBe(false);

            releaseSync.resolve();
            const [report, value] = await Promise.all([syncPromise, withConnPromise]);
            returnedValue = value;
            expect(report.sources.find((s) => s.account_id === account.id)?.outcome).toBe('synced');
          } finally {
            releaseSync.resolve();
            await queue.stop();
          }

          expect(returnedValue).toBe('with-connector-ok');
          expect(events).toEqual(['sync-start', 'sync-end', 'fn-start']);
          expect(withConnConnector).toBe(testConnector);
          expect(syncCtx).toBeDefined();
          expect(withConnCtx).toBeDefined();
          expect(withConnCtx?.accountId).toBe(account.id);
          expect(withConnCtx?.sourceId).toBe(sourceId);
          expect(withConnCtx?.limits).toBe(syncCtx?.limits);
        } finally {
          await harness.cleanup?.();
        }
      });
    },
  );
}
