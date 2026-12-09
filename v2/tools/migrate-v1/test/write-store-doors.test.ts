import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  type ImportSettledItemInput,
  type IdentityKey,
  LEVEL_SECRET,
  type UpsertItemResult,
} from '@olympus/memory-core';
import { createScriptedSecretScreen } from '@olympus/memory-core/conformance/store';
import { openStore } from '@olympus/memory-core/store';
import { V1_TIERS } from '../../../proving-ground/archive/v1-names.ts';
import { plantSettingsCopy } from './settings-writer-fixtures.ts';
import { accountOriginalPath } from '../../../packages/memory-core/src/account-files.ts';
import { test, withTempDir } from '../../../testkit.ts';
import { writeFiles, setFolderMode } from './file-state-fixtures.ts';
import { writeV1Root } from '../../../proving-ground/archive/v1-writer.ts';
import {
  archive,
  digest,
  mapBatches,
  migrationDoor,
  paths,
  successful,
  watchStore,
} from './write-door-fixtures.ts';
import {
  archiveKeys,
  emptyHolds,
  evidenceScope,
  inspectDb,
  inspectImportedItems,
  withEvidenceStore,
} from './write-store-evidence.ts';

const forbiddenWrites = new Set(['upsertItem', 'recordExtractResult', 'recordJudgeVerdict']);
const parentKey = 'gm-e2-parent';
const childKey = parentKey + '#part:1';

test('Store doors: settled import, owner rules and explicit people corrections, with the parent committed first', () =>
  withTempDir('l14-store-', async (dir) => {
    migrationDoor();
    const p = paths(dir);
    await archive(p.root);
    const calls = new Set<string>();
    const lookedUp = new Set<string>();
    const committed = new Map<string, string>();
    const keyOf = (key: IdentityKey) => JSON.stringify([key.kind, key.value_norm, key.source]);
    await successful(p, {
      openStore: watchStore(
        (method, [input]) => {
          calls.add(method);
          assert.ok(!forbiddenWrites.has(method), method);
          if (method === 'findIdentity') lookedUp.add(keyOf(input as IdentityKey));
          if (method === 'upsertIdentity') {
            const key = input as IdentityKey;
            assert.ok(lookedUp.has(keyOf(key)), 'identity must use the keyed Store lookup first');
          }
          if (method !== 'importSettledItem') return;
          const item = input as ImportSettledItemInput;
          if (item.external_id === childKey) {
            assert.ok(committed.has(parentKey), 'attachment arrived before its parent committed');
            assert.equal(item.parent_item_id, committed.get(parentKey));
          }
        },
        (method, [input], result) => {
          if (method === 'importSettledItem') {
            committed.set(
              (input as ImportSettledItemInput).external_id,
              (result as UpsertItemResult).item_id,
            );
          }
        },
      ),
    });
    for (const method of [
      'importSettledItem',
      'upsertOwnerRule',
      'upsertPerson',
      'upsertIdentity',
      'findIdentity',
      'joinPeople',
      'addPeopleExclusion',
    ])
      assert.ok(calls.has(method), method);
    const items = (await inspectDb(p.dataDir)).items;
    const parent = items.find((item) => item.external_id === parentKey);
    const child = items.find((item) => item.external_id === childKey);
    assert.ok(parent && child);
    assert.equal(child.parent_item_id, parent.id);
  }));

test('Each v1 chunk keeps its one item even when another item shares its conversation and date', () =>
  withTempDir('l14-chunk-owner-', async (dir) => {
    migrationDoor();
    const p = paths(dir);
    writeV1Root(p.root);
    const files = [
      { id: 'one.txt', body: 'The orchard has ripe pears.' },
      { id: 'two.txt', body: 'The workshop has spare hinges.' },
    ];
    // v1-archive src/workers/connector-store/local-index.ts:14293 writes one item_pk.
    writeFiles({ ...p, v2DataDir: p.dataDir }, files);
    await successful(p, {
      openStore: watchStore((method, [input]) => {
        if (method !== 'importSettledItem') return;
        for (const chunk of (input as ImportSettledItemInput).chunks ?? []) {
          assert.equal(chunk.members, undefined);
          assert.equal(chunk.last_item_id ?? null, null);
        }
      }),
    });
    const { items, chunks } = await inspectDb(p.dataDir);
    const expected = files.map(({ id, body }) => {
      const item = items.find(({ external_id }) => external_id === id);
      assert.ok(item, id);
      return [item.id, null, body];
    });
    assert.deepEqual(
      chunks.map(({ item_id, last_item_id, text }) => [item_id, last_item_id, text]).sort(),
      expected.sort(),
    );
  }));

test('Originals use placeOriginal after commit, preserve v1 bytes and count missing and Secret files', () =>
  withTempDir('l14-originals-', async (dir) => {
    migrationDoor();
    const p = paths(dir);
    await archive(p.root);
    const original = join(p.root, 'l14-kept-original.txt');
    const missing = join(p.root, 'l14-missing-original.txt');
    const bytes = 'made-up kept original';
    writeFileSync(original, bytes);
    const committed = new Map<string, string>();
    let seenOriginal = false;
    const result = await successful(p, {
      createReader: mapBatches((batch) => ({
        ...batch,
        settlements: batch.settlements.map((settlement) => ({
          ...settlement,
          ...(settlement.external_id === parentKey
            ? { original_path: original }
            : settlement.external_id === childKey
              ? { original_path: missing }
              : settlement.external_id === 'case-secret-1'
                ? { original_path: original }
                : {}),
        })),
      })),
      openStore: watchStore(
        async (method, [input]) => {
          if (method !== 'placeOriginal') return;
          const { item_id } = input as { item_id: string };
          if (item_id !== committed.get(parentKey)) return;
          const row = await withEvidenceStore(p.dataDir, (store) =>
            store.getItem(evidenceScope, item_id),
          );
          assert.ok(row);
          assert.equal(existsSync(accountOriginalPath(p.dataDir, row.account_id, item_id)), false);
        },
        async (method, [input], outcome) => {
          if (method === 'importSettledItem') {
            const item = input as ImportSettledItemInput;
            committed.set(item.external_id, (outcome as UpsertItemResult).item_id);
            if (item.external_id === parentKey) assert.equal(item.original?.kind, 'local');
            if (item.settled_tier === LEVEL_SECRET) assert.equal(item.original ?? null, null);
          }
          if (method !== 'placeOriginal') return;
          const { item_id } = input as { item_id: string };
          if (item_id !== committed.get(parentKey)) return;
          assert.equal(outcome, 'placed');
          const row = await withEvidenceStore(p.dataDir, (store) =>
            store.getItem(evidenceScope, item_id),
          );
          assert.ok(row);
          const destination = accountOriginalPath(p.dataDir, row.account_id, row.id);
          assert.equal(readFileSync(destination, 'utf8'), bytes);
          assert.notEqual(statSync(destination).ino, statSync(original).ino);
          seenOriginal = true;
        },
      ),
    });
    assert.ok(seenOriginal);
    assert.equal(readFileSync(original, 'utf8'), bytes);
    assert.ok(result.counts.originalsCopied > 0);
    assert.ok(result.counts.originalsMissing > 0);
    assert.ok(result.counts.originalsSkippedSecret > 0);
  }));

test('Extract errors stop as closed codes, Secret metadata and hashes are stripped, and removed is deleted', () =>
  withTempDir('l14-errors-', async (dir) => {
    migrationDoor();
    const p = paths(dir);
    const fixtures = { root: p.root, workDir: p.workDir, v2DataDir: p.dataDir };
    const secret = 'fixture confidential document title and body';
    const rawError = 'made-up extraction error containing /fixture/private/location';
    writeFiles(fixtures, [
      { id: 'secret-keys', secret: true, body: secret },
      { id: 'removed-file', deleted: true, body: 'former file' },
      { id: 'failed-file', failedExtract: true },
      { id: 'name-only', namesOnly: true },
    ]);
    setFolderMode(fixtures);
    const captured: unknown[] = [];
    const result = await successful(p, {
      createReader: mapBatches((batch) => ({
        ...batch,
        batch: {
          ...batch.batch,
          items: batch.batch.items.map((item) =>
            item.external_id === 'secret-keys'
              ? {
                  ...item,
                  title: secret,
                  body_text: secret,
                  metadata: { fixture: secret },
                  body_hash: digest(Buffer.from(secret)),
                }
              : item,
          ),
        },
        settlements: batch.settlements.map((s) =>
          s.external_id === 'failed-file' ? { ...s, extract_error: rawError } : s,
        ),
      })),
      onParityRow: (row) => captured.push(row),
      openStore: watchStore((method, [input]) => {
        if (method !== 'importSettledItem') return;
        captured.push(input);
        const item = input as ImportSettledItemInput;
        if (item.external_id !== 'secret-keys') return;
        assert.equal(item.body_text ?? null, null);
        assert.equal(item.title ?? null, null);
        assert.equal(item.body_hash ?? null, null);
        assert.deepEqual(JSON.parse(item.metadata_json ?? '{}'), {});
      }),
    });
    const data = await inspectDb(p.dataDir);
    const find = (id: string) => {
      const row = data.items.find((item) => item.external_id === id);
      assert.ok(row, id);
      return row;
    };
    const ended = await withEvidenceStore(p.dataDir, async (store) => {
      const keys = await archiveKeys(store, p);
      return inspectImportedItems(
        store,
        ['secret-keys', 'removed-file'].map((externalId) => {
          const key = keys.find(({ external_id }) => external_id === externalId);
          assert.ok(key?.account_id, externalId);
          const { account_id, source, part, external_id } = key;
          return { account_id, source, part, external_id };
        }),
      );
    });
    const [tombstone, removed] = ended;
    assert.ok(tombstone);
    assert.equal(tombstone.tier, LEVEL_SECRET);
    assert.deepEqual(tombstone.holds, emptyHolds);
    assert.ok(removed);
    assert.equal(removed.status, 'deleted');
    assert.notEqual(removed.tier, LEVEL_SECRET);
    assert.deepEqual(removed.holds, emptyHolds);
    assert.equal(find('failed-file').extract_status, 'failed');
    assert.equal(find('failed-file').extract_error, 'failed');
    assert.equal(find('name-only').extract_status, 'skipped');
    assert.equal(find('name-only').body_text, null);
    const outputs = JSON.stringify({ data, ended, result, captured });
    assert.ok(!outputs.includes(rawError));
    assert.ok(!outputs.includes(secret));
  }));

test('The Store enforces a migrated owner rule on an item written after the move', () =>
  withTempDir('l14-owner-enforcement-', async (dir) => {
    const p = paths(dir);
    const folderKey = '/Protected';
    plantSettingsCopy(p.root, 'tier-rules.json', {
      rules: [
        {
          id: 'keep-protected-secure',
          strength: 'force',
          tier: V1_TIERS.mid,
          match: { folderKey },
        },
      ],
    });
    writeFiles({ ...p, v2DataDir: p.dataDir }, [
      { id: 'older-item', folder: folderKey, body: 'Synthetic document from before migration' },
    ]);
    await successful(p);
    const store = await openStore(p.dataDir, {
      limits: DEFAULT_LIMITS,
      secretScreen: createScriptedSecretScreen(),
    });
    try {
      const folders = (
        await store.listFolders(evidenceScope, { limit: DEFAULT_LIMITS.LIST_MAX_LIMIT })
      ).folders;
      const folder = folders.find(({ name }) => name === folderKey);
      assert.ok(folder);
      const account = await store.getAccount(folder.account_id);
      assert.ok(account);
      const receipt = await store.importSettledItem({
        account_id: account.id,
        source: account.source,
        part: account.part,
        external_id: 'new-item-covered-by-the-restored-rule',
        folder_ids: [folder.folder_id],
        media_kind: 'text',
        body_text: 'Synthetic document written after migration',
        settled_tier: LEVEL_PRIVATE,
        settled_tier_source: 'judge',
        saved_at: 1,
      });
      const row = await store.getItem(evidenceScope, receipt.item_id);
      assert.ok(row);
      assert.ok(
        row.tier >= LEVEL_SECURE,
        `restored folder rule let a new item land at ${row.tier}`,
      );
    } finally {
      await store.close();
    }
  }));
