// Unit tests for chat stretch chunking + members, freshness wait/min-age/cap/auth_error,
// and parent-before-child stage ordering on a real store.

import { describe, expect, test } from '../../../../testkit.ts';
import { createConnectorRegistry } from '../../src/connectors/registry.ts';
import type { ReplaceChunksInput } from '../../src/contracts/store.ts';
import { makeIndexVersion } from '../../src/index-version.ts';
import { createQueue } from '../../src/queue/index.ts';
import { LEVEL_PRIVATE } from '../../src/types.ts';
import { observeStore } from './class-store.ts';
import {
  addAccount,
  descriptor,
  elevatedScope,
  epoch,
  item,
  limits,
  part,
  queueDeps,
  queueRoots,
  scriptedConnector,
  signal,
  source,
  storedItems,
  until,
  withStore,
} from './fixture.ts';

describe('L11 queue embed stretches and freshness', () => {
  test('embed groups chat messages by CHAT_STRETCH_* with explicit members and respects stale refusal', async () => {
    await withStore(async (store) => {
      const acct = await addAccount(store);
      const conv = await store.upsertConversation({
        account_id: acct.id,
        external_id: 'chat-1',
        kind: 'group',
        title: 'Field Chat',
      });
      const first = await store.upsertItem({
        account_id: acct.id,
        source,
        part,
        external_id: 'm1',
        conversation_id: conv.id,
        media_kind: 'text',
        body_text: 'Morning check-in',
        authored_at: epoch,
        saved_at: epoch,
        extract_status: 'ready',
      });
      const second = await store.upsertItem({
        account_id: acct.id,
        source,
        part,
        external_id: 'm2',
        conversation_id: conv.id,
        media_kind: 'text',
        body_text: 'All sensors green',
        authored_at: epoch + 60_000,
        saved_at: epoch + 60_000,
        extract_status: 'ready',
      });
      // Settle judge so only embed work remains.
      for (const seeded of [first, second]) {
        await store.recordJudgeVerdict({
          item_id: seeded.item_id,
          judged_hash: seeded.body_hash!,
          level: LEVEL_PRIVATE,
          judge_version: 'v1',
          model: 'fixture-model',
        });
      }

      const queue = createQueue({
        ...queueDeps(store),
        activeIndexVersion: 'idx-v1',
        limits: Object.freeze({
          ...limits,
          CHAT_STRETCH_MAX_MESSAGES: 4,
          CHAT_STRETCH_MAX_GAP_MS: 300_000,
        }),
      });
      await queue.start();
      try {
        await until(async () => {
          const chunks = await store.getChunksForItem(elevatedScope, first.item_id, {
            limit: limits.LIST_MAX_LIMIT,
          });
          return chunks.length === 1 && chunks[0]?.index_version === 'idx-v1';
        }, 'chat stretch chunk to be embedded');
      } finally {
        await queue.stop();
      }

      const chunks = await store.getChunksForItem(elevatedScope, first.item_id, {
        limit: limits.LIST_MAX_LIMIT,
      });
      expect(chunks).toHaveLength(1);
      expect(chunks[0]?.last_item_id).toBe(second.item_id);
      expect(chunks[0]?.text).toContain('Morning check-in');
      expect(chunks[0]?.text).toContain('All sensors green');
      expect(chunks[0]?.index_version).toBe('idx-v1');
    });
  });

  test('requestFreshness enforces min-age, wait timeout with background finish, spend cap, and auth_error', async () => {
    await withStore(async (store) => {
      const acct = await addAccount(store);
      const releaseSlow = signal();
      let now = epoch;
      const meteredDesc = {
        ...descriptor,
        parts: [
          {
            ...descriptor.parts[0]!,
            costModel: {
              kind: 'metered' as const,
              bucket: 'fixture.metered',
              daily_cap_limit_name: 'X_BOOKMARKS_DAILY_CAP_MICROUSD' as const,
            },
          },
        ],
      };

      const slowConn = scriptedConnector(async (ctx) => {
        await releaseSlow.promise;
        const { accepted } = await ctx.emit({
          items: [item('late-record')],
          cursor: { done: true },
        });
        return { outcome: 'ok', items_emitted: accepted };
      }, meteredDesc);

      const fastLimits = Object.freeze({
        ...limits,
        ON_ASK_FRESHNESS_WAIT_MS: 25,
        ON_ASK_FRESHNESS_MIN_AGE_MS: 60_000,
        X_BOOKMARKS_DAILY_CAP_MICROUSD: 500,
      });
      const queue = createQueue({
        ...queueDeps(store, [slowConn]),
        connectorRegistry: createConnectorRegistry([meteredDesc]),
        limits: fastLimits,
        nowMs: () => now,
      });
      try {
        // 1. Slow sync times out wait budget while finishing in background.
        const timed = await queue.requestFreshness({ source }, { force: true });
        expect(timed.all_fresh).toBe(false);
        expect(timed.sources[0]?.outcome).toBe('timed_out');

        releaseSlow.resolve();
        await until(async () => (await storedItems(store)).length === 1, 'background sync commit');

        // 2. Within ON_ASK_FRESHNESS_MIN_AGE_MS, non-forced call reports fresh without syncing.
        const fresh = await queue.requestFreshness({ source });
        expect(fresh.all_fresh).toBe(true);
        expect(fresh.sources[0]?.outcome).toBe('fresh');

        // 3. After daily spend cap is hit, reports cap_reached.
        now += 120_000;
        await store.recordSpending({
          bucket: 'fixture.metered',
          job: 'sync',
          day_utc: new Date(now).toISOString().slice(0, 10),
          cost_microusd: 500,
          units: 1,
        });
        const capped = await queue.requestFreshness({ source });
        expect(capped.all_fresh).toBe(false);
        expect(capped.sources[0]?.outcome).toBe('cap_reached');
      } finally {
        releaseSlow.resolve();
        await queue.stop();
      }

      // 4. auth_expired updates account status to auth_error for reconnect.
      const expiredConn = scriptedConnector(async () => ({
        outcome: 'auth_expired',
        items_emitted: 0,
        message: 'RAW_SECRET_PROVIDER_TEXT',
      }));
      const q2 = createQueue(queueDeps(store, [expiredConn]));
      try {
        const rep = await q2.requestFreshness({ source }, { force: true });
        expect(rep.sources[0]?.error).toBe('auth_expired');
        expect(JSON.stringify(rep)).not.toContain('RAW_SECRET_PROVIDER_TEXT');
        expect((await store.getAccount(acct.id))?.status).toBe('auth_error');
      } finally {
        await q2.stop();
      }
    });
  });
});

test('embed stamps pieces and vectors with the active version already in the store', async () => {
  await withStore(async (store, dir) => {
    const account = await addAccount(store);
    const version = makeIndexVersion('fixture-space');
    await store.setActiveIndexVersion(version);
    const ids: string[] = [];
    for (const name of ['north', 'south']) {
      const saved = await store.upsertItem({
        ...item(name),
        body_text: `A fixture observation from the ${name} trail.`,
        source,
        account_id: account.id,
        extract_status: 'ready',
      });
      await store.recordJudgeVerdict({
        item_id: saved.item_id,
        judged_hash: saved.body_hash!,
        level: LEVEL_PRIVATE,
        judge_version: 'fixture',
        model: 'fixture-model',
      });
      ids.push(saved.item_id);
    }

    const writes: ReplaceChunksInput[] = [];
    let settled = false;
    const recorded = observeStore(store, async (method, args, run) => {
      if (method === 'replaceChunks') writes.push(args[0] as ReplaceChunksInput);
      const result = await run();
      if (method === 'settleJournal') settled = true;
      return result;
    });
    const queue = createQueue({ ...queueDeps(recorded), ...queueRoots(dir) });
    try {
      await queue.start();
      await until(() => settled, 'embed cycle to drain');
    } finally {
      await queue.stop();
    }

    const chunks = writes.flatMap((write) => write.chunks);
    expect([...new Set(writes.map(({ item_id }) => item_id))].sort()).toEqual([...ids].sort());
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.map(({ index_version }) => index_version)).toEqual(chunks.map(() => version));
    expect(chunks.every(({ embedding }) => embedding != null && embedding.byteLength > 0)).toBe(
      true,
    );
    for (const id of ids) {
      const pieces = await store.getChunksForItem(elevatedScope, id, {
        limit: limits.LIST_MAX_LIMIT,
      });
      expect(pieces.length).toBeGreaterThan(0);
      expect(pieces.every(({ index_version }) => index_version === version)).toBe(true);
    }
    const vectors = await store.searchVectors(elevatedScope, {
      vector: new Float32Array([1, 0]),
      limit: limits.LIST_MAX_LIMIT,
    });
    expect([...new Set(vectors.hits.map(({ item_id }) => item_id))].sort()).toEqual(
      [...ids].sort(),
    );
    expect(await store.getActiveIndexVersion()).toBe(version);
  });
});

test('queue owes no embed work and stamps no index version when the engine supplies none', async () => {
  await withStore(async (store) => {
    const acct = await addAccount(store);
    const row = await store.upsertItem({
      ...item('unversioned'),
      source,
      account_id: acct.id,
      extract_status: 'ready',
    });
    await store.recordJudgeVerdict({
      item_id: row.item_id,
      judged_hash: row.body_hash!,
      level: LEVEL_PRIVATE,
      judge_version: 'fixture',
      model: 'fixture-model',
    });
    let settled = false;
    let embedCalls = 0;
    const writes: unknown[] = [];
    const observed = observeStore(store, async (method, args, run) => {
      if (method === 'replaceChunks') writes.push(args[0]);
      const result = await run();
      if (method === 'settleJournal') settled = true;
      return result;
    });
    const deps = queueDeps(observed);
    const queue = createQueue({
      ...deps,
      models: {
        ...deps.models,
        run(job, input, options) {
          if (job === 'embed') embedCalls += 1;
          return deps.models.run(job, input, options);
        },
      },
    });
    try {
      await queue.start();
      await until(() => settled || writes.length > 0, 'the first work cycle');
      const status = await queue.status();
      await queue.stop();
      expect({
        embedCalls,
        writes,
        pending: status.stages.embed.pending,
        chunks: await store.getChunksForItem(elevatedScope, row.item_id, { limit: 10 }),
        activeVersion: await store.getActiveIndexVersion(),
      }).toEqual({ embedCalls: 0, writes: [], pending: 0, chunks: [], activeVersion: null });
    } finally {
      await queue.stop();
    }
  });
});
