// Amendment 8 must-hold test: one merged limits object from limits.yaml reaches
// the store, the queue, the model router, and a connector context.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createPrivateReadScope, type Limits, type Store } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { startEngineDaemon } from '../src/engine/index.ts';
import {
  allocateTestInstall,
  createFakeEngineHarness,
  createMemoryFolderHolder,
} from './engine-test-helpers.ts';

test('must-hold: limits.yaml change reaches store, queue, model router, and connector context', async () => {
  await withTempDir('olympus-l4-limits-a8-', async (dir) => {
    const customCap = 4;
    const customOverlap = 9;
    await writeFile(
      join(dir, 'limits.yaml'),
      `TOTAL_MATCHING_CAP: ${customCap}\nCONNECTOR_OVERLAP_STOP_ITEMS: ${customOverlap}\n`,
      'utf8',
    );

    const harness = createFakeEngineHarness({ dataDir: dir });
    const captured: {
      storeLimits: Limits | null;
      modelLimits: Limits | null;
      store: Store | null;
    } = {
      storeLimits: null,
      modelLimits: null,
      store: null,
    };

    const install = await allocateTestInstall(dir);
    const daemon = await startEngineDaemon({
      ...install,
      holdDataFolder: createMemoryFolderHolder(),
      deps: {
        ...harness.deps,
        async openStore(limits) {
          captured.storeLimits = limits;
          captured.store = await harness.deps.openStore(limits);
          return captured.store;
        },
        createModels(limits) {
          captured.modelLimits = limits;
          return harness.deps.models;
        },
      },
    });

    try {
      const merged = daemon.getLimits().values;
      expect(merged.TOTAL_MATCHING_CAP).toBe(customCap);
      expect(merged.CONNECTOR_OVERLAP_STOP_ITEMS).toBe(customOverlap);

      // 1. Store received the merged limits object and obeys TOTAL_MATCHING_CAP in a real SQLite query.
      expect(captured.storeLimits).toBe(merged);
      expect(captured.store).not.toBeNull();
      const account = await captured.store!.upsertAccount({
        source: 'synthetic-source',
        part: 'default',
        external_account_id: 'acct-limits',
        display_name: 'Synthetic Limits Account',
      });
      for (let i = 0; i < customCap + 2; i += 1) {
        await captured.store!.upsertItem({
          account_id: account.id,
          source: 'synthetic-source',
          part: 'default',
          external_id: `item-${i}`,
          media_kind: 'text',
          title: `Note ${i}`,
          body_text: `Synthetic body ${i}`,
          saved_at: 1_000 + i,
        });
      }
      const listed = await captured.store!.listItems(createPrivateReadScope('limits-check'), {
        limit: customCap,
      });
      expect(listed.total_matching).toBe(`${customCap}+`);
      await expect(
        captured.store!.listItems(createPrivateReadScope('limits-check'), {
          limit: customCap + 1,
        }),
      ).rejects.toThrow(/TOTAL_MATCHING_CAP/);

      // 2. Queue received the same merged limits object.
      expect(harness.capturedQueueDeps?.limits).toBe(merged);
      expect(harness.capturedQueueDeps?.limits.TOTAL_MATCHING_CAP).toBe(customCap);
      expect(harness.capturedQueueDeps?.limits.CONNECTOR_OVERLAP_STOP_ITEMS).toBe(customOverlap);

      // 3. Model router factory received the same merged limits object.
      expect(captured.modelLimits).toBe(merged);
      expect(captured.modelLimits?.TOTAL_MATCHING_CAP).toBe(customCap);
      expect(captured.modelLimits?.CONNECTOR_OVERLAP_STOP_ITEMS).toBe(customOverlap);

      // 4. Connector context built by the engine carries the same merged limits object.
      const ctx = daemon.createConnectorContext({
        accountId: account.id,
        sourceId: 'synthetic-source',
        partId: 'default',
        signal: new AbortController().signal,
        nowMs: Date.now,
        async http() {
          return { outcome: 'ok', status: 200, headers: {}, bodyText: '' };
        },
        async getCursor() {
          return {};
        },
        async isKnownExternalId() {
          return false;
        },
        async emit() {
          return { accepted: 0 };
        },
      });
      expect(ctx.limits).toBe(merged);
      expect(ctx.limits.TOTAL_MATCHING_CAP).toBe(customCap);
      expect(ctx.limits.CONNECTOR_OVERLAP_STOP_ITEMS).toBe(customOverlap);
    } finally {
      await daemon.stop();
    }
  });
});
