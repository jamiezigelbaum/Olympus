// Wave 4 release-hardening tests: scheduler account discovery, freshness paused/auth_error guards,
// local scheduled push connectors, skip->full auto-recrawl cursor reset, and reconciler v5 embed cleanup.

import { join } from 'node:path';
import { createConnectorRegistry } from '../src/connectors/registry.ts';
import type { Connector, SourceDescriptor } from '../src/contracts/connector.ts';
import type { CredentialStore } from '../src/contracts/credential-store.ts';
import type { ModelRouter } from '../src/contracts/model-provider.ts';
import type { SortStage } from '../src/contracts/sort-stage.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { accountNextScheduledMs } from '../src/queue/freshness.ts';
import { createQueue } from '../src/queue/index.ts';
import { createSecretScreen } from '../src/secrets/index.ts';
import { openStore } from '../src/store/index.ts';
import { createElevatedReadScope, LEVEL_SECURE } from '../src/types.ts';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';

const EMPTY_CREDS: CredentialStore = {
  get: async () => null,
  set: async () => undefined,
  delete: async () => false,
  listKeys: async () => [],
  withRefreshLock: async (_accountId, fn) => fn(),
};

const NOOP_SORT: SortStage = {
  judgeBatch: async () => [],
} as unknown as SortStage;

const STUB_MODELS: ModelRouter = {
  run: async () => {
    throw new Error('unused');
  },
  getActiveModel: () => null,
  isAvailable: () => false,
  getRegistry: () => ({ models: [], routing: {} }),
} as unknown as ModelRouter;

describe('Wave 4 release hardening', () => {
  test('runFreshnessRequest skips paused/auth_error accounts unless forced, and refreshSchedule discovers newly added accounts', async () => {
    await withTempDir('olympus-w4-sched-', async (dir) => {
      const store = await openStore(dir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      const scope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'wave4-test-1',
        reason: 'wave4-test',
      });
      const syncedIds: string[] = [];

      const descriptor: SourceDescriptor = {
        sourceId: 'demo-sched',
        displayName: 'Demo Sched',
        logoSvg: '<svg/>',
        auth: { kind: 'none' },
        capabilities: {
          folders: false,
          conversations: false,
          labels: false,
          senders: false,
          media: false,
          children: false,
        },
        ruleGroupings: ['source', 'account', 'item'],
        parts: [
          {
            partId: 'items',
            displayName: 'Items',
            recordKind: 'text',
            freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
            costModel: { kind: 'free' },
          },
        ],
      };
      const connector: Connector = {
        descriptor,
        async sync(ctx) {
          syncedIds.push(ctx.accountId);
          return { outcome: 'ok', items_emitted: 0 };
        },
      };

      const pausedAcct = await store.upsertAccount({
        source: 'demo-sched',
        part: 'items',
        display_name: 'Paused',
        external_account_id: 'p1',
      });
      await store.updateAccountHealth(pausedAcct.id, { status: 'paused' });

      const authErrAcct = await store.upsertAccount({
        source: 'demo-sched',
        part: 'items',
        display_name: 'AuthErr',
        external_account_id: 'a1',
      });
      await store.updateAccountHealth(authErrAcct.id, { status: 'auth_error' });

      const queue = createQueue({
        store,
        models: STUB_MODELS,
        extractors: [],
        sortStage: NOOP_SORT,
        connectorRegistry: createConnectorRegistry([descriptor]),
        connectors: [connector],
        credentialStore: EMPTY_CREDS,
        limits: DEFAULT_LIMITS,
        elevatedScope: scope,
        dataDir: dir,
        installBinDir: join(dir, 'bin'),
        probeHostPacing: async () => ({ is_laptop: false, on_power: true, idle_ms: 0 }),
      });

      await queue.start();
      try {
        // Non-forced freshness skips paused and auth_error accounts.
        const report = await queue.requestFreshness({ source: 'demo-sched' });
        expect(report.sources.every((s) => s.outcome === 'skipped')).toBe(true);
        expect(syncedIds).toEqual([]);

        // Dynamically add a brand-new active account AFTER start() and call refreshSchedule().
        const freshAcct = await store.upsertAccount({
          source: 'demo-sched',
          part: 'items',
          display_name: 'Fresh',
          external_account_id: 'f1',
        });
        await queue.refreshSchedule!();
        // Wait briefly for scheduled due sync to fire.
        for (let i = 0; i < 40 && !syncedIds.includes(freshAcct.id); i += 1) {
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(syncedIds).toContain(freshAcct.id);
      } finally {
        await queue.stop();
        await store.close();
      }
    });
  });

  test('accountNextScheduledMs schedules push+local only when helper is present, and setFolderSyncMode skip->full resets cursor to force_full_crawl', async () => {
    await withTempDir('olympus-w4-skip-', async (dir) => {
      const store = await openStore(dir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      const scope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'wave4-test-2',
        reason: 'wave4-test',
      });

      const pushLocalDesc: SourceDescriptor = {
        sourceId: 'demo-push-local',
        displayName: 'Demo Push Local',
        logoSvg: '<svg/>',
        auth: { kind: 'none' },
        capabilities: {
          folders: false,
          conversations: true,
          labels: false,
          senders: true,
          media: true,
          children: true,
        },
        ruleGroupings: ['source', 'account', 'item'],
        parts: [
          {
            partId: 'messages',
            displayName: 'Messages',
            recordKind: 'text',
            freshness: { mode: 'push', localScheduledIntervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
            costModel: { kind: 'free' },
          },
        ],
        local: { helper: 'demo-local-reader', handover: 'spool' },
      };

      const acct = await store.upsertAccount({
        source: 'demo-push-local',
        part: 'messages',
        display_name: 'Messages',
        external_account_id: 'push-1',
      });
      // Without local helper (Linux server), push connector is NOT scheduled.
      expect(accountNextScheduledMs(acct, pushLocalDesc, DEFAULT_LIMITS, false)).toBeNull();
      // With local helper (macOS), push connector IS scheduled.
      expect(accountNextScheduledMs(acct, pushLocalDesc, DEFAULT_LIMITS, true)).toBe(
        acct.created_at,
      );

      // Test skip -> full promotion resets cursor_json to force_full_crawl.
      const cloudAcct = await store.upsertAccount({
        source: 'demo-cloud',
        part: 'files',
        display_name: 'Demo Cloud',
        external_account_id: 'cloud-1',
      });
      await store.updateAccountHealth(cloudAcct.id, {
        cursor_json: JSON.stringify({ sync_cursor: 'cur-123', bootstrap_done: true }),
      });
      const folder = await store.upsertFolder({
        account_id: cloudAcct.id,
        external_id: 'id:folder-archive',
        grouping_kind: 'folder',
        name: 'Archive',
        path: '/Archive',
        sync_mode: 'skip',
      });
      await store.setFolderSyncMode!(folder.id, 'full');
      const after = await store.getAccount(cloudAcct.id);
      expect(JSON.parse(after!.cursor_json)).toEqual({ force_full_crawl: true });

      // Test reconciler v5 clears legacy parked embed failures for empty-text items.
      const emptyItem = await store.upsertItem({
        account_id: cloudAcct.id,
        source: 'demo-cloud',
        part: 'files',
        external_id: 'empty-img',
        media_kind: 'image',
        title: 'blank.png',
        body_text: '',
        extract_status: 'ready',
      });
      await store.recordWorkFailure({
        item_id: emptyItem.item_id,
        stage: 'embed',
        error: 'internal',
        now_ms: Date.now(),
      });
      await store.reconcileIngestion!({
        extractor_version: 'test:v5',
        now_ms: Date.now(),
        sandbox_available: true,
        transcribe_available: false,
        see_available: false,
      });
      const failures = await store.listWorkFailures({ stage: 'embed' });
      expect(failures.some((f) => f.item_id === emptyItem.item_id)).toBe(false);

      const audit = await store.getIngestionAudit!(scope);
      expect(audit.accounting_balanced).toBe(true);
      await store.close();
    });
  });
});
