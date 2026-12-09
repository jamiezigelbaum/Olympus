// Store walls conformance cases (L0 Amendment 9, items 10-12):
// - Item 10: no ghost vector after chunk deletion
// - Item 11: atomic owner rule change + undo row and undoOwnerRuleChange
// - Item 12: store module namespace value-export guard (exact `openStore` only)

import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import type { Store } from '../src/contracts/store.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
} from '../src/types.ts';
import { makeEmbeddedChunk } from './store-isolation.ts';
import type { StoreFactory, StoreFactoryOptions } from './store.ts';
import { allOwnerRules } from './owner-rules-pages.ts';

export interface StoreWallsHelpers {
  readonly makeStore: StoreFactory;
  readonly makeOptions: () => StoreFactoryOptions;
  readonly seedAccount: (store: Store) => Promise<string>;
  readonly settlePrivateViaJudge: (store: Store, itemId: string, bodyHash: string) => Promise<void>;
}

/**
 * Checks a store module namespace (`import * as storeModule from '.../store/index.ts'`) and
 * returns any issues unless its runtime value exports are strictly `openStore` (a function).
 */
export function collectStoreModuleExportIssues(
  storeModule: unknown,
  label = 'StoreModule',
): readonly string[] {
  if (typeof storeModule !== 'object' || storeModule === null) {
    const got = storeModule === null ? 'null' : typeof storeModule;
    return [`${label}: expected module namespace object, got ${got}`];
  }
  const issues: string[] = [];
  const names = Object.getOwnPropertyNames(storeModule);
  for (const name of names) {
    if (name !== 'openStore') {
      issues.push(`${label}: unexpected value export "${name}" (only "openStore" is allowed)`);
    }
  }
  if (!names.includes('openStore')) {
    issues.push(`${label}: missing required value export "openStore"`);
  } else if (typeof (storeModule as Record<string, unknown>)['openStore'] !== 'function') {
    const got = typeof (storeModule as Record<string, unknown>)['openStore'];
    issues.push(`${label}: value export "openStore" must be a function (got ${got})`);
  }
  for (const sym of Object.getOwnPropertySymbols(storeModule)) {
    if (sym !== Symbol.toStringTag) {
      issues.push(`${label}: unexpected symbol export ${String(sym)}`);
    }
  }
  return issues;
}

/**
 * Conformance check (L0 Amendment 9, item 12): fails unless `storeModule`'s value exports are
 * exactly `openStore`.
 */
export function assertStoreModuleExports(
  storeModule: Readonly<Record<string, unknown>>,
  label = 'StoreModule',
): void {
  const issues = collectStoreModuleExportIssues(storeModule, label);
  expect(issues).toEqual([]);
}

/**
 * Registers a conformance test checking that `storeModule` exports strictly `openStore`.
 */
export function runStoreExportsConformance(
  storeModule: Readonly<Record<string, unknown>>,
  label = 'Store',
): void {
  describe(`${label} module exports conformance`, () => {
    test('A9/12: store module namespace exports strictly openStore', () => {
      assertStoreModuleExports(storeModule, label);
    });
  });
}

export function registerStoreWallsConformance(helpers: StoreWallsHelpers): void {
  const { makeStore, makeOptions, seedAccount, settlePrivateViaJudge } = helpers;

  test(
    'A9/10: no ghost vector — after a chunk is deleted, no later write can make its id' +
      ' appear in searchVectors',
    async () => {
      await withTempDir('olympus-store-a9-ghost-vec-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          await store.setActiveIndexVersion('v1');
          const accountId = await seedAccount(store);
          const privateScope = createPrivateReadScope('conformance-10-priv');
          const elevatedScope = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'conformance-10-sec',
            reason: 'verify deleted chunk id never reappears as ghost vector',
          });
          const baseTs = Date.UTC(2026, 4, 6, 10, 0);

          const survivor = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-10-survivor',
            media_kind: 'text',
            body_text: 'Survivor item for ghost vector test',
            body_hash: 'h-10-survivor',
            saved_at: baseTs,
            extract_status: 'ready',
            chunks: [
              makeEmbeddedChunk({
                id: 'ch-10-survivor',
                chunk_index: 0,
                text: 'Survivor item for ghost vector test',
                text_hash: 'ch-hash-10-survivor',
                vector: [0, 1, 0, 0],
              }),
            ],
          });
          await settlePrivateViaJudge(store, survivor.item_id, 'h-10-survivor');

          const target = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-10-target',
            media_kind: 'text',
            body_text: 'Target body v1',
            body_hash: 'h-10-target-v1',
            saved_at: baseTs + 1000,
            extract_status: 'ready',
            chunks: [
              makeEmbeddedChunk({
                id: 'ch-10-ghost-v1',
                chunk_index: 0,
                text: 'Target body v1',
                text_hash: 'ch-hash-10-v1',
                vector: [1, 0, 0, 0],
              }),
            ],
          });
          await settlePrivateViaJudge(store, target.item_id, 'h-10-target-v1');

          const beforeVec = await store.searchVectors(privateScope, {
            vector: new Float32Array([1, 0, 0, 0]),
            limit: 10,
          });
          expect(beforeVec.hits.some((h) => h.chunk_id === 'ch-10-ghost-v1')).toBe(true);

          // 1. Body update deletes ch-10-ghost-v1; stale replaceChunks tries to re-add it.
          await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-10-target',
            media_kind: 'text',
            body_text: 'Target body v2',
            body_hash: 'h-10-target-v2',
            saved_at: baseTs + 1000,
            extract_status: 'ready',
            chunks: [
              makeEmbeddedChunk({
                id: 'ch-10-ghost-v2',
                chunk_index: 0,
                text: 'Target body v2',
                text_hash: 'ch-hash-10-v2',
                vector: [0, 0, 1, 0],
              }),
            ],
          });
          await settlePrivateViaJudge(store, target.item_id, 'h-10-target-v2');

          const staleReplay = await store.replaceChunks({
            item_id: target.item_id,
            expected_body_hash: 'h-10-target-v1',
            chunks: [
              makeEmbeddedChunk({
                id: 'ch-10-ghost-v1',
                chunk_index: 0,
                text: 'Target body v1',
                text_hash: 'ch-hash-10-v1',
                vector: [1, 0, 0, 0],
              }),
            ],
          });
          expect(staleReplay.applied).toBe(false);
          expect(staleReplay.reason).toBe('stale_body');

          // 2. Delete target item (deleting ch-10-ghost-v2); later replaceChunks tries to write it.
          await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-10-target',
            media_kind: 'text',
            body_text: 'Target body v2',
            body_hash: 'h-10-target-v2',
            saved_at: baseTs + 1000,
            status: 'deleted',
            deleted_at: baseTs + 2000,
            extract_status: 'ready',
          });

          const deletedReplay = await store.replaceChunks({
            item_id: target.item_id,
            expected_body_hash: 'h-10-target-v2',
            chunks: [
              makeEmbeddedChunk({
                id: 'ch-10-ghost-v2',
                chunk_index: 0,
                text: 'Target body v2',
                text_hash: 'ch-hash-10-v2',
                vector: [0, 0, 1, 0],
              }),
            ],
          });
          expect(deletedReplay.applied).toBe(false);

          // 3. Another unrelated write afterwards must not resurrect deleted chunk ids.
          const bystander = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-10-bystander',
            media_kind: 'text',
            body_text: 'Bystander note',
            body_hash: 'h-10-bystander',
            saved_at: baseTs + 3000,
            extract_status: 'ready',
            chunks: [
              makeEmbeddedChunk({
                id: 'ch-10-bystander',
                chunk_index: 0,
                text: 'Bystander note',
                text_hash: 'ch-hash-10-bystander',
                vector: [0, 0, 0, 1],
              }),
            ],
          });
          await settlePrivateViaJudge(store, bystander.item_id, 'h-10-bystander');

          for (const scope of [privateScope, elevatedScope]) {
            for (const qv of [new Float32Array([1, 0, 0, 0]), new Float32Array([0, 0, 1, 0])]) {
              const vecRes = await store.searchVectors(scope, { vector: qv, limit: 10 });
              const ghost = vecRes.hits.some(
                (h) => h.chunk_id === 'ch-10-ghost-v1' || h.chunk_id === 'ch-10-ghost-v2',
              );
              expect(ghost).toBe(false);
            }
            const survVec = await store.searchVectors(scope, {
              vector: new Float32Array([0, 1, 0, 0]),
              limit: 10,
            });
            expect(survVec.hits.some((h) => h.chunk_id === 'ch-10-survivor')).toBe(true);
          }
        } finally {
          await store.close();
        }
      });
    },
  );

  test(
    'A9/11: rule written with change records undo row atomically; undoOwnerRuleChange' +
      ' restores level once',
    async () => {
      await withTempDir('olympus-store-a9-rule-undo-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const privateScope = createPrivateReadScope('conformance-11-priv');
          const folder = await store.upsertFolder({
            account_id: accountId,
            external_id: 'fld-a9-undo',
            grouping_kind: 'folder',
            name: 'Undo Folder',
          });
          const item = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-11-item',
            media_kind: 'document',
            title: 'Undo Target',
            body_text: 'Private content before rule',
            body_hash: 'h-11-item',
            saved_at: Date.UTC(2026, 4, 7),
            extract_status: 'ready',
            folder_ids: [folder.id],
          });
          await settlePrivateViaJudge(store, item.item_id, 'h-11-item');

          // 1. Upsert rule with `change`: writes rule + one change row + raises item atomically.
          const upsertRes = await store.upsertOwnerRule({
            target_kind: 'folder',
            target_id: folder.id,
            rule_kind: 'tier',
            tier: LEVEL_SECURE,
            source_origin: 'dashboard',
            change: { actor: 'owner_dashboard', op: 'set_folder_tier' },
          });
          expect(upsertRes.affected_item_count).toBeGreaterThanOrEqual(1);
          expect(typeof upsertRes.change_id).toBe('string');
          expect(upsertRes.change_id!.length).toBeGreaterThan(0);

          const rulesAfterUpsert = await allOwnerRules(store, {
            target_kind: 'folder',
            target_id: folder.id,
          });
          expect(rulesAfterUpsert).toHaveLength(1);
          const changeRow = await store.getChange(upsertRes.change_id!);
          expect(changeRow).not.toBeNull();
          expect(changeRow!.actor).toBe('owner_dashboard');
          expect(changeRow!.op).toBe('set_folder_tier');
          expect(changeRow!.undone_at).toBeNull();
          expect(await store.listChanges()).toHaveLength(1);

          const raisedItem = await store.getItem(privateScope, item.item_id);
          expect(raisedItem?.tier).toBe(LEVEL_SECURE);
          expect(raisedItem?.content_withheld).toBe(true);

          // 2. First undo restores earlier level, removes rule, and marks change row undone.
          const undoAt = Date.UTC(2026, 4, 7, 12, 0);
          const undo1 = await store.undoOwnerRuleChange(upsertRes.change_id!, undoAt);
          expect(undo1.undone).toBe(true);
          expect(undo1.affected_item_count).toBeGreaterThanOrEqual(1);

          expect(
            await allOwnerRules(store, { target_kind: 'folder', target_id: folder.id }),
          ).toHaveLength(0);
          const restoredItem = await store.getItem(privateScope, item.item_id);
          expect(restoredItem?.tier).toBe(LEVEL_PRIVATE);
          expect(restoredItem?.content_withheld).toBe(false);
          expect(restoredItem?.body_text).toBe('Private content before rule');
          expect((await store.getChange(upsertRes.change_id!))?.undone_at).toBe(undoAt);

          // 3. Second undo of the same row returns undone: false.
          const undo2 = await store.undoOwnerRuleChange(upsertRes.change_id!, undoAt + 1000);
          expect(undo2.undone).toBe(false);
          expect(undo2.affected_item_count).toBe(0);

          // 4. Delete rule with `change`, then undo restores the rule and raises item back.
          const reAdded = await store.upsertOwnerRule({
            target_kind: 'folder',
            target_id: folder.id,
            rule_kind: 'tier',
            tier: LEVEL_SECURE,
            source_origin: 'dashboard',
          });
          const delRes = await store.deleteOwnerRule(reAdded.rule.id, {
            actor: 'owner_cli',
            op: 'delete_folder_tier',
          });
          expect(delRes.deleted).toBe(true);
          expect(delRes.affected_item_count).toBeGreaterThanOrEqual(1);
          expect(typeof delRes.change_id).toBe('string');
          expect((await store.getItem(privateScope, item.item_id))?.tier).toBe(LEVEL_PRIVATE);

          const undoDelAt = undoAt + 2000;
          const undoDel1 = await store.undoOwnerRuleChange(delRes.change_id!, undoDelAt);
          expect(undoDel1.undone).toBe(true);
          expect(undoDel1.affected_item_count).toBeGreaterThanOrEqual(1);
          expect((await store.getItem(privateScope, item.item_id))?.tier).toBe(LEVEL_SECURE);
          expect((await store.getChange(delRes.change_id!))?.undone_at).toBe(undoDelAt);

          const undoDel2 = await store.undoOwnerRuleChange(delRes.change_id!, undoDelAt + 1000);
          expect(undoDel2.undone).toBe(false);
          expect(undoDel2.affected_item_count).toBe(0);
        } finally {
          await store.close();
        }
      });
    },
  );
}
