import { strict as assert } from 'node:assert';
import { test, withTempDir } from '../../../../testkit.ts';
import { LEVEL_SECURE, createMetadataReadScope, createPrivateReadScope } from '../../src/types.ts';
import { openRecordedStore } from './sqlite-recorder.ts';
import {
  account,
  chat,
  chunk,
  deps,
  indexVersion,
  message,
  replace,
  vector,
} from './stepback-fixtures.ts';

test('Amendment 30 metadata scope withholds all text and never selects text columns in SQL', async () => {
  await withTempDir('l1-meta-scope-', async (dir) => {
    const { store, reads } = await openRecordedStore(dir, deps);
    try {
      await store.setActiveIndexVersion(indexVersion);
      const owner = await account(store);
      const room = await chat(store, owner.id, 'meta-room');
      const folder = await store.upsertFolder({
        account_id: owner.id,
        external_id: 'meta-fld',
        name: 'Meta Folder',
      });
      const privBody = 'METASCOPE_SHARED Private body 🚀 text';
      const secBody = 'METASCOPE_SHARED Secure body 𝄞 text';
      const privMsg = await message(store, owner.id, privBody, {
        conversation_id: room.id,
        title: 'Meta Private Title',
        folder_ids: [folder.id],
      });
      const secMsg = await message(store, owner.id, secBody, {
        conversation_id: room.id,
        title: 'Meta Secure Title',
        reply_to_external_ids: [privMsg.input.external_id],
      });
      await store.upsertOwnerRule({
        target_kind: 'item',
        target_id: secMsg.item_id,
        rule_kind: 'tier',
        tier: LEVEL_SECURE,
        source_origin: 'dashboard',
      });
      assert.equal(
        (
          await replace(store, privMsg, {
            ...chunk('ch-meta-priv', privBody),
            heading: 'Private Heading Canary',
            embedding: new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength),
            embedding_dim: vector.length,
          })
        ).applied,
        true,
      );
      assert.equal(
        (
          await replace(store, secMsg, {
            ...chunk('ch-meta-sec', secBody),
            heading: 'Secure Heading Canary',
            embedding: new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength),
            embedding_dim: vector.length,
          })
        ).applied,
        true,
      );

      const meta = createMetadataReadScope('meta-test');
      const priv = createPrivateReadScope('priv-test');

      reads.length = 0;
      const metaItem = await store.getItem(meta, privMsg.item_id);
      const metaItems = await store.getItems(meta, [privMsg.item_id, secMsg.item_id]);
      const metaList = await store.listItems(meta, { limit: 10 });
      const metaWin = await store.getConversationWindow(meta, room.id, 10);
      const metaChunks = await store.getChunksForItem(meta, privMsg.item_id, { limit: 10 });
      const metaFts = await store.searchFts(meta, { query: 'METASCOPE_SHARED', limit: 10 });
      const metaVec = await store.searchVectors(meta, { vector, limit: 10 });
      const metaEdges = await store.getReplyEdges(meta, [privMsg.item_id, secMsg.item_id], 5);
      const metaReads = reads.slice();

      for (const read of metaReads) {
        assert.ok(
          !/\bi\.body_text\b|\bc\.text\b|\bc\.heading\b/.test(read.sql),
          `metadata-scope SQL referenced a text column: ${read.sql}`,
        );
      }

      const privItem = await store.getItem(priv, privMsg.item_id);
      const privList = await store.listItems(priv, { limit: 10 });
      const privFts = await store.searchFts(priv, { query: 'METASCOPE_SHARED', limit: 10 });
      const privVec = await store.searchVectors(priv, { vector, limit: 10 });
      const privEdges = await store.getReplyEdges(priv, [privMsg.item_id, secMsg.item_id], 5);

      assert.equal(metaItem?.content_withheld, true);
      assert.equal(metaItem?.body_text, null);
      assert.equal(metaItem?.body_chars, privMsg.input.body_text!.length);
      assert.deepEqual(metaItem, { ...privItem!, body_text: null, content_withheld: true });
      assert.equal(metaItems.length, 2);
      assert.ok(metaItems.every((it) => it.content_withheld && it.body_text === null));
      assert.equal(metaList.omitted_secure_count, privList.omitted_secure_count);
      assert.equal(metaList.total_matching, privList.total_matching);
      assert.equal(metaWin.length, 2);
      assert.ok(metaWin.every((it) => it.content_withheld && it.body_text === null));
      assert.deepEqual(metaChunks, []);
      assert.deepEqual(
        metaFts.hits,
        privFts.hits.map((h) => ({ ...h, heading: null, snippet: null, content_withheld: true })),
      );
      assert.deepEqual(
        metaVec.hits,
        privVec.hits.map((h) => ({ ...h, heading: null, snippet: null, content_withheld: true })),
      );
      assert.deepEqual(
        metaEdges,
        privEdges.map((e) => ({ ...e, content_withheld: true })),
      );
    } finally {
      await store.close();
    }
  });
});
