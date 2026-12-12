import { createHash } from 'node:crypto';
import { DEFAULT_LIMITS, LEVEL_SECRET } from '@olympus/memory-core';
import { createSecretScreen } from '@olympus/memory-core/secrets';
import { openStore } from '@olympus/memory-core/store';
import { describe, expect, test, withTempDir } from '../../../../testkit.ts';
import { high as HIGH_SCOPE } from './stepback-fixtures.ts';
const DIM = 768;
const INDEX_VER = 'chunker-1:vecblk-test';

function makeSeededUnitVec(seedStart: number): Float32Array {
  let s = seedStart >>> 0;
  const v = new Float32Array(DIM);
  let normSq = 0;
  for (let i = 0; i < DIM; i += 1) {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    const x = (s / 2 ** 32) * 2 - 1;
    v[i] = x;
    normSq += x * x;
  }
  const inv = 1 / Math.sqrt(normSq);
  for (let i = 0; i < DIM; i += 1) v[i] = v[i]! * inv;
  return v;
}

function asBytes(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}

describe('SQLite packed 1-bit binary vector blocks + exact float32 rerank', () => {
  test('ranks 768-dim vectors accurately via binary prefilter and purges on Secret promotion', async () => {
    await withTempDir('olympus-vecblk-', async (dir) => {
      const store = await openStore(dir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      try {
        await store.setActiveIndexVersion(INDEX_VER);
        const acct = await store.upsertAccount({
          source: 'notes',
          part: 'default',
          external_account_id: 'owner',
          display_name: 'Owner',
          status: 'active',
        });

        const targetVec = makeSeededUnitVec(42);
        const nearVec = new Float32Array(targetVec);
        nearVec[0] = nearVec[0]! * 0.9;
        const secretVec = new Float32Array(targetVec);

        const putDoc = async (extId: string, text: string, vec: Float32Array) => {
          const res = await store.upsertItem({
            account_id: acct.id,
            source: 'notes',
            external_id: extId,
            media_kind: 'document',
            title: extId,
            body_text: text,
            authored_at: 1_700_000_000_000,
            saved_at: 1_700_000_000_000,
            extract_status: 'ready',
          });
          const hash = createHash('sha256').update(text).digest('hex');
          const wrote = await store.replaceChunks({
            item_id: res.item_id,
            expected_body_hash: res.body_hash!,
            chunks: [
              {
                id: `chk_${extId}`,
                chunk_index: 0,
                start_char: 0,
                end_char: text.length,
                text,
                text_hash: hash,
                embedding: asBytes(vec),
                embedding_model: 'test-768',
                embedding_dim: DIM,
                index_version: INDEX_VER,
              },
            ],
          });
          expect(wrote.applied).toBe(true);
          return res.item_id;
        };

        for (let i = 0; i < 20; i += 1) {
          await putDoc(`noise-${i}`, `Unrelated note number ${i}`, makeSeededUnitVec(1000 + i));
        }
        await putDoc('target-doc', 'Parenting agreement vacation schedule', nearVec);
        const secretId = await putDoc('secret-doc', 'Sensitive record to promote', secretVec);

        const before = await store.searchVectors(HIGH_SCOPE, {
          vector: targetVec,
          limit: 5,
          maxDurationMs: 5_000,
        });
        expect(before.truncated).toBeUndefined();
        expect(before.hits[0]?.chunk_id).toBe('chk_secret-doc');
        expect(before.hits[1]?.chunk_id).toBe('chk_target-doc');
        expect(before.hits[1]!.score).toBeGreaterThan(0.99);

        // Promote secret-doc to Secret -> triggers purge chunk_vec_bin + chunk_vec_blocks immediately!
        await store.upsertOwnerRule({
          target_kind: 'item',
          target_id: secretId,
          tier: LEVEL_SECRET,
          rule_kind: 'tier',
          source_origin: 'dashboard',
        });

        const after = await store.searchVectors(HIGH_SCOPE, {
          vector: targetVec,
          limit: 5,
          maxDurationMs: 5_000,
        });
        expect(after.truncated).toBeUndefined();
        expect(after.hits.some((h) => h.chunk_id === 'chk_secret-doc')).toBe(false);
        expect(after.hits[0]?.chunk_id).toBe('chk_target-doc');
      } finally {
        await store.close();
      }
    });
  });

  test('uses exact filtered scan for selective source filters so larger sources cannot starve recall', async () => {
    await withTempDir('olympus-vecblk-sel-', async (dir) => {
      const store = await openStore(dir, {
        limits: { ...DEFAULT_LIMITS, STORE_PAGE_ROWS: 10 },
        secretScreen: createSecretScreen(),
      });
      try {
        await store.setActiveIndexVersion(INDEX_VER);
        const alpha = await store.upsertAccount({
          source: 'alpha',
          part: 'default',
          external_account_id: 'owner-alpha',
          display_name: 'Alpha',
          status: 'active',
        });
        const beta = await store.upsertAccount({
          source: 'beta',
          part: 'default',
          external_account_id: 'owner-beta',
          display_name: 'Beta',
          status: 'active',
        });
        const queryVec = makeSeededUnitVec(99);
        const alphaVec = makeSeededUnitVec(200);
        const put = async (
          accountId: string,
          source: string,
          extId: string,
          vec: Float32Array,
        ) => {
          const text = `body ${extId}`;
          const res = await store.upsertItem({
            account_id: accountId,
            source,
            external_id: extId,
            media_kind: 'document',
            title: extId,
            body_text: text,
            authored_at: 1_700_000_000_000,
            saved_at: 1_700_000_000_000,
            extract_status: 'ready',
          });
          await store.replaceChunks({
            item_id: res.item_id,
            expected_body_hash: res.body_hash!,
            chunks: [
              {
                id: `chk_${source}_${extId}`,
                chunk_index: 0,
                start_char: 0,
                end_char: text.length,
                text,
                text_hash: createHash('sha256').update(text).digest('hex'),
                embedding: asBytes(vec),
                embedding_model: 'test-768',
                embedding_dim: DIM,
                index_version: INDEX_VER,
              },
            ],
          });
        };
        // 25 exact-match beta docs would completely fill a global top-10 binary prefilter.
        for (let i = 0; i < 25; i += 1) {
          await put(beta.id, 'beta', `b-${i}`, queryVec);
        }
        for (let i = 0; i < 4; i += 1) {
          await put(alpha.id, 'alpha', `a-${i}`, alphaVec);
        }

        const res = await store.searchVectors(HIGH_SCOPE, {
          vector: queryVec,
          limit: 10,
          filter: { source: 'alpha' },
          maxDurationMs: 5_000,
        });
        expect(res.hits.length).toBe(4);
        expect(res.hits.every((h) => h.chunk_id.startsWith('chk_alpha_'))).toBe(true);
      } finally {
        await store.close();
      }
    });
  });
});
