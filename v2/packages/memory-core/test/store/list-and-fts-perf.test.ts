import { join } from 'node:path';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
  secureUnitKey,
} from '../../src/index.ts';
import { createSecretScreen } from '../../src/secrets/index.ts';
import { openDatabase } from '../../src/store/driver.ts';
import { openStore } from '../../src/store/index.ts';
import { describe, expect, test, withTempDir } from '../../../../testkit.ts';

function unitFloatVec(a: number, b: number): Float32Array {
  const norm = Math.hypot(a, b) || 1;
  return new Float32Array([a / norm, b / norm, 0, 0]);
}

function unitVec(a: number, b: number): Uint8Array {
  return new Uint8Array(unitFloatVec(a, b).buffer);
}

describe('list and FTS performance & privacy invariants (migration 0014)', () => {
  test('uses dated-first global and media_kind partial indexes without temp B-tree sorts', async () => {
    await withTempDir('olympus-m14-plan-', async (dir) => {
      const store = await openStore(dir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      try {
        const acct = await store.upsertAccount({
          source: 'mail-src',
          part: 'default',
          external_account_id: 'ext-1',
          display_name: 'Mail',
          status: 'active',
        });
        for (let i = 0; i < 6; i += 1) {
          await store.upsertItem({
            account_id: acct.id,
            source: 'mail-src',
            part: 'default',
            external_id: `item-${i}`,
            media_kind: i % 2 === 0 ? 'audio' : 'text',
            body_text: `body ${i}`,
            authored_at: i === 0 ? null : 1_700_000_000_000 + i * 1_000,
            saved_at: 1_700_000_000_000 + i * 1_000,
            extract_status: 'ready',
          });
        }

        const priv = createPrivateReadScope('test');
        const all = await store.listItems(priv, { filter: {}, sort: 'newest_authored', limit: 10 });
        expect(all.items.length).toBe(6);
        expect(all.total_matching).toBe(6);
        expect(all.next_cursor).toBeNull();
        expect(all.items[all.items.length - 1]!.external_id).toBe('item-0');

        const page1 = await store.listItems(priv, {
          filter: {},
          sort: 'newest_authored',
          limit: 2,
        });
        expect(page1.items.length).toBe(2);
        expect(page1.total_matching).toBe(6);
        expect(page1.next_cursor).not.toBeNull();

        const audio = await store.listItems(priv, {
          filter: { media_kind: 'audio' },
          sort: 'newest_authored',
          limit: 10,
        });
        expect(audio.items.length).toBe(3);
        expect(audio.total_matching).toBe(3);

        const empty = await store.listItems(priv, {
          filter: { media_kind: 'video' },
          sort: 'newest_authored',
          limit: 10,
        });
        expect(empty.items.length).toBe(0);
        expect(empty.total_matching).toBe(0);
      } finally {
        await store.close();
      }

      const raw = await openDatabase(join(dir, 'olympus.db'), {
        limits: DEFAULT_LIMITS,
        readonly: true,
      });
      try {
        const globalPlan = raw
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT i.id FROM items i
             WHERE i.status = 'live' AND i.tier != 30
             ORDER BY (i.authored_at IS NULL) ASC, COALESCE(i.authored_at, i.saved_at) DESC, i.id DESC
             LIMIT 21`,
          )
          .all<{ detail: string }>(20);
        expect(globalPlan.some((r) => r.detail.includes('idx_items_live_authored_dated'))).toBe(
          true,
        );
        expect(globalPlan.some((r) => r.detail.includes('TEMP B-TREE'))).toBe(false);

        const mediaPlan = raw
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT i.id FROM items i
             WHERE i.status = 'live' AND i.tier != 30 AND i.media_kind = 'audio'
             ORDER BY (i.authored_at IS NULL) ASC, COALESCE(i.authored_at, i.saved_at) DESC, i.id DESC
             LIMIT 21`,
          )
          .all<{ detail: string }>(20);
        expect(mediaPlan.some((r) => r.detail.includes('idx_items_media_authored_dated'))).toBe(
          true,
        );
        expect(mediaPlan.some((r) => r.detail.includes('TEMP B-TREE'))).toBe(false);
      } finally {
        raw.close();
      }
    });
  });

  test('enforces last_item_id on multi-member chunks and preserves FTS/vector privacy gating', async () => {
    await withTempDir('olympus-m14-fts-', async (dir) => {
      const store = await openStore(dir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      try {
        await store.setActiveIndexVersion('idx-v1');
        const acct = await store.upsertAccount({
          source: 'chat-src',
          part: 'default',
          external_account_id: 'chat-1',
          display_name: 'Chat',
          status: 'active',
        });
        const conv = await store.upsertConversation({
          id: 'conv-1',
          account_id: acct.id,
          external_id: 'room-1',
          kind: 'dm',
          title: 'Room',
        });
        const elevated = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'owner',
          reason: 'verify-m14',
        });
        const priv = createPrivateReadScope('private-caller');

        const m1 = await store.upsertItem({
          account_id: acct.id,
          source: 'chat-src',
          part: 'default',
          external_id: 'm1',
          conversation_id: conv.id,
          media_kind: 'text',
          body_text: 'quartz lantern first message',
          authored_at: 1_700_000_001_000,
          saved_at: 1_700_000_001_000,
          extract_status: 'ready',
        });
        const m2 = await store.upsertItem({
          account_id: acct.id,
          source: 'chat-src',
          part: 'default',
          external_id: 'm2',
          conversation_id: conv.id,
          media_kind: 'text',
          body_text: 'quartz lantern second message',
          authored_at: 1_700_000_002_000,
          saved_at: 1_700_000_002_000,
          extract_status: 'ready',
        });
        const singleSec = await store.upsertItem({
          account_id: acct.id,
          source: 'chat-src',
          part: 'default',
          external_id: 'm3',
          media_kind: 'text',
          body_text: 'quartz lantern standalone secure note',
          authored_at: 1_700_000_003_000,
          saved_at: 1_700_000_003_000,
          extract_status: 'ready',
        });

        await store.upsertOwnerRule({
          target_kind: 'item',
          target_id: m1.item_id,
          rule_kind: 'tier',
          tier: LEVEL_PRIVATE,
          source_origin: 'dashboard',
        });

        const r1 = (await store.getItem(elevated, m1.item_id))!;
        const r2 = (await store.getItem(elevated, m2.item_id))!;
        const r3 = (await store.getItem(elevated, singleSec.item_id))!;

        // Omit last_item_id on multi-member chunk to verify writeChunksForItem populates it.
        const stretchWrite = await store.replaceChunks({
          item_id: r1.id,
          expected_body_hash: r1.body_hash!,
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: r1.body_text!.length,
              text: `${r1.body_text}\n${r2.body_text}`,
              text_hash: 'stretch-hash',
              embedding: unitVec(1, 0),
              embedding_model: 'stub',
              embedding_dim: 4,
              index_version: 'idx-v1',
              members: [
                { item_id: r1.id, body_hash: r1.body_hash! },
                { item_id: r2.id, body_hash: r2.body_hash! },
              ],
            },
          ],
        });
        expect(stretchWrite.applied).toBe(true);

        const singleWrite = await store.replaceChunks({
          item_id: r3.id,
          expected_body_hash: r3.body_hash!,
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: r3.body_text!.length,
              text: r3.body_text!,
              text_hash: r3.body_hash!,
              embedding: unitVec(1, 0),
              embedding_model: 'stub',
              embedding_dim: 4,
              index_version: 'idx-v1',
            },
          ],
        });
        expect(singleWrite.applied).toBe(true);

        // Private caller sees metadata-only hits for both stretch (max tier 10) and singleSec.
        const ftsPriv = await store.searchFts(priv, { query: 'quartz lantern', limit: 10 });
        expect(ftsPriv.hits.length).toBe(2);
        expect(ftsPriv.hits.every((h) => h.content_withheld && h.snippet === null)).toBe(true);

        // Unit-scoped secureUnits reveals ONLY singleSec, keeping stretch withheld.
        const allowedSingle = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'owner-scoped',
          reason: 'verify-m14-scoped',
          secureUnits: new Set([secureUnitKey({ id: r3.id, conversation_id: null })]),
        });
        const ftsScoped = await store.searchFts(allowedSingle, {
          query: 'quartz lantern',
          limit: 10,
        });
        const hitSingle = ftsScoped.hits.find((h) => h.item_id === r3.id)!;
        const hitStretch = ftsScoped.hits.find((h) => h.item_id === r1.id)!;
        expect(hitSingle.content_withheld).toBe(false);
        expect(hitSingle.snippet).toContain('standalone secure note');
        expect(hitStretch.content_withheld).toBe(true);
        expect(hitStretch.snippet).toBeNull();

        // Promoting m2 (non-anchor stretch member) to Secret hides the stretch from FTS, counts, and vectors.
        await store.upsertOwnerRule({
          target_kind: 'item',
          target_id: r2.id,
          rule_kind: 'tier',
          tier: LEVEL_SECRET,
          source_origin: 'dashboard',
        });
        const ftsAfterSecret = await store.searchFts(elevated, {
          query: 'quartz lantern',
          limit: 10,
        });
        expect(ftsAfterSecret.hits.map((h) => h.item_id)).toEqual([r3.id]);
        const cntAfterSecret = await store.countSearchMatches(elevated, {
          query: 'quartz lantern',
        });
        expect(cntAfterSecret.total_matching).toBe(1);
        const vecAfterSecret = await store.searchVectors(elevated, {
          vector: unitFloatVec(1, 0),
          limit: 10,
        });
        expect(vecAfterSecret.hits.map((h) => h.item_id)).toEqual([r3.id]);
      } finally {
        await store.close();
      }
    });
  });
});
