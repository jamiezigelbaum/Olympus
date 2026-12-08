// Must-hold store tests (Plan 2.1, 3.2, 3.4, P6, P17, P21, M0 test 11):
// 1. 50,000-of-230,000 rule raise in one transaction while a concurrent reader runs (time reported, never asserted).
// 2. kill -9 mid-write loses 0 acknowledged writes (P21) and saved owner rule governs next read (P17).
// 3. Filtered listItems, searchFts, and VectorIndex equal exhaustive scan at 0.1%, 1%, 10%, 100% filters (Plan 3.4).
// 4. Zero pending work EXPLAIN QUERY PLAN touches only partial indexes (P21 idle quiet).

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, runtime, test, withTempDir } from '../../../../testkit.ts';
import { createScriptedSecretScreen } from '../../conformance/store.ts';
import type { ImportSettledItemInput } from '../../src/contracts/store.ts';
import { openStore } from '../../src/store/index.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
} from '../../src/types.ts';

const opts = () => ({ secretScreen: createScriptedSecretScreen() });

describe('Store must-hold proofs (P6, P17, P21, Plan 3.4)', () => {
  test('M0-11 / R40: raising 50,000 of 230,000 items in one transaction with concurrent reader', async () => {
    await withTempDir('olympus-raise-230k-', async (dir) => {
      const store = await openStore(dir, opts());
      const reader = await openStore(dir, { ...opts(), readonly: true });
      try {
        const acct = await store.upsertAccount({
          source: 'syn-scale',
          external_account_id: 'scale-1',
          display_name: 'Scale Account',
        });
        const folder = await store.upsertFolder({
          account_id: acct.id,
          external_id: 'raise-target',
          name: 'Raise Target',
        });

        // Seed 230,000 synthetic items (50,000 in raise-target folder) via the Store write path.
        const totalItems = 230_000;
        const targetCount = 50_000;
        const baseTs = Date.UTC(2026, 0, 1);
        const batchSize = 50_000;
        let firstTargetId = '';
        let firstUntouchedId = '';

        for (let offset = 0; offset < totalItems; offset += batchSize) {
          const end = Math.min(offset + batchSize, totalItems);
          const batch: ImportSettledItemInput[] = [];
          for (let i = offset; i < end; i += 1) {
            const ext = `scale-${i}`;
            const ts = baseTs + i;
            batch.push({
              account_id: acct.id,
              source: 'syn-scale',
              external_id: ext,
              media_kind: 'text',
              body_text: null,
              body_hash: `h-${i}`,
              authored_at: ts,
              saved_at: ts,
              extract_status: 'skipped',
              folder_ids: i < targetCount ? [folder.id] : undefined,
              settled_tier: LEVEL_PRIVATE,
              settled_tier_source: 'judge',
              screened_hash: `h-${i}`,
            });
          }
          const res = await store.importSettledBatch(batch);
          if (offset === 0) firstTargetId = res[0]!.item_id;
          if (offset <= targetCount && targetCount < end) {
            firstUntouchedId = res[targetCount - offset]!.item_id;
          }
        }

        const privScope = createPrivateReadScope('scale-reader');
        const preRead = await reader.listItems(privScope, { limit: 5 });
        expect(preRead.items).toHaveLength(5);

        let readerErrors = 0;
        const readOnce = async () => {
          try {
            const res = await reader.listItems(privScope, { limit: 10 });
            if (res.items.length !== 10) readerErrors += 1;
          } catch {
            readerErrors += 1;
          }
        };
        const readerTimer = setInterval(() => {
          void readOnce();
        }, 5);

        const t0 = performance.now();
        const ruleRes = await store.upsertOwnerRule({
          target_kind: 'folder',
          target_id: folder.id,
          rule_kind: 'tier',
          tier: LEVEL_SECURE,
          source_origin: 'dashboard',
        });
        const elapsedMs = performance.now() - t0;
        clearInterval(readerTimer);
        await readOnce();

        console.log(
          `[L1 metric:${runtime}] rule raise 50,000/230,000 items in 1 tx: ${elapsedMs.toFixed(1)} ms (driver=${store.db.driver}, readerErrors=${readerErrors})`,
        );

        expect(ruleRes.affected_item_count).toBe(targetCount);
        expect(readerErrors).toBe(0);

        const raisedSample = await reader.getItem(privScope, firstTargetId);
        expect(raisedSample?.tier).toBe(LEVEL_SECURE);
        expect(raisedSample?.tier_source).toBe('owner_rule');
        expect(raisedSample?.content_withheld).toBe(true);

        const untouchedSample = await reader.getItem(privScope, firstUntouchedId);
        expect(untouchedSample?.tier).toBe(LEVEL_PRIVATE);
        expect(untouchedSample?.content_withheld).toBe(false);
      } finally {
        await reader.close();
        await store.close();
      }
    });
  });

  test('P17 & P21: kill -9 mid-write loses 0 acknowledged writes and saved rule governs next read', async () => {
    await withTempDir('olympus-kill9-', async (dir) => {
      const helperPath = fileURLToPath(new URL('./crash-helper.ts', import.meta.url));
      const child = spawn(process.execPath, [helperPath, dir], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const ready = await new Promise<{
        accountId: string;
        folderId: string;
        ruleId: string;
        ackIds: string[];
      }>((resolve, reject) => {
        let buf = '';
        let errBuf = '';
        child.stderr.on('data', (chunk: Buffer) => {
          errBuf += chunk.toString('utf8');
        });
        child.stdout.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl >= 0) {
            const line = buf.slice(0, nl);
            if (line.startsWith('READY ')) {
              resolve(JSON.parse(line.slice('READY '.length)) as {
                accountId: string;
                folderId: string;
                ruleId: string;
                ackIds: string[];
              });
            }
          }
        });
        child.on('exit', (code, signal) => {
          reject(new Error(`Helper exited early (code=${code}, signal=${signal}): ${errBuf}`));
        });
      });

      await new Promise((r) => setTimeout(r, 40));
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));

      const store = await openStore(dir, opts());
      try {
        const integrity = store.db.pragma('integrity_check') as { integrity_check: string }[];
        expect(integrity[0]?.integrity_check).toBe('ok');

        const privScope = createPrivateReadScope('post-kill9-priv');
        const secScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'post-kill9-sec',
          reason: 'verify durable content after SIGKILL',
        });

        for (let i = 0; i < ready.ackIds.length; i += 1) {
          const item = await store.getItem(secScope, ready.ackIds[i]!);
          expect(item).not.toBeNull();
          expect(item?.body_text).toBe(`Durable payload ${i}`);
        }

        const rules = await store.listOwnerRules({ target_kind: 'folder', target_id: ready.folderId });
        expect(rules.some((r) => r.id === ready.ruleId && r.tier === LEVEL_SECURE)).toBe(true);

        const ruledItemPriv = await store.getItem(privScope, ready.ackIds[0]!);
        expect(ruledItemPriv?.tier).toBe(LEVEL_SECURE);
        expect(ruledItemPriv?.body_text).toBeNull();
        expect(ruledItemPriv?.content_withheld).toBe(true);

        const unruledItemPriv = await store.getItem(privScope, ready.ackIds[1]!);
        expect(unruledItemPriv?.tier).toBe(LEVEL_PRIVATE);
        expect(unruledItemPriv?.body_text).toBe('Durable payload 1');
      } finally {
        await store.close();
      }
    });
  });

  test('Plan 3.4 completeness: filtered listItems, searchFts, and VectorIndex equal exhaustive scan at 0.1%, 1%, 10%, 100%', async () => {
    await withTempDir('olympus-completeness-', async (dir) => {
      const store = await openStore(dir, opts());
      try {
        const acct = await store.upsertAccount({
          source: 'syn-comp',
          external_account_id: 'c1',
          display_name: 'Comp Account',
        });
        const f01 = await store.upsertFolder({ account_id: acct.id, external_id: 'f01', name: 'Sel01' });
        const f1 = await store.upsertFolder({ account_id: acct.id, external_id: 'f1', name: 'Sel1' });
        const f10 = await store.upsertFolder({ account_id: acct.id, external_id: 'f10', name: 'Sel10' });

        const total = 1000;
        const groundTruth: { id: string; chunkId: string; folders: string[]; vec: Float32Array }[] = [];
        const baseTs = Date.UTC(2026, 3, 1);
        const batch: ImportSettledItemInput[] = [];
        const meta: { folders: string[]; vec: Float32Array }[] = [];

        for (let i = 0; i < total; i += 1) {
          const ext = `comp-${String(i).padStart(4, '0')}`;
          const body = `Record ${i} containing QUARTZ_SIGNAL_TOKEN for completeness`;
          const ts = baseTs + i;
          const angle = (i / total) * Math.PI;
          const vec = new Float32Array([Math.cos(angle), Math.sin(angle), 0.1, 0]);
          const bytes = new Uint8Array(vec.buffer.slice(0));
          const folderIds: string[] = [];
          const folderNames: string[] = [];
          if (i === 10) { folderIds.push(f01.id); folderNames.push('Sel01'); }
          if (i >= 10 && i < 20) { folderIds.push(f1.id); folderNames.push('Sel1'); }
          if (i >= 10 && i < 110) { folderIds.push(f10.id); folderNames.push('Sel10'); }

          batch.push({
            account_id: acct.id,
            source: 'syn-comp',
            external_id: ext,
            media_kind: 'text',
            title: `Title ${i}`,
            body_text: body,
            body_hash: `h-${i}`,
            authored_at: ts,
            saved_at: ts,
            extract_status: 'ready',
            folder_ids: folderIds.length ? folderIds : undefined,
            chunks: [{
              id: `ch-${ext}`,
              chunk_index: 0,
              start_char: 0,
              end_char: body.length,
              text: body,
              text_hash: `chh-${i}`,
              embedding: bytes,
              embedding_dim: 4,
              index_version: 'v1',
            }],
            settled_tier: LEVEL_PRIVATE,
            settled_tier_source: 'judge',
            screened_hash: `h-${i}`,
          });
          meta.push({ folders: folderNames, vec });
        }

        const results = await store.importSettledBatch(batch);
        for (let i = 0; i < total; i += 1) {
          groundTruth.push({
            id: results[i]!.item_id,
            chunkId: `ch-comp-${String(i).padStart(4, '0')}`,
            folders: meta[i]!.folders,
            vec: meta[i]!.vec,
          });
        }

        const scope = createPrivateReadScope('completeness-scope');
        const queryVec = new Float32Array([Math.cos(Math.PI / 2), Math.sin(Math.PI / 2), 0.1, 0]);
        const cosine = (a: Float32Array, b: Float32Array): number => {
          let dot = 0;
          let na = 0;
          let nb = 0;
          for (let j = 0; j < a.length; j += 1) {
            dot += a[j]! * b[j]!;
            na += a[j]! * a[j]!;
            nb += b[j]! * b[j]!;
          }
          return dot / (Math.sqrt(na) * Math.sqrt(nb));
        };

        const cases: { label: string; folder?: string; expectedCount: number }[] = [
          { label: '0.1%', folder: 'Sel01', expectedCount: 1 },
          { label: '1%', folder: 'Sel1', expectedCount: 10 },
          { label: '10%', folder: 'Sel10', expectedCount: 100 },
          { label: '100%', folder: undefined, expectedCount: 1000 },
        ];

        for (const c of cases) {
          const filter = c.folder ? { folder: c.folder } : undefined;
          const expectedRows = c.folder
            ? groundTruth.filter((g) => g.folders.includes(c.folder!))
            : groundTruth;
          expect(expectedRows).toHaveLength(c.expectedCount);
          const expectedIdSet = new Set(expectedRows.map((r) => r.id));

          // 1. listItems walked by cursor equals exhaustive scan
          const listedIds: string[] = [];
          let listCursor: string | undefined;
          while (true) {
            const page = await store.listItems(scope, { filter, sort: 'oldest_authored', limit: 100, cursor: listCursor });
            for (const item of page.items) listedIds.push(item.id);
            if (page.next_cursor === null) break;
            listCursor = page.next_cursor;
          }
          expect(listedIds).toEqual(expectedRows.map((r) => r.id));

          // 2. searchFts walked by cursor equals exhaustive scan
          const ftsIds: string[] = [];
          let ftsCursor: string | undefined;
          while (true) {
            const page = await store.searchFts(scope, {
              query: 'QUARTZ_SIGNAL_TOKEN',
              filter,
              sort: 'newest',
              limit: 200,
              cursor: ftsCursor,
            });
            for (const hit of page.hits) ftsIds.push(hit.item_id);
            if (!page.next_cursor) break;
            ftsCursor = page.next_cursor;
          }
          expect(ftsIds).toHaveLength(c.expectedCount);
          expect(new Set(ftsIds)).toEqual(expectedIdSet);

          // 3. VectorIndex pre-filtered by listMatchingItemIds equals exhaustive top-20 cosine scan
          const allowedIds = await store.listMatchingItemIds(scope, filter);
          expect(allowedIds).toEqual(expectedIdSet);
          const topK = Math.min(20, c.expectedCount);
          const vecHits = await store.vectorIndex.search(queryVec, topK, {
            allowed_item_ids: allowedIds,
            index_version: 'v1',
          });
          const expectedTopK = [...expectedRows]
            .map((r) => ({ id: r.id, chunkId: r.chunkId, score: cosine(queryVec, r.vec) }))
            .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.chunkId.localeCompare(b.chunkId)))
            .slice(0, topK)
            .map((r) => r.id);
          expect(vecHits.map((h) => h.item_id)).toEqual(expectedTopK);
        }
      } finally {
        await store.close();
      }
    });
  });

  test('P21 idle quiet: with 0 pending work, nextPendingWork touches only partial indexes (EXPLAIN QUERY PLAN)', async () => {
    await withTempDir('olympus-idle-quiet-', async (dir) => {
      const store = await openStore(dir, opts());
      try {
        const acct = await store.upsertAccount({
          source: 'syn-idle',
          external_account_id: 'idle-1',
          display_name: 'Idle Account',
        });
        const vecBytes = new Uint8Array(new Float32Array([1, 0, 0, 0]).buffer);
        for (let i = 0; i < 20; i += 1) {
          const body = `Settled embedded item ${i}`;
          const res = await store.upsertItem({
            account_id: acct.id,
            source: 'syn-idle',
            external_id: `idle-${i}`,
            media_kind: 'text',
            body_text: body,
            body_hash: `h-idle-${i}`,
            extract_status: 'ready',
            chunks: [{
              chunk_index: 0,
              start_char: 0,
              end_char: body.length,
              text: body,
              text_hash: `ch-idle-${i}`,
              embedding: vecBytes,
              embedding_dim: 4,
              index_version: 'v1',
            }],
          });
          await store.recordJudgeVerdict({
            item_id: res.item_id,
            judged_hash: `h-idle-${i}`,
            level: LEVEL_PRIVATE,
            judge_version: 'v1',
            model: 'syn-judge',
          });
        }

        const qOpts = { limit: 20, now_ms: Date.now(), active_index_version: 'v1' };
        for (const stage of ['extract', 'screen', 'judge', 'embed'] as const) {
          const pending = await store.nextPendingWork(stage, qOpts);
          expect(pending).toHaveLength(0);
          const plan = store.explainPendingWork(stage, qOpts);
          console.log(`[EXPLAIN QUERY PLAN ${stage}]`, plan.join(' | '));
          const joined = plan.join('\n');
          expect(joined).not.toMatch(/\bSCAN (?:i|items)\b(?! USING INDEX)/);
          expect(joined).not.toMatch(/\bSCAN (?:c|chunks)\b(?! USING INDEX)/);
        }

        expect(store.explainPendingWork('extract', qOpts).join(' ')).toContain('idx_q_extract');
        expect(store.explainPendingWork('screen', qOpts).join(' ')).toContain('idx_q_screen');
        expect(store.explainPendingWork('judge', qOpts).join(' ')).toContain('idx_q_judge');
        const embedPlan = store.explainPendingWork('embed', qOpts).join(' ');
        expect(embedPlan).toContain('idx_q_embed_chunks');
        expect(embedPlan).toContain('idx_q_embed_version');
        expect(embedPlan).toContain('items_without_chunks');
      } finally {
        await store.close();
      }
    });
  });

  test('P6 conversation window order, accent-insensitive FTS, trigram names, countItems, and coverage stats', async () => {
    await withTempDir('olympus-p6-misc-', async (dir) => {
      const store = await openStore(dir, opts());
      try {
        const acct = await store.upsertAccount({
          source: 'syn-chat',
          external_account_id: 'chat-1',
          display_name: 'Chat Account',
          status: 'stale',
        });
        const conv = await store.upsertConversation({
          account_id: acct.id,
          external_id: 'grp-1',
          kind: 'group',
          title: 'Café Planning',
        });
        const p1 = await store.upsertPerson({ display_name: 'José García', is_exchanged: true });
        const id1 = await store.upsertIdentity({
          person_id: p1.id,
          kind: 'handle',
          value_norm: '@jgarcia',
          display_name: 'José García',
          name_source: 'contact',
          link_reason: 'exact_handle',
          source: 'syn-chat',
        });

        const base = Date.UTC(2026, 6, 1);
        const m1 = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-chat',
          external_id: 'w1',
          conversation_id: conv.id,
          sender_identity_id: id1.id,
          media_kind: 'text',
          body_text: 'Meet at the café résumé review',
          body_hash: 'h-w1',
          authored_at: base + 1000,
          saved_at: base + 1000,
          extract_status: 'ready',
          chunks: [{ chunk_index: 0, start_char: 0, end_char: 30, text: 'Meet at the café résumé review', text_hash: 'h-w1', index_version: 'v1' }],
        });
        await store.recordJudgeVerdict({ item_id: m1.item_id, judged_hash: 'h-w1', level: LEVEL_PRIVATE, judge_version: 'v1', model: 'j' });

        const m2 = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-chat',
          external_id: 'w2',
          conversation_id: conv.id,
          is_from_me: true,
          media_kind: 'text',
          body_text: 'Private bank routing details',
          body_hash: 'h-w2',
          authored_at: base + 2000,
          saved_at: base + 2000,
          extract_status: 'ready',
        });
        const m3 = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-chat',
          external_id: 'w3',
          conversation_id: conv.id,
          sender_identity_id: id1.id,
          media_kind: 'text',
          body_text: 'Sounds good',
          body_hash: 'h-w3',
          authored_at: base + 3000,
          saved_at: base + 3000,
          extract_status: 'ready',
        });
        await store.recordJudgeVerdict({ item_id: m3.item_id, judged_hash: 'h-w3', level: LEVEL_PRIVATE, judge_version: 'v1', model: 'j' });

        const priv = createPrivateReadScope('p6-priv');
        const sec = createElevatedReadScope({ maxLevel: LEVEL_SECURE, callerId: 'p6-sec', reason: 'P6 test' });

        const winPriv = await store.getConversationWindow(priv, conv.id, 10);
        expect(winPriv.map((m) => m.id)).toEqual([m1.item_id, m2.item_id, m3.item_id]);
        expect(winPriv[0]?.resolved_sender?.display_name).toBe('José García');
        expect(winPriv[1]?.resolved_sender?.display_name).toBe('You');
        expect(winPriv[1]?.body_text).toBeNull();
        expect(winPriv[1]?.content_withheld).toBe(true);

        const winSec = await store.getConversationWindow(sec, conv.id, 10);
        expect(winSec[1]?.body_text).toBe('Private bank routing details');
        expect(winSec[1]?.content_withheld).toBe(false);

        const fts = await store.searchFts(priv, { query: 'cafe resume', limit: 10 });
        expect(fts.hits.map((h) => h.item_id)).toEqual([m1.item_id]);

        const byHandle = await store.listItems(priv, { filter: { author: '@jgarcia' }, limit: 10 });
        expect(byHandle.items.map((i) => i.id).sort()).toEqual([m1.item_id, m3.item_id].sort());

        const names = await store.searchNames(priv, 'Garc');
        expect(names.some((c) => c.kind === 'person' && c.id === p1.id)).toBe(true);
        const convNames = await store.searchNames(priv, 'Plann');
        expect(convNames.some((c) => c.kind === 'conversation' && c.id === conv.id)).toBe(true);

        const counts = await store.countItems(priv, {}, 'source');
        expect(counts.exact_count).toBe(3);
        expect(counts.buckets[0]).toEqual({ key: 'syn-chat', label: 'syn-chat', count: 3 });

        const cov = await store.getCoverageStats(priv);
        expect(cov.searched_sources).toEqual(['syn-chat']);
        expect(cov.pending_judge_count).toBe(1);
        expect(cov.stale_accounts).toHaveLength(1);
      } finally {
        await store.close();
      }
    });
  });
});
