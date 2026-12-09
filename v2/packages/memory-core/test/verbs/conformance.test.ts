// Runs L0's frozen `runVerbsConformance` suite against `createVerbs` on a real SQLite Store
// opened via `openStore` with a fixed-answer fake `ModelRouter` (no live models).

import { runVerbsConformance } from '../../conformance/verbs.ts';
import { openStore } from '../../src/store/index.ts';
import { LEVEL_PRIVATE } from '../../src/types.ts';
import { createVerbs } from '../../src/verbs/index.ts';
import {
  createFakeModelRouter,
  float32ToBytes,
  makeVector,
  openTestStore,
  settlePrivate,
} from './helpers.ts';

runVerbsConformance(async (dir) => {
  const { store, limits } = await openTestStore(dir);
  const fakeModels = createFakeModelRouter({
    enableEmbed: true,
    enableRerank: false,
    embedVectorFor: (text) => (text.includes('SEC_CANARY') ? makeVector(2) : makeVector(1)),
  });

  const sourceId = 'synthetic-source';
  const account = await store.upsertAccount({
    source: sourceId,
    external_account_id: 'acct-conf-1',
    display_name: 'Synthetic Account',
  });
  const conv = await store.upsertConversation({
    account_id: account.id,
    external_id: 'conv-conf-1',
    kind: 'group',
    title: 'Project Atlas',
  });
  const alice = await store.upsertPerson({ display_name: 'Alice Vance', is_exchanged: true });
  const aliceId = await store.upsertIdentity({
    person_id: alice.id,
    kind: 'handle',
    value_norm: '@alice_v',
    display_name: 'Alice Vance',
    name_source: 'contact',
    link_reason: 'self',
    source: sourceId,
  });

  // Folders for Amendment 14 conformance: parent + child (5 items, 2 videos) + names_only folder.
  const videoParent = await store.upsertFolder({
    account_id: account.id,
    external_id: 'fld-parent-media',
    grouping_kind: 'folder',
    name: 'Media Root',
    path: '/Media Root',
  });
  const videoChild = await store.upsertFolder({
    account_id: account.id,
    external_id: 'fld-child-clips',
    grouping_kind: 'folder',
    name: 'Field Clips',
    parent_folder_id: videoParent.id,
    path: '/Media Root/Field Clips',
  });
  const namesOnlyFolder = await store.upsertFolder({
    account_id: account.id,
    external_id: 'fld-cold-archive',
    grouping_kind: 'folder',
    name: 'Cold Archive',
    path: '/Cold Archive',
    sync_mode: 'names_only',
  });
  await store.upsertOwnerRule({
    target_kind: 'folder',
    target_id: namesOnlyFolder.id,
    rule_kind: 'tier',
    tier: LEVEL_PRIVATE,
    source_origin: 'dashboard',
  });

  // Seed Private and Secure items in the same conversation.
  const privateCanary = 'PRIV_CANARY_ALPHA_771';
  const privateBody = `${privateCanary} discussed the schedule for next week in detail.`;
  const privHash = 'hash-priv-conf-1';
  const privUp = await store.upsertItem({
    account_id: account.id,
    source: sourceId,
    external_id: 'item-priv-1',
    conversation_id: conv.id,
    media_kind: 'text',
    title: 'Schedule Note',
    sender_identity_id: aliceId.id,
    body_text: privateBody,
    body_hash: privHash,
    authored_at: Date.UTC(2026, 5, 1, 10, 0),
    saved_at: Date.UTC(2026, 5, 1, 10, 0),
    extract_status: 'ready',
    folder_ids: [videoChild.id],
    chunks: [
      {
        chunk_index: 0,
        start_char: 0,
        end_char: privateBody.length,
        heading: 'Schedule',
        text: privateBody,
        text_hash: privHash,
        embedding: float32ToBytes(makeVector(1)),
        embedding_model: 'fake-embed-model',
        embedding_dim: 4,
        index_version: 'v1',
      },
    ],
  });
  await settlePrivate(store, privUp.item_id, privHash);

  const secureCanary = 'SEC_CANARY_OMEGA_994';
  const secureBody = `${secureCanary} contains restricted contract figures.`;
  const secHash = 'hash-sec-conf-1';
  const secUp = await store.upsertItem({
    account_id: account.id,
    source: sourceId,
    external_id: 'item-sec-1',
    conversation_id: conv.id,
    media_kind: 'text',
    title: 'Contract Draft',
    sender_identity_id: aliceId.id,
    body_text: secureBody,
    body_hash: secHash,
    authored_at: Date.UTC(2026, 5, 1, 10, 5),
    saved_at: Date.UTC(2026, 5, 1, 10, 5),
    extract_status: 'ready',
    chunks: [
      {
        chunk_index: 0,
        start_char: 0,
        end_char: secureBody.length,
        heading: 'Confidential Clauses',
        text: secureBody,
        text_hash: secHash,
        embedding: float32ToBytes(makeVector(2)),
        embedding_model: 'fake-embed-model',
        embedding_dim: 4,
        index_version: 'v1',
      },
    ],
  });
  // secUp stays pending -> tier = LEVEL_SECURE (10)

  // Seed remaining 4 items in videoChild so videoChild holds 5 items total, 2 of them videos.
  const extraKinds = ['video', 'video', 'document', 'document'] as const;
  for (let i = 0; i < extraKinds.length; i += 1) {
    const hash = `hash-child-extra-${i}`;
    const text = `Field clip asset ${i} with notes.`;
    const up = await store.upsertItem({
      account_id: account.id,
      source: sourceId,
      external_id: `item-child-extra-${i}`,
      media_kind: extraKinds[i]!,
      title: `Asset ${i}`,
      body_text: text,
      body_hash: hash,
      authored_at: Date.UTC(2026, 5, 2 + i),
      saved_at: Date.UTC(2026, 5, 2 + i),
      extract_status: 'ready',
      folder_ids: [videoChild.id],
    });
    await settlePrivate(store, up.item_id, hash);
  }

  // Seed names_only file inside Cold Archive.
  const namesOnlyItem = await store.upsertItem({
    account_id: account.id,
    source: sourceId,
    external_id: 'item-names-only-1',
    media_kind: 'video',
    title: 'Keynote_Zephyr_2026.mov',
    body_text: null,
    body_hash: null,
    authored_at: Date.UTC(2026, 5, 10),
    saved_at: Date.UTC(2026, 5, 10),
    extract_status: 'skipped',
    folder_ids: [namesOnlyFolder.id],
  });

  await store.setActiveIndexVersion('v1');
  const verbs = createVerbs({
    store,
    models: fakeModels.router,
    limits,
  });

  return {
    verbs,
    createVerbs,
    // The conformance recorders wrap methods in a proxy. Give them a mutable facade
    // over the real store because openStore freezes its own method properties.
    makeStore: async (root, options) => ({ ...(await openStore(root, options)) }),
    fixture: {
      privateItemId: privUp.item_id,
      privateCanary,
      secureItemId: secUp.item_id,
      secureCanary,
      conversationId: conv.id,
      sourceId,
      secureQuery: secureCanary,
      sampleQuestion: 'Summarize the schedule and contract notes.',
      foldersAndNamesOnly: {
        videoParentFolderId: videoParent.id,
        videoChildFolderId: videoChild.id,
        videoChildFolderName: 'Field Clips',
        namesOnlyFolderId: namesOnlyFolder.id,
        namesOnlyFolderName: 'Cold Archive',
        namesOnlyItemId: namesOnlyItem.item_id,
        namesOnlyTitleWord: 'Zephyr',
        folderFacetQuery: privateCanary,
        expectedFacetFolderName: 'Field Clips',
      },
    },
    getLastAnswerEvidence: fakeModels.getLastAnswerEvidence,
    cleanup: () => store.close(),
  };
}, 'CreateVerbs');
