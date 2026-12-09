import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import type { Store, UpsertItemInput } from '../../src/contracts/store.ts';
import { openDatabase } from '../../src/store/driver.ts';
import { LEVEL_SECURE } from '../../src/types.ts';
import { account, chat, chunk, deps, high, message, storeTest } from './stepback-fixtures.ts';

async function related(store: Store, accountId: string, label: string) {
  const parent = await message(store, accountId, `parent-${label}`);
  const room = await chat(store, accountId, `room-${label}`);
  const folder = await store.upsertFolder({
    account_id: accountId,
    external_id: label,
    name: label,
  });
  const person = await store.upsertPerson({ display_name: label });
  const sender = await store.upsertIdentity({
    person_id: person.id,
    kind: 'handle',
    value_norm: label,
    source: 'synthetic',
    link_reason: 'synthetic fixture',
  });
  return { parent, room, folder, person, sender };
}

storeTest(
  'an edit supplies every input field and preserves all non-text state',
  async (store, dir) => {
    const owner = await account(store);
    const old = await related(store, owner.id, 'original');
    const next = await related(store, owner.id, 'replacement');
    const original = {
      account_id: owner.id,
      source: 'synthetic',
      part: 'fixture-part',
      external_id: 'edit-target',
      parent_item_id: old.parent.item_id,
      conversation_id: old.room.id,
      media_kind: 'text',
      message_kind: 'message',
      title: 'Original title',
      sender_identity_id: old.sender.id,
      is_from_me: true,
      forwarded_from: 'Original forwarder',
      quoted_author: 'Original quoted author',
      canonical_url: 'https://original.invalid/',
      body_text: 'originalbodyfixture',
      body_hash: 'original-body-hash',
      authored_at: 100,
      saved_at: 200,
      saved_at_estimated: true,
      status: 'live',
      superseded_by: null,
      deleted_at: null,
      extract_status: 'ready',
      extract_partial: true,
      extract_model: 'original-extractor',
      extract_error: 'Original extract note',
      metadata_json: '{"fixture":"original"}',
      folder_ids: [old.folder.id],
      people: [{ person_id: old.person.id, role: 'sender' }],
      reply_to_external_ids: [old.parent.input.external_id],
      chunks: [chunk('original-chunk', 'originalbodyfixture')],
      original: null,
    } satisfies Required<UpsertItemInput>;
    const edit = {
      account_id: original.account_id,
      source: original.source,
      part: original.part,
      external_id: original.external_id,
      parent_item_id: next.parent.item_id,
      conversation_id: next.room.id,
      media_kind: 'document',
      message_kind: 'edit',
      title: 'Replacement title',
      sender_identity_id: next.sender.id,
      is_from_me: false,
      forwarded_from: 'Replacement forwarder',
      quoted_author: 'Replacement quoted author',
      canonical_url: 'https://replacement.invalid/',
      body_text: 'editedbodyfixture',
      body_hash: 'edited-body-hash',
      authored_at: 300,
      saved_at: 400,
      saved_at_estimated: false,
      status: 'superseded',
      superseded_by: next.parent.item_id,
      deleted_at: 500,
      extract_status: 'failed',
      extract_partial: false,
      extract_model: 'replacement-extractor',
      extract_error: 'Replacement extract note',
      metadata_json: '{"fixture":"replacement"}',
      folder_ids: [next.folder.id],
      people: [{ person_id: next.person.id, role: 'recipient' }],
      reply_to_external_ids: [next.parent.input.external_id],
      chunks: [chunk('input-chunk', 'editedbodyfixture')],
      original: null,
    } satisfies Required<UpsertItemInput>;
    // Keep the item address and its lack of an original fixed for this text edit.
    const unchanged = new Set<keyof UpsertItemInput>([
      'account_id',
      'source',
      'part',
      'external_id',
      'original',
    ]);
    for (const key of Object.keys(edit) as (keyof UpsertItemInput)[]) {
      if (unchanged.has(key)) {
        assert.deepEqual(edit[key], original[key], key);
      } else {
        assert.notDeepEqual(edit[key], original[key], key);
      }
    }

    const item = await store.upsertItem(original);
    assert.equal(
      (
        await store.recordJudgeVerdict({
          item_id: item.item_id,
          judged_hash: original.body_hash,
          level: LEVEL_SECURE,
          judge_version: 'fixture-judge',
          model: 'synthetic',
        })
      ).applied,
      true,
    );
    await message(store, owner.id, 'attachment', { parent_item_id: item.item_id });
    const db = await openDatabase(join(dir, 'olympus.db'), { ...deps, readonly: true });
    try {
      const row = () => db.prepare('SELECT * FROM items WHERE id = ?').get(item.item_id)!;
      const relations = () => ({
        folders: db
          .prepare('SELECT * FROM item_folders WHERE item_id = ? ORDER BY folder_id')
          .all(100, item.item_id),
        people: db
          .prepare('SELECT * FROM item_people WHERE item_id = ? ORDER BY person_id, role')
          .all(100, item.item_id),
        replies: db
          .prepare('SELECT * FROM edges WHERE src_id = ? ORDER BY dst_external_id')
          .all(100, item.item_id),
        children: db
          .prepare('SELECT * FROM items WHERE parent_item_id = ? ORDER BY id')
          .all(100, item.item_id),
      });
      const before = row();
      const beforeRelations = relations();
      assert.deepEqual(
        (await store.getChunksForItem(high, item.item_id, { limit: 20 })).map(({ id }) => id),
        ['original-chunk'],
      );

      const start = Date.now();
      const receipt = await store.upsertItem(edit);
      const end = Date.now();
      assert.equal(receipt.item_id, item.item_id);
      assert.equal(receipt.created, false);
      const after = row();
      const { edited_at, ...metadata } = JSON.parse(String(after.metadata_json));
      assert.ok(edited_at >= start && edited_at <= end);
      assert.deepEqual(metadata, JSON.parse(original.metadata_json));
      assert.deepEqual(after, {
        ...before,
        body_text: edit.body_text,
        body_chars: edit.body_text.length,
        body_hash: edit.body_hash,
        metadata_json: after.metadata_json,
        updated_at: edited_at,
        screened_hash: edit.body_hash,
        tier: LEVEL_SECURE,
        tier_source: 'pending',
        tier_model: null,
        judge_version: null,
        judged_hash: null,
        judged_at: null,
      });
      assert.deepEqual(relations(), beforeRelations);
      assert.equal(receipt.chunks_replaced, true);
      const stored = await store.getChunksForItem(high, item.item_id, { limit: 20 });
      assert.deepEqual(
        stored.map(({ created_at, ...data }) => data),
        edit.chunks.map((data) => ({
          ...data,
          item_id: item.item_id,
          last_item_id: null,
          media_path: null,
          media_sha256: null,
          embedding: null,
          embedding_model: null,
        })),
      );
    } finally {
      db.close();
    }
  },
);
