// Holds L1 fix 1 §1.1 and §1b.3: the highest tier in a chat stretch protects its chunks, FTS and vectors.
import { strict as assert } from 'node:assert';
import { test, withTempDir } from '../../../../testkit.ts';
import { createScriptedSecretScreen } from '../../conformance/store.ts';
import { openStoreWithVectorIndex } from '../../src/store/index.ts';
import { LEVEL_PRIVATE, LEVEL_SECURE, createElevatedReadScope, createPrivateReadScope } from '../../src/types.ts';

test('a Private-anchored stretch with a Secure middle message requires a level-10 scope', async () => {
  await withTempDir('l1-mixed-chunk-', async (dir) => {
    const { store, vectorIndex } = await openStoreWithVectorIndex(dir, { secretScreen: createScriptedSecretScreen() });
    try {
      const account = await store.upsertAccount({
        source: 'synthetic-chat', external_account_id: 'mixed', display_name: 'Synthetic chat account',
      });
      const conversation = await store.upsertConversation({
        account_id: account.id, external_id: 'stretch', kind: 'group', title: 'Synthetic conversation',
      });
      const messages = ['Private opening', 'Secure midstretchcanary', 'Private closing'];
      const ids: string[] = [];
      for (const [index, body] of messages.entries()) {
        const hash = `message-${index}`;
        const row = await store.upsertItem({
          account_id: account.id, source: 'synthetic-chat', external_id: hash,
          conversation_id: conversation.id, media_kind: 'text', body_text: body, body_hash: hash,
          extract_status: 'ready', authored_at: 1_000 + index,
        });
        const level = index === 1 ? LEVEL_SECURE : LEVEL_PRIVATE;
        const verdict = await store.recordJudgeVerdict({
          item_id: row.item_id, judged_hash: hash, level, judge_version: 'fixture', model: 'synthetic-judge',
        });
        assert.equal(verdict.applied, true);
        assert.equal(verdict.tier, level);
        ids.push(row.item_id);
      }

      const text = messages.join('\n');
      const heading = 'Secure stretchheadingcanary';
      const chunkId = 'mixed-stretch';
      const vector = new Float32Array([1, 0]);
      const write = await store.replaceChunks({
        item_id: ids[0]!, expected_body_hash: 'message-0',
        chunks: [{
          id: chunkId, last_item_id: ids[2]!, chunk_index: 0, start_char: 0, end_char: text.length,
          text, heading, text_hash: 'mixed-text', index_version: 'mixed-v1',
          embedding: new Uint8Array(vector.buffer), embedding_dim: vector.length,
        }],
      });
      assert.equal(write.applied, true);

      const low = createPrivateReadScope('mixed-private');
      const high = createElevatedReadScope({ maxLevel: LEVEL_SECURE, callerId: 'mixed-secure', reason: 'verify synthetic stretch' });
      for (const scope of [high, low]) {
        const chunks = await store.getChunksForItem(scope, ids[0]!);
        const vectorHits = await vectorIndex.search(vector, 5, {
          allowed_item_ids: await store.listMatchingItemIds(scope), index_version: 'mixed-v1',
        });
        const snippetHits = (await store.searchFts(scope, { query: 'midstretchcanary', limit: 5 })).hits;
        const headingHits = (await store.searchFts(scope, { query: 'stretchheadingcanary', limit: 5 })).hits;
        if (scope === high) {
          assert.deepEqual(chunks.map((chunk) => [chunk.id, chunk.text, chunk.heading]), [[chunkId, text, heading]]);
          assert.deepEqual(vectorHits.map((hit) => hit.chunk_id), [chunkId]);
          for (const hits of [snippetHits, headingHits]) {
            assert.deepEqual(hits.map((hit) => [hit.chunk_id, hit.heading, hit.tier]), [[chunkId, heading, LEVEL_SECURE]]);
            assert.ok(hits[0]?.snippet?.includes('midstretchcanary'));
          }
        } else {
          assert.deepEqual({
            chunks: chunks.map((chunk) => chunk.id),
            vectorHits: vectorHits.map((hit) => hit.chunk_id),
            snippetHits: snippetHits.map((hit) => [hit.chunk_id, hit.snippet, hit.heading]),
            headingHits: headingHits.map((hit) => [hit.chunk_id, hit.snippet, hit.heading]),
          }, { chunks: [], vectorHits: [], snippetHits: [], headingHits: [] });
        }
      }
    } finally {
      await store.close();
    }
  });
});
