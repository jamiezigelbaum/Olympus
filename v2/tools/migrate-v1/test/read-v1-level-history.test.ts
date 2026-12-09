import assert from 'node:assert/strict';
import { join } from 'node:path';
import { LEVEL_SECURE } from '@olympus/memory-core';
import { V1_DOMAINS, V1_TIERS } from '../../../proving-ground/archive/v1-names.ts';
import { writeV1Ledger, writeV1Store } from '../../../proving-ground/archive/v1-writer.ts';
import { test, withTempDir } from '../../../testkit.ts';
import type { createV1Reader } from '../src/read/index.ts';
import { prepareReader } from './prepared-reader.ts';
import {
  BODY,
  TIMESTAMP,
  doorDeps,
  keyed,
  ledgerRow,
  makePaths,
  storeRows,
  storeStem,
} from './reader-door-fixtures.ts';
import { observeReads } from './reader-page-counter.ts';

test('Rule 8: one item with 2,050 extra history rows yields level facts reduced in SQL', () =>
  withTempDir('l8-level-history-', async (dir) => {
    const paths = makePaths(dir);
    const subject = { id: 'item-with-history' };
    const stem = storeStem(paths.root);
    const item = storeRows(subject, BODY);
    // Each group crosses a 500-row SQL page. The 2,050 extra rows share one item ID.
    const history = Array.from({ length: 512 }, (_, index) => ({
      ...subject,
      conversation: `older-conversation-${index}`,
    }));
    const last = { ...subject, conversation: 'last-ledger-conversation' };
    const copies = history.map((copy, index) => storeRows(copy, '', index + 2));
    writeV1Store(stem + '.sqlite', {
      sync_runs: [...item.sync_runs, ...copies.flatMap(({ sync_runs }) => sync_runs)],
      items: [...item.items, ...copies.flatMap(({ items }) => items)],
      chunks: item.chunks,
    });
    writeV1Ledger(stem + '.tier-ledger.sqlite', {
      tier_items: [subject, ...history, last].map(ledgerRow),
      tier_copies: [...history, last].map((copy, index) => ({
        ...keyed(copy),
        corpus_id: `fixture-copy-${index}`,
        trust_domain: V1_DOMAINS.internal,
        layers: 'both',
        copy_state: 'superseded',
        updated_at: TIMESTAMP,
      })),
      tier_overrides: history.map((copy, index) => ({
        ...keyed(copy),
        override_json: JSON.stringify({
          kind: 'tier',
          tier: index === history.length - 1 ? V1_TIERS.mid : V1_TIERS.low,
        }),
        set_at: TIMESTAMP,
      })),
    });

    const probeDir = join(dir, 'reader-probe');
    prepareReader(probeDir);
    const { createV1Reader: createProbe } = (await import(join(probeDir, 'index.ts'))) as {
      createV1Reader: typeof createV1Reader;
    };
    const snapshot = createProbe(doorDeps(paths)).readDataRoot(paths.root);
    const returned = { tier_items: 0, tier_copies: 0, tier_overrides: 0, items: 0 };
    // Measure item history here. The snapshot also exports manual choices as owner rules.
    const settlements = observeReads(
      (_db, sql, rows) => {
        if (/^\s*SELECT\s+1\b/i.test(sql)) return; // Existence checks return no history payload.
        for (const table of Object.keys(returned) as (keyof typeof returned)[]) {
          if (new RegExp(`\\b(?:FROM|JOIN)\\s+${table}\\b`, 'i').test(sql)) {
            returned[table] += rows.length;
          }
        }
      },
      () => [...snapshot.batches()].flatMap(({ settlements }) => settlements),
    );
    assert.deepEqual(
      settlements.map(({ external_id }) => external_id),
      [subject.id],
    );
    const settlement = settlements[0]!;
    assert.equal(settlement.tier, LEVEL_SECURE, 'retain the strongest override on the last page');

    // Count across calls so LIMIT and pagination cannot hide a full history read.
    // Allow one row per level place, plus the single item cursor row for items.
    const rowBudget = { tier_items: 9, tier_copies: 1, tier_overrides: 1, items: 3 };
    assert.deepEqual(
      Object.entries(returned).filter(
        ([table, count]) => count > rowBudget[table as keyof typeof rowBudget],
      ),
      [],
      'SQLite must reduce history before returning it to the reader',
    );
    const places = settlement.level_records.map(({ place }) => place);
    assert.equal(
      places.length,
      new Set(places).size,
      'the yielded settlement contains one record per level place',
    );
  }));
