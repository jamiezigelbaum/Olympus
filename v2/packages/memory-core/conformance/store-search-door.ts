// Single-door search, names_only inheritance, paged list results, and vector hit payload
// conformance cases for Store (L0 Amendment 26, store side).
// Split from conformance/store.ts so each conformance file stays well under the 800-line ceiling.

import { expect, test, withTempDir } from '../../../testkit.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
} from '../src/types.ts';
import { toFloat32Bytes } from './store-isolation.ts';
import { SCRIPTED_SECRET_CANARY, type StoreCoreHelpers } from './store.ts';

export function registerStoreSearchDoorConformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions, seedAccount, settlePrivateViaJudge, makeChunk } = helpers;

  test(
    'A26/store: searchTitles with kind, date, and folder filters returns only matching items' +
      ' amid 10x distractors and respects limit',
    async () => {
      await withTempDir('olympus-store-a26-titles-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const privScope = createPrivateReadScope('conformance-a26-titles');

          const targetFolder = await store.upsertFolder({
            account_id: accountId,
            external_id: 'fld-a26-target',
            grouping_kind: 'folder',
            name: 'Target Vault',
            path: '/Target Vault',
          });
          const otherFolder = await store.upsertFolder({
            account_id: accountId,
            external_id: 'fld-a26-other',
            grouping_kind: 'folder',
            name: 'Other Vault',
            path: '/Other Vault',
          });

          const windowStart = Date.UTC(2026, 5, 10);
          const windowEnd = Date.UTC(2026, 5, 20);
          const expectedIds: string[] = [];

          // 5 items satisfying query ('cafe blueprint', case/accent/substring) AND filter (document, dates, Target Vault).
          for (let i = 0; i < 5; i += 1) {
            const ts = Date.UTC(2026, 5, 11 + i);
            const title =
              i === 0 ? 'Café Architectural Blueprints Q2.pdf' : `Cafe_Blueprint_Draft_${i}.pdf`;
            const hash = `h-a26-match-${i}`;
            const written = await store.upsertItem({
              account_id: accountId,
              source: 'synthetic-source',
              external_id: `a26-match-${i}`,
              media_kind: 'document',
              title,
              body_text: `Body ${i}`,
              body_hash: hash,
              authored_at: ts,
              saved_at: ts,
              extract_status: 'ready',
              folder_ids: [targetFolder.id],
            });
            // Keep item 4 Secure to verify title metadata is still returned at Private scope.
            if (i < 4) {
              await settlePrivateViaJudge(store, written.item_id, hash);
            }
            expectedIds.push(written.item_id);
          }

          // 50 distractors (10x): match the title query, fail kind, date, or folder.
          for (let i = 0; i < 50; i += 1) {
            const failKind = i % 3 === 0;
            const failDate = i % 3 === 1;
            const failFolder = i % 3 === 2;
            const ts = failDate ? Date.UTC(2026, 2, 1 + (i % 20)) : Date.UTC(2026, 5, 15);
            const hash = `h-a26-dist-${i}`;
            const written = await store.upsertItem({
              account_id: accountId,
              source: 'synthetic-source',
              external_id: `a26-dist-${i}`,
              media_kind: failKind ? 'video' : 'document',
              title: `Cafe Blueprint Distractor ${i}`,
              body_text: `Distractor ${i}`,
              body_hash: hash,
              authored_at: ts,
              saved_at: ts,
              extract_status: 'ready',
              folder_ids: [failFolder ? otherFolder.id : targetFolder.id],
            });
            await settlePrivateViaJudge(store, written.item_id, hash);
          }

          // Secret item matching title and filter must never appear.
          const secretItem = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'a26-title-secret',
            media_kind: 'document',
            title: `Cafe Blueprint Secret ${SCRIPTED_SECRET_CANARY}`,
            body_text: `token=${SCRIPTED_SECRET_CANARY}`,
            body_hash: 'h-a26-title-secret',
            authored_at: Date.UTC(2026, 5, 15),
            saved_at: Date.UTC(2026, 5, 15),
            extract_status: 'ready',
            folder_ids: [targetFolder.id],
          });
          expect(secretItem.tier).toBe(LEVEL_SECRET);

          const filter = {
            media_kind: 'document' as const,
            folder: 'Target Vault',
            date_field: 'authored_at' as const,
            after: windowStart,
            before: windowEnd,
          };

          const bounded = await store.searchTitles(privScope, {
            query: 'cafe blueprint',
            filter,
            limit: 3,
          });
          expect(bounded.hits.length).toBeLessThanOrEqual(3);
          expect(bounded.hits.length).toBe(3);
          for (const hit of bounded.hits) {
            expect(expectedIds).toContain(hit.item_id);
          }

          const all = await store.searchTitles(privScope, {
            query: 'cafe blueprint',
            filter,
            limit: 20,
          });
          expect(all.hits.map((h) => h.item_id).sort()).toEqual([...expectedIds].sort());
          expect(all.hits.some((h) => h.item_id === secretItem.item_id)).toBe(false);
        } finally {
          await store.close();
        }
      });
    },
  );

  test(
    'A26/store: names_only inherits from ancestor folder and disambiguates two same-named' +
      ' folders with different modes',
    async () => {
      await withTempDir('olympus-store-a26-names-only-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const scope = createPrivateReadScope('conformance-a26-names-only');
          const ts = Date.UTC(2026, 6, 1);

          // 1. Ancestor sets sync_mode: 'names_only'; subfolder sets sync_mode: null (inherits).
          const rootNamesOnly = await store.upsertFolder({
            account_id: accountId,
            external_id: 'fld-cold-root',
            grouping_kind: 'folder',
            name: 'Cold Storage',
            path: '/Cold Storage',
            sync_mode: 'names_only',
          });
          const subInherited = await store.upsertFolder({
            account_id: accountId,
            external_id: 'fld-cold-sub',
            grouping_kind: 'folder',
            name: 'Raw Footage',
            parent_folder_id: rootNamesOnly.id,
            path: '/Cold Storage/Raw Footage',
            sync_mode: null,
          });
          const inheritedFile = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'a26-inherited-no',
            media_kind: 'video',
            title: 'Solstice_Reel_Master.mov',
            body_text: null,
            body_hash: null,
            authored_at: ts,
            saved_at: ts,
            extract_status: 'skipped',
            folder_ids: [subInherited.id],
          });

          // Found by title word and by folder name/path via searchTitles.
          const byTitle = await store.searchTitles(scope, {
            query: 'Solstice',
            limit: 10,
          });
          expect(byTitle.hits.some((h) => h.item_id === inheritedFile.item_id)).toBe(true);

          const byFolderPath = await store.searchTitles(scope, {
            query: 'Cold Storage',
            limit: 10,
          });
          expect(byFolderPath.hits.some((h) => h.item_id === inheritedFile.item_id)).toBe(true);

          const readInherited = await store.getItem(scope, inheritedFile.item_id);
          expect(readInherited?.names_only).toBe(true);

          // 2. Two folders with the same name ('Exports'): one names_only, one full.
          const exportsNamesOnly = await store.upsertFolder({
            account_id: accountId,
            external_id: 'fld-exports-no',
            grouping_kind: 'folder',
            name: 'Exports',
            path: '/Archive/Exports',
            sync_mode: 'names_only',
          });
          const exportsFull = await store.upsertFolder({
            account_id: accountId,
            external_id: 'fld-exports-full',
            grouping_kind: 'folder',
            name: 'Exports',
            path: '/Active/Exports',
            sync_mode: 'full',
          });

          const fileInNamesOnly = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'a26-dup-no',
            media_kind: 'document',
            title: 'Export_Cold.bin',
            body_text: null,
            body_hash: null,
            authored_at: ts + 1000,
            saved_at: ts + 1000,
            extract_status: 'skipped',
            folder_ids: [exportsNamesOnly.id],
          });
          const fileInFullNoText = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'a26-dup-full',
            media_kind: 'document',
            title: 'Export_Active.pdf',
            body_text: null,
            body_hash: null,
            authored_at: ts + 2000,
            saved_at: ts + 2000,
            extract_status: 'pending',
            folder_ids: [exportsFull.id],
          });
          const fileInNamesOnlyWithText = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'a26-dup-no-text',
            media_kind: 'text',
            title: 'Export_HasText.txt',
            body_text: 'Already has extracted text',
            body_hash: 'h-a26-has-text',
            authored_at: ts + 3000,
            saved_at: ts + 3000,
            extract_status: 'ready',
            folder_ids: [exportsNamesOnly.id],
          });
          await settlePrivateViaJudge(store, fileInNamesOnlyWithText.item_id, 'h-a26-has-text');

          expect((await store.getItem(scope, fileInNamesOnly.item_id))?.names_only).toBe(true);
          expect((await store.getItem(scope, fileInFullNoText.item_id))?.names_only).toBe(false);
          expect((await store.getItem(scope, fileInNamesOnlyWithText.item_id))?.names_only).toBe(
            false,
          );
        } finally {
          await store.close();
        }
      });
    },
  );

  test(
    'A26/store: countSearchMatches equals the distinct union of searchFts and searchTitles' +
      ' at both scopes, counting Secure and excluding Secret',
    async () => {
      await withTempDir('olympus-store-a26-count-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const privScope = createPrivateReadScope('conformance-a26-count-priv');
          const secScope = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'conformance-a26-count-sec',
            reason: 'compare countSearchMatches across Private and Secure scopes',
          });

          const token = 'HELIOTROPE';
          const folderA = await store.upsertFolder({
            account_id: accountId,
            external_id: 'fld-a26-cnt-a',
            grouping_kind: 'folder',
            name: 'Botany',
          });
          const folderB = await store.upsertFolder({
            account_id: accountId,
            external_id: 'fld-a26-cnt-b',
            grouping_kind: 'folder',
            name: 'Lab Notes',
          });

          // 1. FTS-only (Private).
          const ftsOnly = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'cnt-fts-only',
            media_kind: 'text',
            title: 'Field Memo',
            body_text: `Observed ${token} specimen in greenhouse`,
            body_hash: 'h-cnt-1',
            authored_at: Date.UTC(2025, 3, 1),
            saved_at: Date.UTC(2025, 3, 1),
            extract_status: 'ready',
            folder_ids: [folderA.id],
            chunks: [makeChunk(`Observed ${token} specimen in greenhouse`, 'ch-cnt-1')],
          });
          await settlePrivateViaJudge(store, ftsOnly.item_id, 'h-cnt-1');

          // 2. Title-only (Private, names-only style with no body).
          const titleOnly = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'cnt-title-only',
            media_kind: 'image',
            title: `${token}_Scan.png`,
            body_text: null,
            body_hash: null,
            authored_at: Date.UTC(2026, 3, 2),
            saved_at: Date.UTC(2026, 3, 2),
            extract_status: 'skipped',
            folder_ids: [folderA.id],
          });

          // 3. Matches BOTH FTS and title (Private) — must be counted ONCE.
          const bothMatch = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'cnt-both',
            media_kind: 'document',
            title: `${token} Summary`,
            body_text: `Detailed report on ${token} trials`,
            body_hash: 'h-cnt-3',
            authored_at: Date.UTC(2026, 4, 3),
            saved_at: Date.UTC(2026, 4, 3),
            extract_status: 'ready',
            folder_ids: [folderB.id],
            chunks: [makeChunk(`Detailed report on ${token} trials`, 'ch-cnt-3')],
          });
          await settlePrivateViaJudge(store, bothMatch.item_id, 'h-cnt-3');

          // 4. Secure match (FTS + title) — counted at both Private and Secure scopes.
          const secureMatch = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'cnt-secure',
            media_kind: 'document',
            title: `${token} Confidential`,
            body_text: `Restricted ${token} notes`,
            body_hash: 'h-cnt-4',
            authored_at: Date.UTC(2026, 5, 4),
            saved_at: Date.UTC(2026, 5, 4),
            extract_status: 'ready',
            folder_ids: [folderB.id],
            chunks: [makeChunk(`Restricted ${token} notes`, 'ch-cnt-4')],
          });
          await store.recordJudgeVerdict({
            item_id: secureMatch.item_id,
            judged_hash: 'h-cnt-4',
            level: LEVEL_SECURE,
            judge_version: 'conformance-a26',
            model: 'synthetic-judge',
          });

          // 5. Secret item matching title and body — NEVER counted.
          const secretMatch = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'cnt-secret',
            media_kind: 'text',
            title: `${token} ${SCRIPTED_SECRET_CANARY}`,
            body_text: `${token} ${SCRIPTED_SECRET_CANARY}`,
            body_hash: 'h-cnt-5',
            authored_at: Date.UTC(2026, 5, 5),
            saved_at: Date.UTC(2026, 5, 5),
            extract_status: 'ready',
            folder_ids: [folderA.id],
          });
          expect(secretMatch.tier).toBe(LEVEL_SECRET);

          for (const scope of [privScope, secScope]) {
            const unionIds = new Set<string>();
            let cursor: string | undefined;
            for (let page = 0; page < 10; page += 1) {
              const fts = await store.searchFts(scope, { query: token, limit: 2, cursor });
              for (const h of fts.hits) unionIds.add(h.item_id);
              if (fts.next_cursor === undefined) break;
              cursor = fts.next_cursor;
            }
            const titles = await store.searchTitles(scope, {
              query: token,
              limit: DEFAULT_LIMITS.SEARCH_FTS_CANDIDATES,
            });
            for (const h of titles.hits) unionIds.add(h.item_id);

            expect(unionIds).toEqual(
              new Set([ftsOnly.item_id, titleOnly.item_id, bothMatch.item_id, secureMatch.item_id]),
            );
            expect(unionIds.has(secretMatch.item_id)).toBe(false);

            const counted = await store.countSearchMatches(scope, { query: token });
            expect(counted.total_matching).toBe(unionIds.size);
            expect(counted.facets.by_source.length).toBeGreaterThanOrEqual(1);
            expect(counted.facets.by_folder.length).toBe(2);
            expect(counted.facets.by_year.length).toBe(2);
          }
        } finally {
          await store.close();
        }
      });
    },
  );

  test('A26/store: listConversations and listFolders page to their end with next_cursor and report total_matching', async () => {
    await withTempDir('olympus-store-a26-list-paging-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const scope = createPrivateReadScope('conformance-a26-list-paging');
        const baseTs = Date.UTC(2026, 7, 1);

        const expectedConvIds: string[] = [];
        const expectedFolderIds: string[] = [];

        for (let i = 0; i < 5; i += 1) {
          const conv = await store.upsertConversation({
            account_id: accountId,
            external_id: `a26-conv-${i}`,
            kind: 'group',
            title: `Paged Chat ${i}`,
            last_item_at: baseTs + i * 1000,
          });
          const fld = await store.upsertFolder({
            account_id: accountId,
            external_id: `a26-fld-${i}`,
            grouping_kind: 'folder',
            name: `Paged Folder ${i}`,
            path: `/Paged Folder ${i}`,
          });
          const hash = `h-a26-lp-${i}`;
          const item = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: `a26-lp-item-${i}`,
            conversation_id: conv.id,
            media_kind: 'text',
            title: `Item ${i}`,
            body_text: `Message ${i}`,
            body_hash: hash,
            authored_at: baseTs + i * 1000,
            saved_at: baseTs + i * 1000,
            extract_status: 'ready',
            folder_ids: [fld.id],
          });
          await settlePrivateViaJudge(store, item.item_id, hash);
          expectedConvIds.push(conv.id);
          expectedFolderIds.push(fld.id);
        }

        // Page conversations with limit 2.
        const seenConvs: string[] = [];
        let convCursor: string | undefined;
        let convPages = 0;
        while (convPages < 10) {
          const page = await store.listConversations(scope, { limit: 2, cursor: convCursor });
          convPages += 1;
          expect(page.total_matching).toBe(5);
          expect(page.conversations.length).toBeLessThanOrEqual(2);
          for (const c of page.conversations) seenConvs.push(c.conversation_id);
          if (page.next_cursor === null) break;
          convCursor = page.next_cursor;
        }
        expect(convPages).toBeGreaterThanOrEqual(3);
        expect(seenConvs).toHaveLength(5);
        expect([...seenConvs].sort()).toEqual([...expectedConvIds].sort());

        // Page folders with limit 2.
        const seenFolders: string[] = [];
        let fldCursor: string | undefined;
        let fldPages = 0;
        while (fldPages < 10) {
          const page = await store.listFolders(scope, { limit: 2, cursor: fldCursor });
          fldPages += 1;
          expect(page.total_matching).toBe(5);
          expect(page.folders.length).toBeLessThanOrEqual(2);
          for (const f of page.folders) seenFolders.push(f.folder_id);
          if (page.next_cursor === null) break;
          fldCursor = page.next_cursor;
        }
        expect(fldPages).toBeGreaterThanOrEqual(3);
        expect(seenFolders).toHaveLength(5);
        expect([...seenFolders].sort()).toEqual([...expectedFolderIds].sort());
      } finally {
        await store.close();
      }
    });
  });

  test(
    'A26/store: searchVectors withholds heading and snippet below reader level and returns' +
      ' body-slicing offsets and snippet at or above it',
    async () => {
      await withTempDir('olympus-store-a26-vec-hit-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          await store.setActiveIndexVersion('v1');
          const accountId = await seedAccount(store);
          const privScope = createPrivateReadScope('conformance-a26-vec-priv');
          const secScope = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'conformance-a26-vec-sec',
            reason: 'verify vector hit snippet and offsets at Secure scope',
          });
          const ts = Date.UTC(2026, 8, 1);

          const privPrefix = 'Opening line. ';
          const privSpanText = 'Private vector chunk slice.';
          const privBody = `${privPrefix}${privSpanText} Closing line.`;
          const privStart = privPrefix.length;
          const privEnd = privStart + privSpanText.length;

          const privItem = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'a26-vec-priv',
            media_kind: 'document',
            title: 'Private Vector Doc',
            body_text: privBody,
            body_hash: 'h-a26-vec-priv',
            authored_at: ts,
            saved_at: ts,
            extract_status: 'ready',
            chunks: [
              {
                id: 'ch-a26-vec-priv',
                chunk_index: 0,
                start_char: privStart,
                end_char: privEnd,
                heading: 'Private Section',
                text: privSpanText,
                text_hash: 'ch-h-a26-vec-priv',
                embedding: toFloat32Bytes([1, 0, 0, 0]),
                embedding_model: 'synthetic-embed',
                embedding_dim: 4,
                index_version: 'v1',
              },
            ],
          });
          await settlePrivateViaJudge(store, privItem.item_id, 'h-a26-vec-priv');

          const secPrefix = 'Header text. ';
          const secSpanText = 'A26_SECURE_VEC_CANARY_SLICE';
          const secBody = `${secPrefix}${secSpanText} Footer text.`;
          const secStart = secPrefix.length;
          const secEnd = secStart + secSpanText.length;

          const secItem = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'a26-vec-sec',
            media_kind: 'document',
            title: 'Secure Vector Doc',
            body_text: secBody,
            body_hash: 'h-a26-vec-sec',
            authored_at: ts + 1000,
            saved_at: ts + 1000,
            extract_status: 'ready',
            chunks: [
              {
                id: 'ch-a26-vec-sec',
                chunk_index: 0,
                start_char: secStart,
                end_char: secEnd,
                heading: 'A26_SECURE_HEADING_CANARY',
                text: secSpanText,
                text_hash: 'ch-h-a26-vec-sec',
                embedding: toFloat32Bytes([0, 1, 0, 0]),
                embedding_model: 'synthetic-embed',
                embedding_dim: 4,
                index_version: 'v1',
              },
            ],
          });
          await store.recordJudgeVerdict({
            item_id: secItem.item_id,
            judged_hash: 'h-a26-vec-sec',
            level: LEVEL_SECURE,
            judge_version: 'conformance-a26',
            model: 'synthetic-judge',
          });

          // Private scope: Secure hit has heading: null and snippet: null; Private hit has both + body-slicing offsets.
          const privSearchSec = await store.searchVectors(privScope, {
            vector: new Float32Array([0, 1, 0, 0]),
            limit: 5,
          });
          expect(JSON.stringify(privSearchSec)).not.toContain(secSpanText);
          expect(JSON.stringify(privSearchSec)).not.toContain('A26_SECURE_HEADING_CANARY');
          const secHitAtPriv = privSearchSec.hits.find((h) => h.chunk_id === 'ch-a26-vec-sec');
          expect(secHitAtPriv).toBeDefined();
          expect(secHitAtPriv!.tier).toBe(LEVEL_SECURE);
          expect(secHitAtPriv!.content_withheld).toBe(true);
          expect(secHitAtPriv!.heading).toBeNull();
          expect(secHitAtPriv!.snippet).toBeNull();

          const privSearchPriv = await store.searchVectors(privScope, {
            vector: new Float32Array([1, 0, 0, 0]),
            limit: 5,
          });
          const privHitAtPriv = privSearchPriv.hits.find((h) => h.chunk_id === 'ch-a26-vec-priv');
          expect(privHitAtPriv).toBeDefined();
          expect(privHitAtPriv!.tier).toBe(LEVEL_PRIVATE);
          expect(privHitAtPriv!.content_withheld).toBe(false);
          expect(privHitAtPriv!.heading).toBe('Private Section');
          expect(privHitAtPriv!.snippet).toBe(
            privBody.slice(privHitAtPriv!.start_char, privHitAtPriv!.end_char),
          );

          // Secure scope: Secure hit also carries heading, snippet, and body-slicing offsets.
          const secSearchSec = await store.searchVectors(secScope, {
            vector: new Float32Array([0, 1, 0, 0]),
            limit: 5,
          });
          const secHitAtSec = secSearchSec.hits.find((h) => h.chunk_id === 'ch-a26-vec-sec');
          expect(secHitAtSec).toBeDefined();
          expect(secHitAtSec!.content_withheld).toBe(false);
          expect(secHitAtSec!.heading).toBe('A26_SECURE_HEADING_CANARY');
          expect(secHitAtSec!.snippet).toBe(
            secBody.slice(secHitAtSec!.start_char, secHitAtSec!.end_char),
          );
        } finally {
          await store.close();
        }
      });
    },
  );
}
