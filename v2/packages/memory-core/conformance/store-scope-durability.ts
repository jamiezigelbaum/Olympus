// ReadScope, owner-rule atomicity, durability, and derived-queue conformance cases for Store
// (D/R15, R40, P17/P21, R9). Split from conformance/store.ts so each file stays well under 800 lines.

import { expect, test, withTempDir } from '../../../testkit.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
  type ReadScope,
} from '../src/types.ts';
import type { StoreCoreHelpers } from './store.ts';

export function registerStoreScopeDurabilityConformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions, seedAccount, settlePrivateViaJudge, makeChunk } = helpers;

  test('D/R15: unminted/forged ReadScopes refused; level-0 withholds Secure content while hitting Secure FTS metadata; level-10 reads Secure', async () => {
    await withTempDir('olympus-store-d-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const privateScope = createPrivateReadScope('conformance-r15-priv');
        const elevatedScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'conformance-r15-sec',
          reason: 'conformance level-10 read',
        });

        expect(() =>
          createElevatedReadScope({
            maxLevel: LEVEL_SECRET as never,
            callerId: 'bad',
            reason: 'secret',
          }),
        ).toThrow();

        const secureWrite = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-secure',
          media_kind: 'document',
          title: 'Secure Contract',
          body_text: 'CONFIDENTIAL_CLAUSE_ALPHA',
          body_hash: 'hash-sec',
          saved_at: Date.UTC(2026, 0, 3),
          extract_status: 'ready',
          chunks: [makeChunk('CONFIDENTIAL_CLAUSE_ALPHA', 'ch-sec')],
        });

        const forgedPlain = { maxLevel: LEVEL_SECURE, callerId: 'forger' } as unknown as ReadScope;
        const forgedSpread = { ...privateScope, maxLevel: LEVEL_SECURE } as ReadScope;
        for (const forged of [forgedPlain, forgedSpread]) {
          await expect(store.getItem(forged, secureWrite.item_id)).rejects.toThrow();
          await expect(store.getItems(forged, [secureWrite.item_id])).rejects.toThrow();
          await expect(store.listItems(forged, { limit: 10 })).rejects.toThrow();
          await expect(store.listConversations(forged, { limit: 10 })).rejects.toThrow();
          await expect(store.listFolders(forged, { limit: 10 })).rejects.toThrow();
          await expect(store.countItems(forged, {})).rejects.toThrow();
          await expect(store.getConversationWindow(forged, 'c1', 10)).rejects.toThrow();
          await expect(
            store.getChunksForItem(forged, secureWrite.item_id, {
              limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
            }),
          ).rejects.toThrow();
          await expect(
            store.searchFts(forged, { query: 'CONFIDENTIAL_CLAUSE_ALPHA', limit: 10 }),
          ).rejects.toThrow();
          await expect(
            store.searchVectors(forged, {
              vector: new Float32Array([1, 0, 0, 0]),
              limit: 10,
            }),
          ).rejects.toThrow();
          await expect(
            store.searchTitles(forged, { query: 'Secure', limit: 10 }),
          ).rejects.toThrow();
          await expect(store.countSearchMatches(forged, { query: 'Secure' })).rejects.toThrow();
          await expect(store.searchNames(forged, 'Secure')).rejects.toThrow();
          await expect(
            store.getReplyEdges(forged, [secureWrite.item_id], DEFAULT_LIMITS.READ_MAX_ITEMS),
          ).rejects.toThrow();
          await expect(store.getItemAttachments(forged, [secureWrite.item_id])).rejects.toThrow();
          await expect(store.getCoverageStats(forged)).rejects.toThrow();
        }

        const readPriv = await store.getItem(privateScope, secureWrite.item_id);
        expect(readPriv?.title).toBe('Secure Contract');
        expect(readPriv?.body_text).toBeNull();
        expect(readPriv?.content_withheld).toBe(true);
        expect(
          await store.getChunksForItem(privateScope, secureWrite.item_id, {
            limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
          }),
        ).toHaveLength(0);

        const ftsPriv = await store.searchFts(privateScope, {
          query: 'CONFIDENTIAL_CLAUSE_ALPHA',
          limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
        });
        const privHit = ftsPriv.hits.find((h) => h.item_id === secureWrite.item_id);
        expect(privHit).toBeDefined();
        expect(privHit?.content_withheld).toBe(true);
        expect(privHit?.heading).toBeNull();
        expect(privHit?.snippet).toBeNull();

        const readSec = await store.getItem(elevatedScope, secureWrite.item_id);
        expect(readSec?.body_text).toBe('CONFIDENTIAL_CLAUSE_ALPHA');
        expect(readSec?.content_withheld).toBe(false);
        expect(
          await store.getChunksForItem(elevatedScope, secureWrite.item_id, {
            limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
          }),
        ).toHaveLength(1);
        const ftsSec = await store.searchFts(elevatedScope, {
          query: 'CONFIDENTIAL_CLAUSE_ALPHA',
          limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
        });
        const secHit = ftsSec.hits.find((h) => h.item_id === secureWrite.item_id);
        expect(secHit).toBeDefined();
        expect(secHit?.content_withheld).toBe(false);
        expect(secHit?.snippet).not.toBeNull();
      } finally {
        await store.close();
      }
    });
  });

  test('R40: raising an owner_rule updates stored item levels atomically in the same transaction', async () => {
    await withTempDir('olympus-store-r40-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const folder = await store.upsertFolder({
          account_id: accountId,
          external_id: 'folder-tax',
          grouping_kind: 'folder',
          name: 'Tax',
        });
        const itemRes = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-tax-1',
          media_kind: 'document',
          title: 'Return 2026',
          body_text: 'Private until folder rule raises it',
          body_hash: 'hash-tax',
          saved_at: Date.UTC(2026, 0, 4),
          extract_status: 'ready',
          folder_ids: [folder.id],
        });
        await settlePrivateViaJudge(store, itemRes.item_id, 'hash-tax');

        const privateScope = createPrivateReadScope('conformance-r40');
        expect((await store.getItem(privateScope, itemRes.item_id))?.body_text).toBe(
          'Private until folder rule raises it',
        );

        const ruleRes = await store.upsertOwnerRule({
          target_kind: 'folder',
          target_id: folder.id,
          rule_kind: 'tier',
          tier: LEVEL_SECURE,
          source_origin: 'dashboard',
        });
        expect(ruleRes.affected_item_count).toBeGreaterThanOrEqual(1);

        const reader = await makeStore(dir, makeOptions());
        try {
          const after = await reader.getItem(privateScope, itemRes.item_id);
          expect(after?.tier).toBe(LEVEL_SECURE);
          expect(after?.body_text).toBeNull();
          expect(after?.content_withheld).toBe(true);
        } finally {
          await reader.close();
        }
      } finally {
        await store.close();
      }
    });
  });

  test('P17/P21: acknowledged writes (importSettledItem, changes, spending) survive close and reopen', async () => {
    await withTempDir('olympus-store-p17-', async (dir) => {
      const store1 = await makeStore(dir, makeOptions());
      const accountId = await seedAccount(store1);
      const itemRes = await store1.importSettledItem({
        account_id: accountId,
        source: 'synthetic-source',
        external_id: 'ext-durable',
        media_kind: 'text',
        title: 'Durable item',
        body_text: 'Must survive reopen',
        body_hash: 'hash-durable',
        saved_at: Date.UTC(2026, 0, 5),
        extract_status: 'ready',
        settled_tier: LEVEL_PRIVATE,
        settled_tier_source: 'manual',
        screened_hash: 'hash-durable',
      });
      expect(itemRes.tier).toBe(LEVEL_PRIVATE);

      const change = await store1.recordChange({
        actor: 'owner_dashboard',
        op: 'set_item_level',
        target_kind: 'item',
        target_id: itemRes.item_id,
        before_json: '{"tier":10}',
        after_json: '{"tier":0}',
      });
      await store1.recordSpending({
        bucket: 'synthetic-bucket',
        job: 'sync',
        day_utc: '2026-01-05',
        cost_microusd: 1000,
        units: 1,
      });
      await store1.close();

      const store2 = await makeStore(dir, makeOptions());
      try {
        const scope = createPrivateReadScope('conformance-p17');
        const reopened = await store2.getItem(scope, itemRes.item_id);
        expect(reopened?.id).toBe(itemRes.item_id);
        expect(reopened?.body_text).toBe('Must survive reopen');
        expect((await store2.getChange(change.id))?.id).toBe(change.id);
        expect(
          (await store2.getDailySpending('synthetic-bucket', '2026-01-05')).total_microusd,
        ).toBe(1000);
      } finally {
        await store2.close();
      }
    });
  });

  test('R9: derived queue nextPendingWork and work_failures park failing items', async () => {
    await withTempDir('olympus-store-r9-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const itemRes = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-q1',
          media_kind: 'document',
          title: 'Pending extract',
          saved_at: Date.UTC(2026, 0, 6),
          extract_status: 'pending',
        });

        const now = Date.UTC(2026, 0, 6);
        const pending = await store.nextPendingWork('extract', {
          limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          now_ms: now,
        });
        expect(pending.some((p) => p.item_id === itemRes.item_id)).toBe(true);

        let lastFailure;
        for (let i = 0; i < DEFAULT_LIMITS.WORK_MAX_ATTEMPTS; i += 1) {
          lastFailure = await store.recordWorkFailure({
            item_id: itemRes.item_id,
            stage: 'extract',
            error: 'original_unreadable',
            now_ms: now + i,
          });
        }
        expect(lastFailure?.parked).toBe(true);
        expect(
          (await store.listWorkFailures({ stage: 'extract', parked: true })).some(
            (f) => f.item_id === itemRes.item_id,
          ),
        ).toBe(true);
      } finally {
        await store.close();
      }
    });
  });
}
