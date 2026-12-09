// Holds L1 fix 1 §1.2 and §1b.4: the Store has only frozen methods and failed writes roll back both indexes.
import { strict as assert } from 'node:assert';
import { test, withTempDir } from '../../../../testkit.ts';
import { createScriptedSecretScreen } from '../../conformance/store.ts';
import type { Store, UpsertChunkInput } from '../../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../../src/limits.ts';
import { openStore } from '../../src/store/index.ts';
import { LEVEL_SECURE, createElevatedReadScope } from '../../src/types.ts';

// Frozen Store surface. The conformance helper is not present at this revision.
const storeMethods = {
  close: true,
  settleJournal: true,
  upsertItem: true,
  recordJudgeVerdict: true,
  recordExtractResult: true,
  importSettledItem: true,
  replaceChunks: true,
  rescreenItem: true,
  getItem: true,
  getItems: true,
  listItems: true,
  listConversations: true,
  listFolders: true,
  countItems: true,
  getConversationWindow: true,
  getChunksForItem: true,
  searchFts: true,
  searchTitles: true,
  countSearchMatches: true,
  searchVectors: true,
  searchNames: true,
  getReplyEdges: true,
  getItemAttachments: true,
  getCoverageStats: true,
  upsertAccount: true,
  getAccount: true,
  listAccounts: true,
  updateAccountHealth: true,
  upsertConversation: true,
  upsertFolder: true,
  upsertPerson: true,
  upsertIdentity: true,
  findIdentity: true,
  joinPeople: true,
  getPersonWithIdentities: true,
  findPeopleByQuery: true,
  ensureOwnerPerson: true,
  addPeopleExclusion: true,
  listPeopleExclusions: true,
  applyOwnerRuleChange: true,
  checkOwnerRuleChange: true,
  upsertOwnerRule: true,
  deleteOwnerRule: true,
  undoOwnerRuleChange: true,
  listOwnerRules: true,
  getActiveIndexVersion: true,
  setActiveIndexVersion: true,
  nextPendingWork: true,
  recordWorkFailure: true,
  clearWorkFailure: true,
  listWorkFailures: true,
  recordChange: true,
  getChange: true,
  getLatestUndoableChange: true,
  markChangeUndone: true,
  listChanges: true,
  recordSpending: true,
  getDailySpending: true,
  listSpending: true,
} satisfies Record<keyof Store, true>;

test('the Store exposes exactly the frozen Store methods', async () => {
  await withTempDir('l1-store-surface-', async (dir) => {
    const store = await openStore(dir, {
      secretScreen: createScriptedSecretScreen(),
      limits: DEFAULT_LIMITS,
    });
    try {
      assert.deepEqual(Object.getOwnPropertySymbols(store), []);
      assert.deepEqual(Object.getOwnPropertyNames(store).sort(), Object.keys(storeMethods).sort());
      for (const key of Object.keys(storeMethods)) {
        const descriptor = Object.getOwnPropertyDescriptor(store, key);
        assert.equal(typeof descriptor?.value, 'function', key);
      }
      const prototype = Object.getPrototypeOf(store);
      assert.ok(
        prototype === Object.prototype || prototype === null,
        'additional prototype surface',
      );
    } finally {
      await store.close();
    }
  });
});

test('a chunk insert failure rolls back FTS and vector search to their pre-write state', async () => {
  await withTempDir('l1-replace-rollback-', async (dir) => {
    const store = await openStore(dir, {
      secretScreen: createScriptedSecretScreen(),
      limits: DEFAULT_LIMITS,
    });
    try {
      const account = await store.upsertAccount({
        source: 'synthetic',
        external_account_id: 'rollback',
        display_name: 'Synthetic account',
      });
      const scope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'rollback',
        reason: 'verify synthetic indexes',
      });
      const indexVersion = 'rollback-v1';
      await store.setActiveIndexVersion(indexVersion);
      const originalVector = new Float32Array([1, 0]);
      const replacementVector = new Float32Array([0, 1]);
      const makeChunk = (
        id: string,
        text: string,
        vector: Float32Array,
        index = 0,
      ): UpsertChunkInput => ({
        id,
        text,
        chunk_index: index,
        start_char: 0,
        end_char: text.length,
        text_hash: `hash-${id}`,
        index_version: indexVersion,
        embedding: new Uint8Array(vector.buffer),
        embedding_dim: vector.length,
      });
      const original = makeChunk('original-chunk', 'originalcanary', originalVector);
      const collision = makeChunk('occupied-chunk', 'othercanary', replacementVector);
      const write = (externalId: string, chunk: UpsertChunkInput) =>
        store.upsertItem({
          account_id: account.id,
          source: 'synthetic',
          external_id: externalId,
          media_kind: 'text',
          body_text: 'Synthetic body long enough for every test chunk',
          body_hash: `hash-${externalId}`,
          extract_status: 'ready',
          chunks: [chunk],
        });
      const target = await write('target', original);
      await write('other', collision);

      const search = async () => {
        return {
          originalFts: (await store.searchFts(scope, { query: original.text, limit: 5 })).hits,
          replacementFts: (await store.searchFts(scope, { query: 'replacementcanary', limit: 5 }))
            .hits,
          originalVectors: (
            await store.searchVectors(scope, {
              vector: originalVector,
              limit: 5,
            })
          ).hits,
          replacementVectors: (
            await store.searchVectors(scope, {
              vector: replacementVector,
              limit: 5,
            })
          ).hits,
        };
      };
      const before = await search();
      assert.equal(before.originalFts[0]?.chunk_id, original.id);
      assert.deepEqual(before.replacementFts, []);
      assert.equal(before.originalVectors[0]?.chunk_id, original.id);
      assert.equal(before.replacementVectors[0]?.chunk_id, collision.id);

      // Both replacements have valid offsets and distinct IDs. The second collides with
      // another item's chunk after the first insert and the deletion of the original.
      await assert.rejects(
        store.replaceChunks({
          item_id: target.item_id,
          expected_body_hash: 'hash-target',
          chunks: [
            makeChunk('replacement-chunk', 'replacementcanary', replacementVector),
            makeChunk(collision.id!, 'collisioncanary', replacementVector, 1),
          ],
        }),
        /unique|constraint/i,
      );
      assert.deepEqual(await search(), before);
    } finally {
      await store.close();
    }
  });
});
