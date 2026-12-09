import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, test, withTempDir } from '../../../../testkit.ts';
import { accountHelperFolder } from '../../src/account-files.ts';
import { mapChatConversation, mapChatRosterBatches } from '../../src/connectors/chat-kit.ts';
import { createIngestHandler } from '../../src/connectors/ingest.ts';
import type { NormalizedSenderIdentity } from '../../src/contracts/connector.ts';
import type { IngestHandler } from '../../src/contracts/ingest.ts';
import { createQueue } from '../../src/queue/index.ts';
import { openExtractWorkDir } from '../../src/queue/prepare.ts';
import { token } from '../connectors/push-fixture.ts';
import {
  addAccount,
  descriptor,
  epoch,
  limits,
  part,
  queueDeps,
  scriptedConnector,
  source,
  until,
  withStore,
} from './fixture.ts';

describe('L11 round-4 size-review and chat-kit invariants', () => {
  test('4: mapChatRosterBatches splits a long roster across batches within PUSH_BATCH_MAX_ITEMS', async () => {
    await withStore(async (store) => {
      const account = await addAccount(store);
      const smallLimits = Object.freeze({ ...limits, PUSH_BATCH_MAX_ITEMS: 2 });
      const participants: NormalizedSenderIdentity[] = Array.from({ length: 5 }, (_, i) => ({
        kind: 'handle',
        value_norm: `roster-${i}`,
        name_source: 'profile',
      }));
      const conv = mapChatConversation('long-room', 'group', 'Long Room', {
        aliasExternalIds: ['alias-1', 'alias-2', 'alias-3'],
        participants,
      });
      const batches = mapChatRosterBatches(conv, smallLimits.PUSH_BATCH_MAX_ITEMS);
      expect(batches).toHaveLength(3);

      const handler: IngestHandler = createIngestHandler({ store, limits: smallLimits });
      for (const batch of batches) {
        const res = await handler.ingest({ account_id: account.id, source, part }, batch, token);
        expect(res.rejected).toBe(0);
      }

      const found = await store.findConversation(account.id, 'alias-3');
      expect(found?.external_id).toBe('long-room');
      for (const p of participants) {
        expect(
          await store.findIdentity({ source, kind: p.kind, value_norm: p.value_norm }),
        ).not.toBeNull();
      }
    });
  });

  test('7(a): scheduled account blocked by daily spend cap is not stuck in flight once budget opens', async () => {
    await withStore(async (store) => {
      const bucket = 'fixture-scheduled-cap';
      const triggerSource = 'fixture-trigger';
      let now = epoch;
      const day = new Date(now).toISOString().slice(0, 10);
      const acct = await store.upsertAccount({
        source,
        part,
        external_account_id: 'sched-acct',
        display_name: 'Scheduled Account',
      });
      await store.updateAccountHealth(acct.id, { last_success_at: now - 10_000 });
      await store.upsertAccount({
        source: triggerSource,
        part,
        external_account_id: 'trigger-acct',
        display_name: 'Trigger Account',
      });
      await store.recordSpending({
        bucket,
        job: 'sync',
        day_utc: day,
        cost_microusd: 100,
        units: 1,
      });

      let syncRuns = 0;
      const meteredScheduled = {
        ...descriptor,
        parts: [
          {
            ...descriptor.parts[0]!,
            freshness: { mode: 'interval' as const, intervalLimit: 'WORK_RETRY_BASE_MS' as const },
            costModel: {
              kind: 'metered' as const,
              bucket,
              daily_cap_limit_name: 'PROVIDER_DAILY_CAP_MICROUSD' as const,
            },
          },
        ],
      };
      const connector = scriptedConnector(async () => {
        syncRuns += 1;
        return { outcome: 'ok', items_emitted: 0 };
      }, meteredScheduled);
      const triggerConnector = scriptedConnector(
        async () => ({ outcome: 'ok', items_emitted: 0 }),
        {
          ...descriptor,
          sourceId: triggerSource,
        },
      );

      const queue = createQueue({
        ...queueDeps(store, [connector, triggerConnector]),
        limits: Object.freeze({
          ...limits,
          WORK_RETRY_BASE_MS: 20,
          PROVIDER_DAILY_CAP_MICROUSD: 100,
        }),
        nowMs: () => now,
      });
      try {
        await queue.start();
        const capReport = await queue.requestFreshness({ source }, { force: true });
        expect(capReport.sources[0]?.outcome).toBe('cap_reached');
        expect((await queue.status()).active_syncs).toBe(0);
        expect(syncRuns).toBe(0);

        // Advance to next UTC day so spend cap clears, then trigger a wake via another source's sync.
        now += 86_400_000;
        await queue.requestFreshness({ source: triggerSource }, { force: true });
        await until(() => syncRuns === 1, 'scheduled metered account to sync once cap cleared');
        expect(syncRuns).toBe(1);
      } finally {
        await queue.stop();
      }
    });
  });

  test('7(b): helper reconciliation failure on one source fails only that source row', async () => {
    await withTempDir('olympus-7b-outside-', async (outside) => {
      await withStore(async (store, rawDataDir) => {
        const dataDir = await realpath(rawDataDir);
        const badSource = 'broken-local-source';
        const goodSource = 'healthy-source';
        const badAcct = await store.upsertAccount({
          source: badSource,
          part,
          external_account_id: 'bad-acct',
          display_name: 'Bad Account',
          config_json: JSON.stringify({ capture_scope: 'chat:1' }),
        });
        await store.upsertAccount({
          source: goodSource,
          part,
          external_account_id: 'good-acct',
          display_name: 'Good Account',
        });

        const badHelperDir = accountHelperFolder(dataDir, badAcct.id);
        await mkdir(dirname(badHelperDir), { recursive: true });
        await symlink(outside, badHelperDir, 'dir');

        const badConn = scriptedConnector(async () => ({ outcome: 'ok', items_emitted: 0 }), {
          ...descriptor,
          sourceId: badSource,
          local: { helper: 'fixture-bridge', handover: 'spool' },
        });
        const goodConn = scriptedConnector(async () => ({ outcome: 'ok', items_emitted: 0 }), {
          ...descriptor,
          sourceId: goodSource,
        });

        const queue = createQueue({
          ...queueDeps(store, [badConn, goodConn]),
          dataDir,
          helpers: {
            'fixture-bridge': {
              program: process.execPath,
              actions: {
                capture: {
                  args: ['-e', 'setInterval(() => {}, 1000)'],
                  wait: false,
                  envFromConfig: { capture_scope: 'FIXTURE_SCOPE' },
                },
              },
            },
          },
        });
        try {
          const report = await queue.requestFreshness(undefined, { force: true });
          const bySource = new Map(report.sources.map((s) => [s.source, s]));
          expect(bySource.get(goodSource)?.outcome).toBe('synced');
          expect(bySource.get(badSource)?.outcome).toBe('failed');
          expect(bySource.get(badSource)?.error).toBe('transient');
          expect(report.all_fresh).toBe(false);
        } finally {
          await queue.stop();
        }
      });
    });
  });

  test('7(d): helper stdout above EXTRACT_MAX_FILE_BYTES stops the helper and returns item_bad', async () => {
    await withStore(async (store, rawDataDir) => {
      const dataDir = await realpath(rawDataDir);
      await addAccount(store);
      const noisyScript = join(dataDir, 'noisy.ts');
      await writeFile(noisyScript, 'process.stdout.write("x".repeat(64));\n');

      let runOutcome = '';
      const connector = scriptedConnector(
        async (ctx) => {
          const res = await ctx.local!.run('noisy');
          runOutcome = res.outcome;
          return { outcome: 'ok', items_emitted: 0 };
        },
        { ...descriptor, local: { helper: 'fixture-bridge', handover: 'spool' } },
      );

      const queue = createQueue({
        ...queueDeps(store, [connector]),
        dataDir,
        limits: Object.freeze({ ...limits, EXTRACT_MAX_FILE_BYTES: 16 }),
        helpers: {
          'fixture-bridge': {
            program: process.execPath,
            actions: {
              noisy: { args: [noisyScript], wait: true },
            },
          },
        },
      });
      try {
        await queue.requestFreshness({ source }, { force: true });
        await until(() => runOutcome.length > 0, 'helper run result');
        expect(runOutcome).toBe('item_bad');
      } finally {
        await queue.stop();
      }
    });
  });

  test('7(e): openExtractWorkDir and queue.start refuse a relative dataDir', async () => {
    expect(() => openExtractWorkDir('relative/data-dir')).toThrow(/owned_dir_not_absolute/);
    await withStore(async (store) => {
      const queue = createQueue({ ...queueDeps(store), dataDir: 'relative/data-dir' });
      await expect(queue.start()).rejects.toThrow(/owned_dir_not_absolute/);
      await queue.stop();
    });
  });
});
