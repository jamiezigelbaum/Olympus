import { strict as assert } from 'node:assert';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { test, withTempDir } from '../../../../testkit.ts';
import { createScriptedSecretScreen } from '../../conformance/store.ts';
import { accountOriginalPath, mediaCachePath } from '../../src/account-files.ts';
import type { Store } from '../../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../../src/limits.ts';
import { openStore } from '../../src/store/index.ts';
import {
  createElevatedReadScope,
  createMetadataReadScope,
  LEVEL_SECRET,
  LEVEL_SECURE,
  secureUnitKey,
} from '../../src/types.ts';
import {
  archiveSize,
  fixtureDb,
  type Hub,
  makeHub,
  plantFanout,
  smallLimits,
  verifyFanout,
} from './fanout-archive.ts';
import { high, indexVersion, low, vector } from './stepback-fixtures.ts';

const marker = 'wallfoursyntheticpayload';
const tripwire = 'wallfourscreenhit';

function filesWithMarker(root: string, dir = root): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...filesWithMarker(root, path));
    else if (entry.isFile() && readFileSync(path).includes(marker)) {
      found.push(relative(root, path));
    }
  }
  return found.sort();
}

function plantFiles(paths: readonly string[]) {
  for (const dir of new Set(paths.map((path) => dirname(path))))
    mkdirSync(dir, { recursive: true });
  for (const path of paths) writeFileSync(path, marker);
}

const doors: Record<string, (store: Store, hub: Hub) => Promise<unknown>> = {
  upsertItem: (store, { input }) =>
    store.upsertItem({ ...input, body_text: `${marker} ${tripwire}`, body_hash: 'secret-body' }),
  recordExtractResult: (store, { item_id }) =>
    store.recordExtractResult({
      item_id,
      extract_status: 'ready',
      body_text: `${marker} ${tripwire}`,
      body_hash: 'secret-extract',
    }),
  rescreenItem: (store, { item_id }) => store.rescreenItem(item_id),
  'item rule': (store, { item_id }) =>
    store.upsertOwnerRule({
      target_kind: 'item',
      target_id: item_id,
      rule_kind: 'tier',
      source_origin: 'dashboard',
      tier: LEVEL_SECRET,
    }),
  'account rule': (store, { owner }) =>
    store.upsertOwnerRule({
      target_kind: 'account',
      target_id: owner.id,
      rule_kind: 'tier',
      source_origin: 'dashboard',
      tier: LEVEL_SECRET,
    }),
  applyFolderMembers: async (store, { owner, input }) => {
    const secretFolder = await store.upsertFolder({
      account_id: owner.id,
      external_id: 'wall4-secret-folder',
      name: 'Wall 4 Secret Folder',
    });
    await store.upsertOwnerRule({
      target_kind: 'folder',
      target_id: secretFolder.id,
      rule_kind: 'tier',
      source_origin: 'dashboard',
      tier: LEVEL_SECRET,
    });
    return store.applyFolderMembers({
      account_id: owner.id,
      folder_external_id: 'wall4-secret-folder',
      part: 'default',
      listing: 'wall4-listing',
      item_external_ids: [input.external_id],
      last: false,
    });
  },
  removal: (store, { input }) =>
    store.upsertItem({
      account_id: input.account_id,
      source: input.source,
      external_id: input.external_id,
      media_kind: input.media_kind,
      status: 'deleted',
    }),
};

for (const [label, limits] of [
  ['small', smallLimits],
  ['defaults', DEFAULT_LIMITS],
] as const) {
  for (const [door, promote] of Object.entries(doors)) {
    for (const fixture of ['schema fan-out', 'media fan-out']) {
      test(`wall 4 (${label}, ${fixture}): ${door}`, async () => {
        await withTempDir('l1-wall4-', async (dir) => {
          let store = await openStore(dir, {
            limits,
            secretScreen: createScriptedSecretScreen(tripwire),
          });
          try {
            const hub = await makeHub(store, marker);
            const size = archiveSize(limits);
            const db = await fixtureDb(dir, limits);
            let hashes: string[];
            try {
              hashes = plantFanout(db, hub, size, fixture === 'media fan-out');
              if (fixture === 'schema fan-out') verifyFanout(db, { items: hub.item_id }, size);
              db.pragma('wal_checkpoint(TRUNCATE)');
            } finally {
              db.close();
            }
            await store.setActiveIndexVersion(indexVersion);
            plantFiles([
              accountOriginalPath(dir, hub.owner.id, hub.item_id),
              ...hashes.map((hash) => mediaCachePath(dir, hash)),
            ]);
            const before = filesWithMarker(dir);
            assert.ok(before.includes('olympus.db'), 'fixture marker must reach the database');
            assert.equal(
              before.length,
              2 + hashes.length,
              'all planted files must contain the marker',
            );
            assert.equal((await store.getItem(high, hub.item_id))?.body_text, marker);
            assert.ok((await store.searchFts(high, { query: marker, limit: 1 })).hits.length);
            assert.ok((await store.searchVectors(high, { vector, limit: 1 })).hits.length);

            if (door === 'rescreenItem') {
              await store.close();
              store = await openStore(dir, {
                limits,
                secretScreen: createScriptedSecretScreen(marker),
              });
            }
            await promote(store, hub);

            const check = await fixtureDb(dir, limits, true);
            try {
              const row = check
                .prepare('SELECT tier, status, body_text FROM items WHERE id = ?')
                .get<{ tier: number; status: string; body_text: string | null }>(hub.item_id);
              if (door === 'removal') {
                assert.equal(row?.status, 'deleted');
                assert.equal(row?.tier, LEVEL_SECURE);
                assert.equal(row?.body_text, null);
              } else {
                assert.equal(row?.tier, LEVEL_SECRET);
                assert.equal(row?.body_text, null);
              }
            } finally {
              check.close();
            }

            const permittedUnit = secureUnitKey({ id: hub.item_id, conversation_id: hub.room.id });
            const scopes = [low, high, createMetadataReadScope('wall4-metadata')];
            for (const units of [[], [permittedUnit]]) {
              scopes.push(
                createElevatedReadScope({
                  maxLevel: LEVEL_SECURE,
                  callerId: 'wall4-scoped',
                  reason: 'synthetic purge fixture',
                  secureUnits: new Set(units),
                }),
              );
            }
            for (const scope of scopes) {
              const reads = await Promise.all([
                store.getItem(scope, hub.item_id),
                store.getItems(scope, [hub.item_id]),
                store.listItems(scope, { limit: 2 }),
                store.getConversationWindow(scope, hub.room.id, 2),
                store.getChunksForItem(scope, hub.item_id, { limit: 2 }),
                store.getChunksForItem(scope, hub.other.item_id, { limit: 2 }),
                store.getItemAttachments(scope, [hub.item_id]),
                store.searchFts(scope, { query: marker, limit: 2 }),
                store.searchVectors(scope, { vector, limit: 2 }),
                store.searchTitles(scope, { query: marker, limit: 2 }),
                store.searchNames(scope, marker, 2),
                store.getReplyEdges(scope, [hub.item_id], 1),
                store.countSearchMatches(scope, { query: marker }),
              ]);
              assert.ok(
                !JSON.stringify(reads).includes(marker),
                'a scoped read carries the marker',
              );
              const [, , , , , , , fts, vectors] = reads;
              assert.deepEqual(fts.hits, [], 'FTS still finds the marker');
              assert.deepEqual(vectors.hits, [], 'vector search still finds a purged chunk');
            }

            const journal = await store.settleJournal();
            assert.equal(journal.clear_owed_since, null);
            assert.equal(journal.originals_owed, 0);
            const remaining = filesWithMarker(dir);
            assert.equal(
              remaining.length,
              0,
              `settled data still holds the marker in ${remaining.length} files, e.g. ${remaining[0]}`,
            );

            assert.equal(journal.media_owed, 0);
          } finally {
            await store.close();
          }
        });
      });
    }
  }
}
