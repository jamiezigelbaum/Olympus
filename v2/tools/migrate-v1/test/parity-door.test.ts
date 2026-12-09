import assert from 'node:assert/strict';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  type ImportedItemKey,
} from '@olympus/memory-core';
import { openStore } from '@olympus/memory-core/store';
import { writeFiles } from './file-state-fixtures.ts';
import { test, withTempDir } from '../../../testkit.ts';
import {
  archive,
  migrate,
  migrationDoor,
  oracle,
  type ParityRow,
  paths,
  successful,
  watchStore,
} from './write-door-fixtures.ts';
import { createScriptedSecretScreen } from '@olympus/memory-core/conformance/store';
import {
  archiveKeys,
  emptyHolds,
  inspectImportedItems,
  inspectionDoor,
  withEvidenceStore,
} from './write-store-evidence.ts';

// These cases stay red until L1 implements the Amendment 47 inspection door.

for (const scale of ['small', 'full'] as const) {
  test(`Parity (${scale}): every v1 key has a destination at or above its floor, with ids, counts and codes only`, () =>
    withTempDir('l14-parity-', async (dir) => {
      migrationDoor();
      const p = paths(dir);
      await archive(p.root, scale);
      const rows: ParityRow[] = [];
      let inspected = 0;
      const result = await successful(p, {
        onParityRow: (row) => rows.push(row),
        openStore: watchStore((method, [keys]) => {
          if (String(method) !== 'inspectImportedItems') return;
          const page = keys as readonly unknown[];
          assert.ok(page.length <= DEFAULT_LIMITS.STORE_PAGE_ROWS);
          inspected += page.length;
        }),
      });
      const { byId, keys: old } = await withEvidenceStore(p.dataDir, async (store) => {
        const keys = (await archiveKeys(store, p)).map(({ account_id, ...key }) => {
          assert.ok(account_id, key.external_id);
          return { ...key, account_id };
        });
        const stored = await inspectImportedItems(
          store,
          keys.map(({ account_id, source, part, external_id }) => ({
            account_id,
            source,
            part,
            external_id,
          })),
        );
        const byId = new Map(
          stored.map((item, index) => {
            const key = keys[index]!;
            assert.ok(item, key.external_id);
            return [item.item_id, { item, key }] as const;
          }),
        );
        return { byId, keys };
      });
      assert.ok(inspected >= old.length, 'the migration used the inspection door for parity');
      const seen = new Set<string>();
      assert.ok(old.some((item) => item.secret));
      assert.ok(old.some((item) => item.rejudge));
      assert.equal(rows.length, old.length);
      const oldFloors = old
        .map((item) => JSON.stringify([item.v1Source, item.external_id, item.floor]))
        .sort();
      const reportedFloors = rows
        .map((row) => JSON.stringify([row.source, row.v1Id, row.v1Level]))
        .sort();
      assert.deepEqual(reportedFloors, oldFloors);
      for (const row of rows) {
        assert.deepEqual(Object.keys(row).sort(), [
          'codes',
          'source',
          'v1Id',
          'v1Level',
          'v2Id',
          'v2Level',
        ]);
        assert.ok(row.codes.every((code) => /^[a-z][a-z0-9_]*$/.test(code)));
        assert.ok(row.v2Id);
        assert.ok(!seen.has(row.v2Id), 'multiple v1 subjects share one destination');
        seen.add(row.v2Id);
        const entry = byId.get(row.v2Id);
        assert.ok(entry, row.v1Id);
        const { item, key } = entry;
        assert.equal(key.v1Source, row.source);
        assert.equal(key.external_id, row.v1Id);
        assert.equal(item.tier, row.v2Level);
        assert.ok(item.tier >= row.v1Level, row.v1Id);
        if (row.v1Level === LEVEL_SECRET) assert.deepEqual(item.holds, emptyHolds);
      }
      assert.equal(result.counts.rejudge, old.filter((item) => item.rejudge).length);
      assert.ok(result.counts.transcripts > 0);
      assert.ok(result.counts.ocr > 0);
      if (scale === 'small') {
        assert.equal(result.counts.carriedVectors, 2359);
        assert.equal(result.counts.owedVectors, 0);
      } else {
        assert.ok(result.counts.carriedVectors > 0);
        assert.ok(result.counts.owedVectors > 0);
      }
    }));
}

for (const [fault, flag, code] of [
  ['level', null, 'level_below_v1'],
  ['missing', null, 'missing_item'],
  ['secret_content', 'text', 'secret_content'],
  ['secret_chunk', 'pieces', 'secret_content'],
  ['secret_vector', 'vectors', 'secret_content'],
  ['secret_fts', 'search_rows', 'secret_content'],
] as const) {
  test(`Parity exits non-zero with a per-item code for ${fault}`, () =>
    withTempDir('l14-parity-fault-', async (dir) => {
      migrationDoor();
      const p = paths(dir);
      if (fault === 'secret_vector') {
        writeFiles({ ...p, v2DataDir: p.dataDir }, [
          { id: 'secret-vector', secret: true, body: 'Synthetic ended document' },
        ]);
      } else {
        await archive(p.root);
      }
      const old = [...oracle(p).batches()].find((batch) =>
        batch.settlements.some(({ v1_parity }) => {
          const floor = v1_parity.min_expected_level;
          return flag ? floor === LEVEL_SECRET : floor > LEVEL_PRIVATE && floor < LEVEL_SECRET;
        }),
      );
      assert.ok(old);
      const target = old.settlements.find(({ v1_parity }) => {
        const floor = v1_parity.min_expected_level;
        return flag ? floor === LEVEL_SECRET : floor > LEVEL_PRIVATE && floor < LEVEL_SECRET;
      });
      assert.ok(target);
      const { source, part, account_external_id } = old;
      const external_id = target.external_id;

      if (flag) {
        const before: ParityRow[] = [];
        await successful(p, { onParityRow: (row) => before.push(row) });
        const row = before.find(
          (row) => row.source === old.v1_source_id && row.v1Id === external_id,
        );
        assert.ok(row?.v2Id);
        const { plantBrokenEndedRow } = await import(
          // @ts-ignore The shared fixture lands with L0 Amendment 47 conformance.
          '../../../packages/memory-core/test/store/broken-ended-row.ts'
        );
        plantBrokenEndedRow(p.dataDir, row.v2Id, flag);
        await withEvidenceStore(p.dataDir, async (store) => {
          const account = (await store.listAccounts({ source })).find(
            (account) =>
              account.part === part && account.external_account_id === account_external_id,
          );
          assert.ok(account, external_id);
          const [planted] = await inspectImportedItems(store, [
            { account_id: account.id, source, part, external_id },
          ]);
          assert.deepEqual(planted, {
            item_id: row.v2Id,
            tier: LEVEL_SECRET,
            status: 'live',
            holds: { ...emptyHolds, [flag]: true, ...(flag === 'vectors' ? { pieces: true } : {}) },
          });
        });
      } else {
        const store = await openStore(p.dataDir, {
          limits: DEFAULT_LIMITS,
          secretScreen: createScriptedSecretScreen(),
        });
        try {
          const inspect = inspectionDoor(store);
          const account = await store.upsertAccount({
            source,
            part,
            external_account_id: account_external_id,
            display_name: 'Synthetic account',
          });
          const key = { account_id: account.id, source, part, external_id };
          if (fault === 'missing') {
            assert.deepEqual(await inspect([key]), [null]);
          } else {
            const receipt = await store.importSettledItem({
              ...key,
              media_kind: 'text',
              body_text: 'Synthetic lower-level item',
              settled_tier: LEVEL_PRIVATE,
              settled_tier_source: 'judge',
              saved_at: 1,
            });
            assert.equal(receipt.tier, LEVEL_PRIVATE);
          }
        } finally {
          await store.close();
        }
      }

      const after: ParityRow[] = [];
      let inspected = 0;
      const result = await migrate(p, {
        verifyOnly: true,
        onParityRow: (row) => after.push(row),
        openStore: async (...openArgs) => {
          const observed = await watchStore((method, args) => {
            if (String(method) === 'inspectImportedItems') {
              const [keys] = args as readonly [readonly unknown[]];
              assert.ok(keys.length <= DEFAULT_LIMITS.STORE_PAGE_ROWS);
              inspected += keys.length;
            } else {
              assert.ok(
                ['close', 'getAccount', 'listAccounts'].includes(method),
                `verifyOnly used an unexpected Store method: ${method}`,
              );
            }
          })(...openArgs);
          if (flag !== 'vectors') return observed;
          // The shared broken-row fixture stores a vector on a piece. The raw Store
          // assertion above proves both are present. Isolate the parity check's vector
          // input so a separate piece violation cannot make this case pass.
          return {
            ...observed,
            async inspectImportedItems(keys: readonly ImportedItemKey[]) {
              const rows = await observed.inspectImportedItems(keys);
              return rows.map((row, i) =>
                row &&
                keys[i]?.external_id === external_id &&
                keys[i]?.source === source &&
                keys[i]?.part === part
                  ? { ...row, holds: { ...row.holds, pieces: false } }
                  : row,
              );
            },
          };
        },
      });
      assert.ok(inspected > 0, 'verifyOnly used Store.inspectImportedItems');
      assert.notEqual(result.exitCode, 0);
      assert.equal(result.writes, 0);
      const row = after.find((row) => row.source === old.v1_source_id && row.v1Id === external_id);
      assert.ok(row, external_id);
      assert.ok(row.codes.includes(code));
      if (fault === 'level') assert.equal(row.v2Level, LEVEL_PRIVATE);
      if (fault === 'missing') assert.equal(row.v2Id, null);
      const output = JSON.stringify({ after, result });
      assert.ok(!output.includes('Synthetic retained text'));
      assert.ok(!output.includes('Synthetic retained name'));
    }));
}
