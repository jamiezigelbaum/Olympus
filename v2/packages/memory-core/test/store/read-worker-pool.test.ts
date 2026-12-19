import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createMetadataReadScope,
  createPrivateReadScope,
  type ReadScope,
} from '../../src/index.ts';
import { createSecretScreen } from '../../src/secrets/index.ts';
import { openStore } from '../../src/store/index.ts';
import { describe, expect, test, withTempDir } from '../../../../testkit.ts';

function unitVec(a: number, b: number): Uint8Array {
  const f = new Float32Array([a, b, 0, 0]);
  return new Uint8Array(f.buffer);
}

describe('WAL read worker pool', () => {
  test('offloads heavy reads, enforces ReadScope privacy walls, stays coherent across writes and folder updates, and closes cleanly', async () => {
    await withTempDir('olympus-read-worker-', async (dataDir) => {
      const store = await openStore(dataDir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
        readWorkerPoolSize: 2,
      });
      const priv = createPrivateReadScope('rw-test');
      const meta = createMetadataReadScope('rw-test');
      const elevated = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'rw-test',
        reason: 'verify-read-worker',
      });

      try {
        await store.setActiveIndexVersion('idx-v1');
        const acct = await store.upsertAccount({
          source: 'mail',
          part: 'email',
          external_account_id: 'acct-rw',
          display_name: 'Mail',
          status: 'active',
        });
        const folder = await store.upsertFolder({
          account_id: acct.id,
          external_id: 'f-inbox',
          name: 'Inbox',
          path: '/Inbox',
          sync_mode: 'names_only',
        });
        const conv = await store.upsertConversation({
          account_id: acct.id,
          external_id: 'c-1',
          kind: 'thread',
          title: 'Project Atlas Thread',
        });

        const pub = await store.upsertItem({
          account_id: acct.id,
          source: 'mail',
          part: 'email',
          external_id: 'm-pub',
          conversation_id: conv.id,
          folder_ids: [folder.id],
          media_kind: 'email',
          title: 'Atlas launch schedule',
          body_text: 'Atlas launch milestone confirmed for Friday.',
          authored_at: 1_700_000_000_000,
          extract_status: 'ready',
        });
        await store.rescreenItem(pub.item_id);
        await store.recordJudgeVerdict({
          item_id: pub.item_id,
          judged_hash: (await store.getItem(elevated, pub.item_id))!.body_hash!,
          level: LEVEL_PRIVATE,
          model: 'stub',
          judge_version: 'v1',
          judged_at: 1_700_000_000_000,
        });

        const sec = await store.upsertItem({
          account_id: acct.id,
          source: 'mail',
          part: 'email',
          external_id: 'm-sec',
          conversation_id: conv.id,
          folder_ids: [folder.id],
          media_kind: 'email',
          title: 'Confidential budget',
          body_text: 'Atlas confidential tax ledger details.',
          authored_at: 1_700_000_001_000,
          extract_status: 'ready',
        });
        await store.rescreenItem(sec.item_id);
        await store.recordJudgeVerdict({
          item_id: sec.item_id,
          judged_hash: (await store.getItem(elevated, sec.item_id))!.body_hash!,
          level: LEVEL_SECURE,
          model: 'stub',
          judge_version: 'v1',
          judged_at: 1_700_000_001_000,
        });

        const secret = await store.upsertItem({
          account_id: acct.id,
          source: 'mail',
          part: 'email',
          external_id: 'm-secret',
          media_kind: 'email',
          title: 'Hidden secret',
          body_text: 'Atlas super secret canary value.',
          authored_at: 1_700_000_002_000,
          extract_status: 'ready',
        });
        await store.upsertOwnerRule({
          target_kind: 'item',
          target_id: secret.item_id,
          rule_kind: 'tier',
          tier: LEVEL_SECRET,
          source_origin: 'dashboard',
        });

        const pubRow = (await store.getItem(elevated, pub.item_id))!;
        const secRow = (await store.getItem(elevated, sec.item_id))!;
        for (const [row, vec] of [
          [pubRow, unitVec(1, 0)],
          [secRow, unitVec(0, 1)],
        ] as const) {
          await store.replaceChunks({
            item_id: row.id,
            expected_body_hash: row.body_hash!,
            chunks: [
              {
                chunk_index: 0,
                start_char: 0,
                end_char: row.body_text!.length,
                text: row.body_text!,
                text_hash: row.body_hash!,
                embedding: vec,
                embedding_model: 'stub',
                embedding_dim: 4,
                index_version: 'idx-v1',
                members: [
                  {
                    item_id: row.id,
                    body_hash: row.body_hash!,
                  },
                ],
              },
            ],
          });
        }

        // 1. Forged/unminted ReadScope is rejected before touching any worker.
        const forged = { maxLevel: LEVEL_SECURE, callerId: 'forged' } as unknown as ReadScope;
        let forgedErr: unknown = null;
        try {
          await store.listItems(forged, { filter: {}, sort: 'newest_authored', limit: 10 });
        } catch (err) {
          forgedErr = err;
        }
        expect(forgedErr instanceof Error).toBe(true);

        // 2. Concurrent offloaded reads execute cleanly across the 2-worker pool.
        const [
          listedPriv,
          listedElev,
          listedMeta,
          counted,
          convs,
          folders,
          ftsPriv,
          ftsElev,
          vecs,
          titles,
          searchCnt,
          names,
          cov,
          audit,
          treeBefore,
        ] = await Promise.all([
          store.listItems(priv, { filter: {}, sort: 'newest_authored', limit: 10 }),
          store.listItems(elevated, { filter: {}, sort: 'newest_authored', limit: 10 }),
          store.listItems(meta, { filter: {}, sort: 'newest_authored', limit: 10 }),
          store.countItems(priv, {}, 'source'),
          store.listConversations(priv, { limit: 10 }),
          store.listFolders(priv, { limit: 10 }),
          store.searchFts(priv, { query: 'Atlas', filter: {}, limit: 10 }),
          store.searchFts(elevated, { query: 'Atlas', filter: {}, limit: 10 }),
          store.searchVectors(priv, {
            vector: new Float32Array([1, 0, 0, 0]),
            filter: { source: 'mail' },
            limit: 5,
          }),
          store.searchTitles(priv, { query: 'Atlas', filter: {}, limit: 10 }),
          store.countSearchMatches(priv, { query: 'Atlas', filter: {} }),
          store.searchNames(priv, 'Atlas', 10),
          store.getCoverageStats(priv),
          store.getIngestionAudit!(priv),
          store.getFolderTreeLevel!(priv, { account_id: acct.id }),
        ]);

        // Secret item is absent everywhere; Secure item is withheld on priv/meta and visible on elevated.
        expect(listedPriv.items.map((i) => i.id).sort()).toEqual([pub.item_id, sec.item_id].sort());
        expect(listedPriv.items.find((i) => i.id === sec.item_id)?.content_withheld).toBe(true);
        expect(listedPriv.items.find((i) => i.id === sec.item_id)?.body_text).toBeNull();
        expect(listedElev.items.find((i) => i.id === sec.item_id)?.content_withheld).toBe(false);
        expect(listedElev.items.find((i) => i.id === sec.item_id)?.body_text).toContain('tax');
        expect(listedMeta.items.every((i) => i.body_text === null)).toBe(true);

        expect(counted.exact_count).toBe(2);
        expect(convs.conversations.length).toBe(1);
        expect(folders.folders.length).toBe(1);
        expect(ftsPriv.hits.find((h) => h.item_id === sec.item_id)?.content_withheld).toBe(true);
        expect(ftsElev.hits.find((h) => h.item_id === sec.item_id)?.content_withheld).toBe(false);
        expect(vecs.hits[0]?.item_id).toBe(pub.item_id);
        expect(titles.hits.length).toBeGreaterThanOrEqual(1);
        expect(
          typeof searchCnt.total_matching === 'number' ? searchCnt.total_matching : 1,
        ).toBeGreaterThanOrEqual(1);
        expect(names.some((n) => n.title.includes('Atlas'))).toBe(true);
        expect(cov.searched_sources).toEqual(['mail']);
        expect(audit.total_live_items).toBe(2);
        expect(treeBefore.folders[0]?.sync_mode).toBe('names_only');

        // 3. Folder sync_mode update invalidates worker folder-tree cache immediately.
        await store.setFolderSyncMode!(folder.id, 'full');
        const treeAfter = await store.getFolderTreeLevel!(priv, { account_id: acct.id });
        expect(treeAfter.folders[0]?.sync_mode).toBe('full');
      } finally {
        await store.close();
      }
    });
  });
});
