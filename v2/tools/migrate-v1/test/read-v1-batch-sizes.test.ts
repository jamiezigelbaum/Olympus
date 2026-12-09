import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { V1_DOMAINS, V1_TIERS } from '../../../proving-ground/archive/v1-names.ts';
import {
  writeV1Ledger,
  writeV1Sniffer,
  writeV1Store,
} from '../../../proving-ground/archive/v1-writer.ts';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import { prepareReader } from './prepared-reader.ts';
import {
  BODY,
  TIMESTAMP,
  doorDeps,
  keyed,
  ledgerRow,
  locator,
  makePaths,
  readFixture,
  storeRows,
  storeStem,
  windowRow,
} from './reader-door-fixtures.ts';
import type { PageCounterResult } from './reader-page-counter.ts';
import { plantSettingsCopy } from './settings-writer-fixtures.ts';

const PAGE_SIZE = 2;
const BATCH_BYTES = 16_384; // number-ok: deliberately small byte budget in the isolated reader probe
const MAX_ITEMS = 8; // number-ok: above the number of fixtures, so only bytes can close the batch

function plant(paths: ReturnType<typeof makePaths>, bodies: readonly string[]) {
  const subjects = bodies.map((_, i) => ({ id: `batch-test-record-${i}` }));
  const rows = subjects.map((subject, i) => storeRows(subject, bodies[i]!, i + 1));
  const stem = storeStem(paths.root);
  writeV1Store(`${stem}.sqlite`, {
    sync_runs: rows.flatMap(({ sync_runs }) => sync_runs),
    items: rows.flatMap(({ items }) => items),
    chunks: rows.flatMap(({ chunks }) => chunks),
  });
  writeV1Ledger(`${stem}.tier-ledger.sqlite`, { tier_items: subjects.map(ledgerRow) });
  return subjects.map(({ id }) => id);
}

function probe(paths: ReturnType<typeof makePaths>, entry: string, batchSize: number) {
  const deps = doorDeps(paths);
  deps.limits.PUSH_BATCH_MAX_ITEMS = MAX_ITEMS;
  const result = spawnSync(
    process.execPath,
    [entry, JSON.stringify({ deps, models: [], batchSize })],
    {
      encoding: 'utf8',
    },
  );
  if (result.error || result.status !== 0) fail(result.error?.message ?? result.stderr);
  return JSON.parse(result.stdout) as PageCounterResult;
}

test('Rule 8: whichever of the item and byte limits is reached first closes the batch', () =>
  withTempDir('l8-batch-limits-', (dir) => {
    const small = makePaths(join(dir, 'small-items'));
    const large = makePaths(join(dir, 'large-items'));
    const smallIds = plant(small, [BODY, BODY, BODY]);
    // Two bodies cannot fit the UTF-8 budget even without their chunk copies.
    const body = '界'.repeat(Math.ceil(BATCH_BYTES / 5)); // number-ok: two UTF-8 bodies exceed the cap
    const largeIds = plant(large, [body, body, body]);
    const reader = prepareReader(join(dir, 'reader'), PAGE_SIZE, BATCH_BYTES);
    expect(probe(small, reader.entry, 2).batchIds).toEqual([
      smallIds.slice(0, 2),
      smallIds.slice(2),
    ]);
    expect(probe(large, reader.entry, MAX_ITEMS).batchIds).toEqual(largeIds.map((id) => [id]));
    expect(reader.changedBatchBytes).toBe(true);
  }));

test('Rule 8: one item larger than the batch byte cap is yielded whole in a batch by itself', () =>
  withTempDir('l8-oversized-item-', (dir) => {
    const paths = makePaths(dir);
    const body = '界'.repeat(BATCH_BYTES);
    const ids = plant(paths, [BODY, body, BODY]);
    const reader = prepareReader(join(dir, 'reader'), PAGE_SIZE, BATCH_BYTES);
    const result = probe(paths, reader.entry, MAX_ITEMS);
    expect(result.batchIds).toEqual(ids.map((id) => [id]));
    expect(reader.changedBatchBytes).toBe(true);
    const output = result.items.map(
      (row) =>
        JSON.parse(row) as {
          item: { external_id: string; body_text: string };
          settlement: { chunks: readonly { text: string }[] };
        },
    );
    const large = output.find(({ item }) => item.external_id === ids[1]);
    expect(large?.item.body_text).toBe(body);
    expect(large?.settlement.chunks.map(({ text }) => text)).toEqual([body]);
  }));

function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, child]) => [key, ...stringsIn(child)]);
  }
  return [];
}

test('Rule 8: the migration report contains counts and no planted item or rule IDs', () =>
  withTempDir('l8-counts-without-ids-', (dir) => {
    const paths = makePaths(dir);
    const ids = plant(paths, [BODY, BODY]);
    const old = storeStem(paths.root, V1_DOMAINS.publicSafe);
    const current = storeStem(paths.root);
    const subject = { id: ids[0]! };
    const previousBody = `Older copy of ${BODY}`;
    writeV1Store(`${old}.sqlite`, storeRows(subject, previousBody));
    writeV1Ledger(`${current}.tier-ledger.sqlite`, {
      tier_copies: [
        { corpus_id: 'old', trust_domain: V1_DOMAINS.publicSafe, copy_state: 'superseded' },
        { corpus_id: 'current', trust_domain: V1_DOMAINS.internal, copy_state: 'current' },
      ].map((copy) => ({ ...keyed(subject), ...copy, layers: 'both', updated_at: TIMESTAMP })),
    });
    writeV1Sniffer(`${old}.tier-sniffer.sqlite`, {
      chunk_window_verdicts: [windowRow(subject, previousBody, V1_TIERS.secret, 'first')],
    });
    const ruleId = 'batch-test-owner-rule';
    plantSettingsCopy(paths.root, 'tier-rules.json', {
      rules: [
        {
          id: ruleId,
          match: { pathPrefix: locator(ids[0]!) },
          tier: V1_TIERS.mid,
          strength: 'force',
        },
      ],
    });
    const snapshot = readFixture(paths);
    expect(
      [...snapshot.batches()].flatMap(({ batch }) =>
        batch.items.map(({ external_id }) => external_id),
      ),
    ).toEqual(ids);
    expect(snapshot.ownerRules.map(({ ruleInput }) => ruleInput.id)).toEqual([ruleId]);
    expect(snapshot.report.secretFromOlderCopyCount).toBe(1);
    expect(snapshot.report.floorAboveOwnerChoiceCount).toBe(1);
    const words = stringsIn(snapshot.report);
    const leaked = [...ids, ruleId].filter((id) => words.some((word) => word.includes(id)));
    expect(leaked).toEqual([]);
  }));
