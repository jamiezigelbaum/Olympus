// Queue conformance case for Queue.withConnector (L0 Amendment 46, part 5).
// Split from conformance/queue.ts so each conformance file stays well under the 800-line ceiling.

import { expect, test, withTempDir } from '../../../testkit.ts';
import { createConnectorRegistry } from '../src/connectors/registry.ts';
import type { Connector, ConnectorContext, SourceDescriptor } from '../src/contracts/connector.ts';
import type { SortStage } from '../src/contracts/sort-stage.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import type { QueueStageHelpers } from './queue-stages.ts';

type WithConnectorHelpers = Pick<
  QueueStageHelpers,
  'makeQueue' | 'buildDeps' | 'makeElevatedScope' | 'sleepMs'
>;

const DEFAULT_LOCAL_HELPER = 'whatsapp-bridge';
const SYNC_ENTER_TIMEOUT_MS = 5_000;
const SERIALISATION_HOLD_MS = 40;

export function registerQueueWithConnectorConformance(helpers: WithConnectorHelpers): void {
  const { makeQueue, buildDeps, makeElevatedScope, sleepMs } = helpers;

  test(
    'A46/5: withConnector serialises with account syncs and hands fn the same local handle' +
      ' and session store as a sync',
    async () => {
      await withTempDir('olympus-queue-with-connector-', async (dir) => {
        const harness = await makeQueue(dir);
        try {
          const sourceId = 'synthetic-with-connector';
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
              handover: 'spool',
            },
          };

          const events: string[] = [];
          const syncEntered = Promise.withResolvers<void>();
          const releaseSync = Promise.withResolvers<void>();
          let syncCtx: ConnectorContext | undefined;

          const testConnector: Connector = {
            descriptor,
            async sync(ctx) {
              syncCtx = ctx;
              events.push('sync-start');
              syncEntered.resolve();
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
              return 'with-connector-ok';
            });

            await sleepMs(SERIALISATION_HOLD_MS);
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
          expect(syncCtx?.local).toBeDefined();
          expect(withConnCtx?.local).toBeDefined();
          expect(withConnCtx?.local).toBe(syncCtx?.local);
          expect(syncCtx?.sessionStore).toBeDefined();
          expect(withConnCtx?.sessionStore).toBeDefined();
          expect(withConnCtx?.sessionStore).toBe(syncCtx?.sessionStore);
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
