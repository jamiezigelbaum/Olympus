import assert from 'node:assert/strict';
import { DEFAULT_LIMITS, LEVEL_SECURE } from '@olympus/memory-core';
import { openStore } from '@olympus/memory-core/store';
import { allOwnerRules } from '../../../packages/memory-core/conformance/owner-rules-pages.ts';
import { V1_TIERS } from '../../../proving-ground/archive/v1-names.ts';
import { writeV1Ledger, writeV1Store } from '../../../proving-ground/archive/v1-writer.ts';
import { test, withTempDir } from '../../../testkit.ts';
import { writeFiles } from './file-state-fixtures.ts';
import { ledgerRow, storeRows, storeStem } from './reader-door-fixtures.ts';
import { plantSettingsCopy } from './settings-writer-fixtures.ts';
import { mapBatches, migrate, paths, successful } from './write-door-fixtures.ts';
import { evidenceScope, readItems, withEvidenceStore } from './write-store-evidence.ts';

function readOneItemPerBatch(map: Parameters<typeof mapBatches>[0]): ReturnType<typeof mapBatches> {
  const createReader = mapBatches(map);
  return (deps) => createReader({ ...deps, limits: { ...deps.limits, PUSH_BATCH_MAX_ITEMS: 1 } });
}

test('An attachment read before its parent waits or is refused by the Store', () =>
  withTempDir('l14-child-first-', async (dir) => {
    const p = paths(dir);
    const child = { id: 'a-child' };
    const parent = { id: 'z-parent' };
    const first = storeRows(child, 'Synthetic attachment', 1);
    const second = storeRows(parent, 'Synthetic parent', 2);
    const stem = storeStem(p.root);
    writeV1Store(stem + '.sqlite', {
      sync_runs: [...first.sync_runs, ...second.sync_runs],
      items: [
        { ...first.items[0]!, parent_local_item_id: second.items[0]!.local_item_id },
        ...second.items,
      ],
      chunks: [...first.chunks, ...second.chunks],
    });
    writeV1Ledger(stem + '.tier-ledger.sqlite', {
      tier_items: [ledgerRow(child), ledgerRow(parent)],
    });

    const read: string[] = [];
    const childCommits: (string | null | undefined)[] = [];
    let storeRefused = false;
    const result = await migrate(p, {
      createReader: readOneItemPerBatch((batch) => {
        for (const item of batch.batch.items) {
          read.push(item.external_id);
          if (item.external_id === child.id) assert.equal(item.parent_external_id, parent.id);
        }
        return batch;
      }),
      openStore: async (...args) => {
        const store = await openStore(...args);
        return {
          ...store,
          async importSettledItem(input) {
            try {
              const receipt = await store.importSettledItem(input);
              if (input.external_id === child.id) childCommits.push(input.parent_item_id);
              return receipt;
            } catch (error) {
              if (input.external_id === child.id && /Parent item not found/.test(String(error))) {
                storeRefused = true;
              }
              throw error;
            }
          },
        };
      },
    }).catch((error: unknown) => {
      if (!storeRefused) throw error;
      return null;
    });
    assert.equal(read[0], child.id);
    assert.ok(childCommits.every(Boolean), 'Store committed the attachment detached');
    const items = await withEvidenceStore(p.dataDir, readItems);
    const attached = items.find((item) => item.external_id === child.id);
    if (!result || result.exitCode !== 0) {
      assert.ok(storeRefused, 'stopping must use the Store’s missing-parent refusal');
      assert.equal(attached, undefined);
    } else {
      assert.ok(attached);
      const storedParent = items.find((item) => item.external_id === parent.id);
      assert.ok(storedParent);
      assert.equal(attached.parent_item_id, storedParent.id);
    }
  }));

test('A migrated Secure folder rule targets the Store folder ID and holds its item at Secure', () =>
  withTempDir('l14-folder-target-', async (dir) => {
    const p = paths(dir);
    const folder = '/docs';
    const item = 'covered.txt';
    plantSettingsCopy(p.root, 'tier-rules.json', {
      rules: [
        { id: 'secure-docs', strength: 'force', tier: V1_TIERS.mid, match: { folderKey: folder } },
      ],
    });
    writeFiles({ ...p, v2DataDir: p.dataDir }, [{ id: item, body: 'Synthetic document', folder }]);
    await successful(p);
    await withEvidenceStore(p.dataDir, async (store) => {
      const row = (await readItems(store)).find((candidate) => candidate.external_id === item);
      assert.ok(row);
      assert.ok(row.tier >= LEVEL_SECURE);
      const folders = (
        await store.listFolders(evidenceScope, { limit: DEFAULT_LIMITS.LIST_MAX_LIMIT })
      ).folders;
      const target = folders.find(({ name }) => name === folder);
      assert.ok(target);
      const rules = await allOwnerRules(store);
      assert.ok(
        rules.some(
          (rule) =>
            rule.target_kind === 'folder' &&
            rule.target_id === target.folder_id &&
            rule.tier === LEVEL_SECURE,
        ),
        'Secure rule still targets the legacy folder key',
      );
    });
  }));

test('A Secure parent folder rule covers child-folder items read in earlier batches', () =>
  withTempDir('l14-ancestor-rule-', async (dir) => {
    const p = paths(dir);
    const parent = '/docs';
    const child = '/docs/child';
    const earlier = ['a-child-first.txt', 'b-child-second.txt'];
    plantSettingsCopy(p.root, 'tier-rules.json', {
      rules: [
        {
          id: 'secure-parent',
          strength: 'force',
          tier: V1_TIERS.mid,
          match: { folderKey: parent },
        },
      ],
    });
    writeFiles({ ...p, v2DataDir: p.dataDir }, [
      ...earlier.map((id) => ({ id, body: 'Synthetic child document', folder: child })),
      { id: 'z-parent.txt', body: 'Synthetic parent document', folder: parent },
    ]);
    const batches: string[][] = [];
    await successful(p, {
      createReader: readOneItemPerBatch((batch) => {
        const folders = batch.batch.folders ?? [];
        batches.push(folders.map((folder) => folder.external_id));
        // Hand the writer the ancestry between the two v1 path keys.
        return {
          ...batch,
          batch: {
            ...batch.batch,
            folders: folders.map((folder) =>
              folder.external_id === child ? { ...folder, parent_external_id: parent } : folder,
            ),
          },
        };
      }),
    });
    const firstParent = batches.findIndex((ids) => ids.includes(parent));
    assert.ok(firstParent > 0);
    assert.equal(
      batches.slice(0, firstParent).filter((ids) => ids.includes(child)).length,
      earlier.length,
    );
    const items = await withEvidenceStore(p.dataDir, readItems);
    const protectedItems = items.filter((item) => earlier.includes(item.external_id));
    assert.equal(protectedItems.length, earlier.length);
    assert.deepEqual(
      protectedItems
        .filter(({ tier }) => tier < LEVEL_SECURE)
        .map(({ external_id }) => external_id),
      [],
      'a child-folder item landed below its parent’s Secure rule',
    );
  }));
