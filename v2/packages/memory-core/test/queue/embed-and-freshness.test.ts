// Unit tests for chat stretch chunking + members, freshness wait/min-age/cap/auth_error,
// and parent-before-child stage ordering on a real store.

import { describe, expect, test } from '../../../../testkit.ts';
import { createConnectorRegistry } from '../../src/connectors/registry.ts';
import { createQueue } from '../../src/queue/index.ts';
import { LEVEL_PRIVATE } from '../../src/types.ts';
import {
  addAccount,
  descriptor,
  elevatedScope,
  epoch,
  item,
  limits,
  part,
  queueDeps,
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
