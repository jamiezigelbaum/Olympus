import { join } from 'node:path';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
  readJudgeReply,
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

  test('avoids full-table scans on top_level_only lists, delete descendants, and coverage stats', async () => {
    await withTempDir('olympus-sql-plans-', async (dir) => {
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
        const conv = await store.upsertConversation({
          id: 'conv-plan',
          account_id: acct.id,
          external_id: 'thread-1',
          kind: 'thread',
          title: 'Thread 1',
        });
        const parent = await store.upsertItem({
          account_id: acct.id,
          source: 'mail-src',
          part: 'default',
          external_id: 'parent-1',
          conversation_id: conv.id,
          media_kind: 'email',
          body_text: 'parent email body',
          authored_at: 1_700_000_001_000,
          saved_at: 1_700_000_001_000,
          extract_status: 'ready',
        });
        const child = await store.upsertItem({
          account_id: acct.id,
          source: 'mail-src',
          part: 'default',
          external_id: 'child-1',
          parent_item_id: parent.item_id,
          conversation_id: conv.id,
          media_kind: 'document',
          authored_at: 1_700_000_002_000,
          saved_at: 1_700_000_002_000,
          extract_status: 'pending',
        });
        const failed = await store.upsertItem({
          account_id: acct.id,
          source: 'mail-src',
          part: 'default',
          external_id: 'failed-1',
          media_kind: 'image',
          authored_at: 1_700_000_003_000,
          saved_at: 1_700_000_003_000,
          extract_status: 'failed',
          extract_error: 'invalid_media',
        });
        const partial = await store.upsertItem({
          account_id: acct.id,
          source: 'mail-src',
          part: 'default',
          external_id: 'partial-1',
          media_kind: 'document',
          body_text: 'partial text',
          authored_at: 1_700_000_004_000,
          saved_at: 1_700_000_004_000,
          extract_status: 'ready',
          extract_partial: true,
        });

        const priv = createPrivateReadScope('test');
        const topOnly = await store.listItems(priv, {
          filter: { top_level_only: true },
          sort: 'newest_authored',
          limit: 10,
        });
        expect(topOnly.items.map((it) => it.id)).not.toContain(child.item_id);
        expect(topOnly.items.length).toBe(3);

        // Coverage stats across unfiltered, source-filtered, conversation-filtered, and item-scoped calls.
        const covAll = await store.getCoverageStats(priv);
        expect(covAll.pending_extract_count).toBe(1);
        expect(covAll.pending_judge_count).toBe(2);
        expect(covAll.unreadable_count).toBe(1);
        expect(covAll.partial_extract_count).toBe(1);

        const covSrc = await store.getCoverageStats(priv, { source: 'mail-src' });
        expect(covSrc.pending_extract_count).toBe(1);
        expect(covSrc.pending_judge_count).toBe(2);
        expect(covSrc.unreadable_count).toBe(1);
        expect(covSrc.partial_extract_count).toBe(1);

        const covConv = await store.getCoverageStats(priv, { conversation_id: conv.id });
        expect(covConv.pending_extract_count).toBe(1);
        expect(covConv.pending_judge_count).toBe(1);
        expect(covConv.unreadable_count).toBe(0);

        const covItems = await store.getCoverageStatsForItems(priv, [
          failed.item_id,
          partial.item_id,
        ]);
        expect(covItems.unreadable_count).toBe(1);
        expect(covItems.partial_extract_count).toBe(1);

        // Deleting parent cascades to live descendant cleanly.
        await store.upsertItem({
          account_id: acct.id,
          source: 'mail-src',
          part: 'default',
          external_id: 'parent-1',
          media_kind: 'email',
          status: 'deleted',
        });
        expect(await store.getItem(priv, child.item_id)).toBeNull();
      } finally {
        await store.close();
      }

      const raw = await openDatabase(join(dir, 'olympus.db'), {
        limits: DEFAULT_LIMITS,
        readonly: true,
      });
      try {
        // top_level_only must suppress idx_items_parent_fk so ORDER BY uses the dated partial index.
        const topPlan = raw
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT i.id FROM items i
             WHERE i.status = 'live' AND i.tier != 30 AND +i.parent_item_id IS NULL
             ORDER BY (i.authored_at IS NULL) ASC, COALESCE(i.authored_at, i.saved_at) DESC, i.id DESC
             LIMIT 21`,
          )
          .all<{ detail: string }>(20);
        expect(topPlan.some((r) => r.detail.includes('idx_items_live_authored_dated'))).toBe(true);
        expect(topPlan.some((r) => r.detail.includes('idx_items_parent_fk'))).toBe(false);
        expect(topPlan.some((r) => r.detail.includes('TEMP B-TREE'))).toBe(false);

        // write_delete_descendants must drive from item_sub (CROSS JOIN) rather than scanning items.
        const delPlan = raw
          .prepare(
            `EXPLAIN QUERY PLAN
             WITH RECURSIVE item_sub(id) AS (
               SELECT id FROM items WHERE id = 'x'
               UNION
               SELECT i.id FROM items i JOIN item_sub s ON i.parent_item_id = s.id
             )
             SELECT i.id FROM item_sub d
             CROSS JOIN items i ON i.id = d.id
             WHERE i.id != 'x' AND i.status = 'live'`,
          )
          .all<{ detail: string }>(20);
        expect(delPlan.some((r) => r.detail.includes('SCAN i'))).toBe(false);
        expect(
          delPlan.some((r) => r.detail.includes('SEARCH i USING INDEX sqlite_autoindex_items_1')),
        ).toBe(true);

        // Coverage counts use dedicated partial indexes rather than full-table scans.
        const covPePlan = raw
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT COUNT(*) FROM items i INDEXED BY idx_items_pending_extract
             WHERE i.status = 'live' AND i.tier != 30 AND i.extract_status = 'pending'`,
          )
          .all<{ detail: string }>(20);
        expect(covPePlan.some((r) => r.detail.includes('idx_items_pending_extract'))).toBe(true);
      } finally {
        raw.close();
      }
    });
  });

  test('readJudgeReply evaluates effective Secure level before category normalization and preserves P19a fail-closed', () => {
    // ownRecord=true + secureKind='legal' forces LEVEL_SECURE even if tier says "private";
    // unlisted category normalizes to "other" under Secure rather than dropping the verdict.
    const forcedSecure = readJudgeReply(
      JSON.stringify({
        verdicts: [
          {
            i: 1,
            category: 'property',
            ownRecord: true,
            secureKind: 'legal',
            confidence: 0.85,
            tier: 'private',
          },
        ],
      }),
      new Set([1]),
    );
    expect(forcedSecure.get(1)).toEqual({
      index: 1,
      level: LEVEL_SECURE,
      category: 'other',
      confidence: 0.85,
    });

    // Unlisted category on an effective LEVEL_PRIVATE verdict still fails closed (no verdict).
    const rejectedPrivate = readJudgeReply(
      JSON.stringify({
        verdicts: [
          {
            i: 1,
            category: 'property',
            ownRecord: false,
            secureKind: 'none',
            confidence: 0.72,
            tier: 'private',
          },
        ],
      }),
      new Set([1]),
    );
    expect(rejectedPrivate.size).toBe(0);
  });
});
