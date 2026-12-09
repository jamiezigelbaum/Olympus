import assert from 'node:assert/strict';
import { LEVEL_SECRET } from '@olympus/memory-core';
import { test, withTempDir } from '../../../testkit.ts';
import {
  archive,
  migrate,
  migrationDoor,
  oracle,
  type ParityRow,
  paths,
  successful,
} from './write-door-fixtures.ts';
import { corrupt, inspectDb } from './write-store-evidence.ts';

for (const scale of ['small', 'full'] as const) {
  test(`Parity (${scale}): every v1 key has a destination at or above its floor, with ids, counts and codes only`, () =>
    withTempDir('l14-parity-', async (dir) => {
      migrationDoor();
      const p = paths(dir);
      await archive(p.root, scale);
      const old = [...oracle(p).batches()].flatMap((page) =>
        page.settlements.map((item) => ({
          source: page.v1_source_id,
          id: item.external_id,
          floor: item.v1_parity.min_expected_level,
          secret: item.secret_tombstone,
          rejudge: item.rejudge_pending,
        })),
      );
      const rows: ParityRow[] = [];
      const result = await successful(p, { onParityRow: (row) => rows.push(row) });
      const stored = await inspectDb(p.dataDir);
      const byId = new Map(stored.items.map((row) => [row.id, row]));
      const seen = new Set<string>();
      assert.ok(old.some((item) => item.secret));
      assert.ok(old.some((item) => item.rejudge));
      assert.equal(rows.length, old.length);
      const oldFloors = old
        .map((item) => JSON.stringify([item.source, item.id, item.floor]))
        .sort();
      const reportedFloors = rows
        .map((row) => JSON.stringify([row.source, row.v1Id, row.v1Level]))
        .sort();
      assert.deepEqual(reportedFloors, oldFloors);
      const secretIds = new Set<string>();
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
        const item = byId.get(row.v2Id);
        assert.ok(item, row.v1Id);
        assert.equal(item.external_id, row.v1Id);
        assert.equal(item.tier, row.v2Level);
        assert.ok(item.tier >= row.v1Level, row.v1Id);
        if (row.v1Level !== LEVEL_SECRET) continue;
        secretIds.add(item.id);
        assert.equal(item.body_text, null);
        assert.equal(item.body_hash, null);
        assert.equal(item.title, null);
        assert.deepEqual(JSON.parse(item.metadata_json), {});
      }
      assert.ok(stored.chunks.every((chunk) => !secretIds.has(chunk.item_id)));
      // v1-archive src/workers/connector-store/local-index.ts:14293 gives each chunk one item_pk.
      assert.ok(stored.chunks.every((chunk) => chunk.last_item_id === null));
      assert.ok(stored.itemNames.every((name) => !secretIds.has(name.entity_id)));
      assert.equal(stored.fts, stored.chunks.length, 'FTS has no orphan document rows');
      assert.equal(result.counts.rejudge, old.filter((item) => item.rejudge).length);
      assert.ok(result.counts.transcripts > 0);
      assert.ok(result.counts.ocr > 0);
      assert.ok(result.counts.carriedVectors > 0);
      assert.ok(result.counts.owedVectors > 0);
    }));
}

for (const [fault, code] of [
  ['level', 'level_below_v1'],
  ['missing', 'missing_item'],
  ['secret_content', 'secret_content'],
  ['secret_chunk', 'secret_content'],
  ['secret_vector', 'secret_content'],
  ['secret_fts', 'secret_content'],
] as const) {
  test(`Parity exits non-zero with a per-item code for ${fault}`, () =>
    withTempDir('l14-parity-fault-', async (dir) => {
      migrationDoor();
      const p = paths(dir);
      await archive(p.root);
      const before: ParityRow[] = [];
      await successful(p, { onParityRow: (row) => before.push(row) });
      const target = before.find((row) =>
        fault.startsWith('secret_')
          ? row.v1Level === LEVEL_SECRET
          : row.v1Level > 0 && row.v1Level < LEVEL_SECRET,
      );
      assert.ok(target?.v2Id);
      corrupt(p.dataDir, target.v2Id, fault);
      const after: ParityRow[] = [];
      const result = await migrate(p, { verifyOnly: true, onParityRow: (row) => after.push(row) });
      assert.notEqual(result.exitCode, 0);
      assert.equal(result.writes, 0);
      const row = after.find((row) => row.source === target.source && row.v1Id === target.v1Id);
      assert.ok(row?.codes.includes(code));
      assert.ok(!JSON.stringify({ after, result }).includes('fabricated secret body'));
    }));
}
