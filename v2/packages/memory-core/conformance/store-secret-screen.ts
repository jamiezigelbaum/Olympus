// Secret-screen and rescreenItem conformance cases for Store (P10, A2-fix).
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
import {
  SCRIPTED_SECRET_CANARY,
  createScriptedSecretScreen,
  type StoreCoreHelpers,
} from './store.ts';

export function registerStoreSecretScreenConformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions, seedAccount, settlePrivateViaJudge, makeChunk } = helpers;

  test('P10: Secret hit purges existing derived data physically, stays invisible even to level-10 scope, rejects verdicts', async () => {
    await withTempDir('olympus-store-p10-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const privateScope = createPrivateReadScope('conformance-p10-private');
        const elevatedScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'conformance-p10-elevated',
          reason: 'verify Secret is never readable even at level 10',
        });

        const cleanBody = 'CLEAN_PRE_SECRET_MARKER before rotation';
        const initial = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-secret',
          media_kind: 'text',
          title: 'Credential note',
          body_text: cleanBody,
          body_hash: 'hash-clean',
          saved_at: Date.UTC(2026, 0, 2),
          extract_status: 'ready',
          chunks: [makeChunk(cleanBody, 'ch-clean')],
        });
        await settlePrivateViaJudge(store, initial.item_id, 'hash-clean');
        expect(
          (
            await store.getChunksForItem(privateScope, initial.item_id, {
              limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
            })
          ).length,
        ).toBe(1);
        const preFts = await store.searchFts(privateScope, {
          query: 'CLEAN_PRE_SECRET_MARKER',
          limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
        });
        expect(preFts.hits.some((h) => h.item_id === initial.item_id)).toBe(true);

        const secretBody = `token=${SCRIPTED_SECRET_CANARY}`;
        const secretRes = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-secret',
          media_kind: 'text',
          title: `Key ${SCRIPTED_SECRET_CANARY}`,
          body_text: secretBody,
          body_hash: 'hash-secret',
          saved_at: Date.UTC(2026, 0, 2),
          extract_status: 'ready',
          chunks: [makeChunk(secretBody, 'ch-secret')],
        });
        expect(secretRes.tier).toBe(LEVEL_SECRET);
        expect(secretRes.tier_source).toBe('secret_screen');
        expect(secretRes.secret_detected).toBe(true);
        expect(secretRes.purged_derived).toBe(true);

        for (const scope of [privateScope, elevatedScope]) {
          expect(await store.getItem(scope, secretRes.item_id)).toBeNull();
          expect(
            await store.getChunksForItem(scope, secretRes.item_id, {
              limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
            }),
          ).toHaveLength(0);
          const ftsNew = await store.searchFts(scope, {
            query: SCRIPTED_SECRET_CANARY,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(ftsNew.hits.some((h) => h.item_id === secretRes.item_id)).toBe(false);
          const ftsOld = await store.searchFts(scope, {
            query: 'CLEAN_PRE_SECRET_MARKER',
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(ftsOld.hits.some((h) => h.item_id === secretRes.item_id)).toBe(false);
        }

        const afterVerdict = await store.recordJudgeVerdict({
          item_id: secretRes.item_id,
          judged_hash: 'hash-secret',
          level: LEVEL_PRIVATE,
          judge_version: 'v1',
          model: 'judge-1',
        });
        expect(afterVerdict.applied).toBe(false);
        expect(afterVerdict.tier).toBe(LEVEL_SECRET);

        const chunkWrite = await store.replaceChunks({
          item_id: secretRes.item_id,
          expected_body_hash: 'hash-secret',
          chunks: [makeChunk('chunk', 'ch-after')],
        });
        expect(chunkWrite.applied).toBe(false);
      } finally {
        await store.close();
      }
    });
  });

  test('P10/A2-fix: rescreenItem promotes newly-matching Secret item and purges text, chunks, FTS rows, and vectors', async () => {
    await withTempDir('olympus-store-rescreen-', async (dir) => {
      const v2Canary = 'RESCREEN_V2_NEW_SECRET_TOKEN';
      const hitBody = `rotated secret ${v2Canary} inside stored note`;
      const cleanBody = 'RESCREEN_CLEAN_BODY_REMAINS_INTACT';
      const sampleEmbedding = new Uint8Array(new Float32Array([0.5, 0.5, 0.5, 0.5]).buffer);
      const privateScope = createPrivateReadScope('conformance-rescreen-priv');
      const elevatedScope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'conformance-rescreen-sec',
        reason: 'verify rescreened Secret item is invisible even at level 10',
      });

      let hitItemId = '';
      let cleanItemId = '';
      const storeV1 = await makeStore(dir, {
        secretScreen: createScriptedSecretScreen('SECRET_V1_ONLY_TOKEN', 'scripted-v1'),
        limits: Object.freeze({ ...DEFAULT_LIMITS }),
      });
      try {
        const accountId = await seedAccount(storeV1);
        const hitWrite = await storeV1.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-rescreen-hit',
          media_kind: 'text',
          title: `Key ${v2Canary}`,
          body_text: hitBody,
          body_hash: 'hash-rescreen-hit',
          saved_at: Date.UTC(2026, 0, 9),
          extract_status: 'ready',
          chunks: [
            {
              ...makeChunk(hitBody, 'ch-rescreen-hit'),
              embedding: sampleEmbedding,
              embedding_model: 'synthetic-embed',
              embedding_dim: 4,
            },
          ],
        });
        const cleanWrite = await storeV1.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-rescreen-clean',
          media_kind: 'text',
          title: 'Clean note',
          body_text: cleanBody,
          body_hash: 'hash-rescreen-clean',
          saved_at: Date.UTC(2026, 0, 9),
          extract_status: 'ready',
          chunks: [
            {
              ...makeChunk(cleanBody, 'ch-rescreen-clean'),
              embedding: sampleEmbedding,
              embedding_model: 'synthetic-embed',
              embedding_dim: 4,
            },
          ],
        });
        hitItemId = hitWrite.item_id;
        cleanItemId = cleanWrite.item_id;
        expect(hitWrite.secret_detected).toBe(false);
        await settlePrivateViaJudge(storeV1, hitItemId, 'hash-rescreen-hit');
        await settlePrivateViaJudge(storeV1, cleanItemId, 'hash-rescreen-clean');

        const preChunks = await storeV1.getChunksForItem(privateScope, hitItemId, {
          limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
        });
        expect(preChunks).toHaveLength(1);
        expect(preChunks[0]?.embedding).toBeNull();
        expect(preChunks[0]?.embedding_model).toBe('synthetic-embed');
        const preFts = await storeV1.searchFts(privateScope, {
          query: v2Canary,
          limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
        });
        expect(preFts.hits.some((h) => h.item_id === hitItemId)).toBe(true);
      } finally {
        await storeV1.close();
      }

      // Reopen with updated SecretScreen rules that now match `v2Canary`.
      const storeV2 = await makeStore(dir, {
        secretScreen: createScriptedSecretScreen(v2Canary, 'scripted-v2'),
        limits: Object.freeze({ ...DEFAULT_LIMITS }),
      });
      try {
        const resHit = await storeV2.rescreenItem(hitItemId);
        expect(resHit.applied).toBe(true);
        expect(resHit.item_id).toBe(hitItemId);
        expect(resHit.tier).toBe(LEVEL_SECRET);
        expect(resHit.tier_source).toBe('secret_screen');
        expect(resHit.secret_detected).toBe(true);
        expect(resHit.purged_derived).toBe(true);

        for (const scope of [privateScope, elevatedScope]) {
          expect(await storeV2.getItem(scope, hitItemId)).toBeNull();
          expect(
            await storeV2.getChunksForItem(scope, hitItemId, {
              limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
            }),
          ).toHaveLength(0);
          const ftsAfter = await storeV2.searchFts(scope, {
            query: v2Canary,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(ftsAfter.hits.some((h) => h.item_id === hitItemId)).toBe(false);
        }

        const verdictAfter = await storeV2.recordJudgeVerdict({
          item_id: hitItemId,
          judged_hash: 'hash-rescreen-hit',
          level: LEVEL_PRIVATE,
          judge_version: 'v1',
          model: 'judge-1',
        });
        expect(verdictAfter.applied).toBe(false);
        expect(verdictAfter.tier).toBe(LEVEL_SECRET);

        const chunksAfter = await storeV2.replaceChunks({
          item_id: hitItemId,
          expected_body_hash: 'hash-rescreen-hit',
          chunks: [makeChunk('restored chunk', 'ch-after-rescreen')],
        });
        expect(chunksAfter.applied).toBe(false);

        const resClean = await storeV2.rescreenItem(cleanItemId);
        expect(resClean.applied).toBe(true);
        expect(resClean.tier).toBe(LEVEL_PRIVATE);
        expect(resClean.tier_source).toBe('judge');
        expect(resClean.secret_detected).toBe(false);
        expect(resClean.purged_derived).toBe(false);
        const cleanItemAfter = await storeV2.getItem(privateScope, cleanItemId);
        expect(cleanItemAfter?.body_text).toBe(cleanBody);
        const cleanChunksAfter = await storeV2.getChunksForItem(privateScope, cleanItemId, {
          limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
        });
        expect(cleanChunksAfter).toHaveLength(1);
        expect(cleanChunksAfter[0]?.embedding).toBeNull();
        expect(cleanChunksAfter[0]?.embedding_model).toBe('synthetic-embed');

        const resMissing = await storeV2.rescreenItem('non-existent-item-id');
        expect(resMissing.applied).toBe(false);
        expect(resMissing.secret_detected).toBe(false);
        expect(resMissing.purged_derived).toBe(false);
      } finally {
        await storeV2.close();
      }
    });
  });

  test('A16: settleJournal returns null on a new store, clears after rescreenItem to Secret, and read-only reports without mutating', async () => {
    await withTempDir('olympus-store-journal-', async (dir) => {
      const canary = 'A16_JOURNAL_SECRET_CANARY_TOKEN';
      const secretBody = `credential ${canary} to be purged on rescreen`;
      const cleanBody = 'A16_JOURNAL_CLEAN_SIBLING_BODY';
      const secretEmbedding = new Uint8Array(new Float32Array([1, 0, 0, 0]).buffer);
      const cleanEmbedding = new Uint8Array(new Float32Array([0, 1, 0, 0]).buffer);
      const privateScope = createPrivateReadScope('conformance-a16-priv');
      const elevatedScope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'conformance-a16-sec',
        reason: 'verify rescreened Secret item text is absent from all scoped reads',
      });

      let secretItemId = '';
      let cleanItemId = '';
      const storeV1 = await makeStore(dir, {
        secretScreen: createScriptedSecretScreen('A16_UNMATCHED_V1_CANARY', 'scripted-v1'),
        limits: Object.freeze({ ...DEFAULT_LIMITS }),
      });
      try {
        expect(await storeV1.settleJournal()).toEqual({
          clear_owed_since: null,
          originals_owed: 0,
          media_owed: 0,
        });

        const accountId = await seedAccount(storeV1);
        await storeV1.setActiveIndexVersion('v1');
        const secretWrite = await storeV1.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-a16-secret',
          media_kind: 'text',
          title: `Note ${canary}`,
          body_text: secretBody,
          body_hash: 'hash-a16-secret',
          saved_at: Date.UTC(2026, 11, 9, 0, 10),
          extract_status: 'ready',
          chunks: [
            {
              ...makeChunk(secretBody, 'ch-a16-secret'),
              embedding: secretEmbedding,
              embedding_model: 'synthetic-embed',
              embedding_dim: 4,
            },
          ],
        });
        const cleanWrite = await storeV1.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-a16-clean',
          media_kind: 'text',
          title: 'Clean sibling note',
          body_text: cleanBody,
          body_hash: 'hash-a16-clean',
          saved_at: Date.UTC(2026, 11, 9, 0, 11),
          extract_status: 'ready',
          chunks: [
            {
              ...makeChunk(cleanBody, 'ch-a16-clean'),
              embedding: cleanEmbedding,
              embedding_model: 'synthetic-embed',
              embedding_dim: 4,
            },
          ],
        });
        secretItemId = secretWrite.item_id;
        cleanItemId = cleanWrite.item_id;
        await settlePrivateViaJudge(storeV1, secretItemId, 'hash-a16-secret');
        await settlePrivateViaJudge(storeV1, cleanItemId, 'hash-a16-clean');

        expect((await storeV1.getItem(privateScope, secretItemId))?.body_text).toBe(secretBody);
      } finally {
        await storeV1.close();
      }

      // Reopen with rules that now match `canary`, with no other reader open.
      const storeV2 = await makeStore(dir, {
        secretScreen: createScriptedSecretScreen(canary, 'scripted-v2'),
        limits: Object.freeze({ ...DEFAULT_LIMITS }),
      });
      try {
        const res = await storeV2.rescreenItem(secretItemId);
        expect(res.applied).toBe(true);
        expect(res.tier).toBe(LEVEL_SECRET);
        expect(res.secret_detected).toBe(true);
        expect(res.purged_derived).toBe(true);

        const rwState = await storeV2.settleJournal();
        expect(rwState).toEqual({ clear_owed_since: null, originals_owed: 0, media_owed: 0 });

        for (const scope of [privateScope, elevatedScope]) {
          expect(await storeV2.getItem(scope, secretItemId)).toBeNull();
          expect(await storeV2.getItems(scope, [secretItemId])).toHaveLength(0);
          expect(
            await storeV2.getChunksForItem(scope, secretItemId, {
              limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
            }),
          ).toHaveLength(0);
          const fts = await storeV2.searchFts(scope, {
            query: canary,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(fts.hits.some((h) => h.item_id === secretItemId)).toBe(false);
          const vec = await storeV2.searchVectors(scope, {
            vector: new Float32Array([1, 0, 0, 0]),
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(vec.hits.some((h) => h.item_id === secretItemId)).toBe(false);
          const listed = await storeV2.listItems(scope, {
            limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          });
          expect(listed.items.some((i) => i.id === secretItemId)).toBe(false);
          expect(JSON.stringify(listed)).not.toContain(canary);
        }

        const countBefore = await storeV2.countItems(privateScope, {});
        const changesBefore = await storeV2.listChanges();

        // A store opened read-only reports the same value as the writing store and changes nothing.
        const roStore = await makeStore(dir, {
          secretScreen: createScriptedSecretScreen(canary, 'scripted-v2'),
          limits: Object.freeze({ ...DEFAULT_LIMITS }),
          readonly: true,
        });
        try {
          const roState = await roStore.settleJournal();
          expect(roState).toEqual(rwState);
          expect(roState).toEqual({ clear_owed_since: null, originals_owed: 0, media_owed: 0 });
          expect((await roStore.getItem(privateScope, cleanItemId))?.body_text).toBe(cleanBody);
        } finally {
          await roStore.close();
        }

        expect(await storeV2.settleJournal()).toEqual(rwState);
        expect(await storeV2.countItems(privateScope, {})).toEqual(countBefore);
        expect(await storeV2.listChanges()).toEqual(changesBefore);
        expect((await storeV2.getItem(privateScope, cleanItemId))?.body_text).toBe(cleanBody);
      } finally {
        await storeV2.close();
      }
    });
  });
}
