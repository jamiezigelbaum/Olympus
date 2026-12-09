import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fail, expect, test, withTempDir } from '../../../testkit.ts';
import { prepareReader } from './prepared-reader.ts';
import { doorDeps, makePaths } from './reader-door-fixtures.ts';
import type { PageCounterResult } from './reader-page-counter.ts';
import { PAGE_SIZE, IDS, plantPages } from './reader-sql-fixtures.ts';

const TABLES = [
  'items',
  'sync_runs',
  'chunks',
  'embedding_models',
  'chunk_embeddings',
  'media_judgments',
  'tier_items',
  'tier_copies',
  'tier_overrides',
  'tier_write_intents',
  'sniffer_verdicts',
  'chunk_window_verdicts',
  'secret_locations',
  'extraction_jobs',
  'extraction_artifacts',
  'people_persons',
  'people_identities',
  'people_contact_cards',
  'people_corrections',
  'x_reconcile_completed_folders',
];

test('SQL page size: all planted tables preserve the yield, and no SQLite read returns more than one page', () =>
  withTempDir('l8-sql-pages-', (dir) => {
    const paths = makePaths(dir);
    const { models, yieldedItemCount } = plantPages(paths.root);
    const defaultReader = prepareReader(join(dir, 'default-reader'));
    const smallReader = prepareReader(join(dir, 'small-reader'), PAGE_SIZE);
    const read = ({ entry }: ReturnType<typeof prepareReader>): PageCounterResult => {
      const deps = doorDeps(paths);
      deps.limits.PUSH_BATCH_MAX_ITEMS = IDS.length;
      const probe = spawnSync(process.execPath, [entry, JSON.stringify({ deps, models })], {
        encoding: 'utf8',
      });
      if (probe.error || probe.status !== 0) fail(probe.error?.message ?? probe.stderr);
      const result = JSON.parse(probe.stdout) as PageCounterResult;
      expect(result.items).toHaveLength(yieldedItemCount);
      return result;
    };

    const {
      reads: _defaultReads,
      peoplePageSizes: _defaultPages,
      batchIds: _defaultBatches,
      ...baseline
    } = read(defaultReader);
    const {
      reads: measured,
      peoplePageSizes: _smallPages,
      batchIds: _smallBatches,
      ...small
    } = read(smallReader);
    expect(small).toEqual(baseline);
    const reads = measured.flatMap(([sql, rows]) => {
      const table = /\bFROM\s+["`\[]?(\w+)/i.exec(sql)?.[1];
      return table && TABLES.includes(table) ? [{ table, rows }] : [];
    });
    expect(
      [...new Set(reads.filter(({ rows }) => rows > 0).map(({ table }) => table))].sort(),
    ).toEqual([...TABLES].sort());
    const oversized = TABLES.flatMap((table) => {
      const max = Math.max(
        0,
        ...reads.filter((read) => read.table === table).map(({ rows }) => rows),
      );
      return max > PAGE_SIZE ? [{ table, max }] : [];
    });
    expect(oversized).toEqual([]);
    expect(smallReader.changedCommonPageSize).toBe(true);
  }));

test('Rule 8: every people table streams bounded keyset pages before the first item batch', () =>
  withTempDir('l8-people-pages-', (dir) => {
    const paths = makePaths(dir);
    const { models } = plantPages(paths.root);
    const { entry, changedCommonPageSize } = prepareReader(join(dir, 'reader'), PAGE_SIZE);
    expect(changedCommonPageSize).toBe(true);
    const probe = spawnSync(
      process.execPath,
      [entry, JSON.stringify({ deps: doorDeps(paths), models })],
      {
        encoding: 'utf8',
      },
    );
    if (probe.error || probe.status !== 0) fail(probe.error?.message ?? probe.stderr);
    const result = JSON.parse(probe.stdout) as PageCounterResult;
    const sizes = IDS.flatMap((_, index) =>
      index % PAGE_SIZE === 0 ? [Math.min(PAGE_SIZE, IDS.length - index)] : [],
    );
    const keys = {
      persons: IDS.map((n) => `person-${n}`),
      identities: IDS.map((n) => `identity-${n}`),
      contactCards: IDS.map((n) => `card-${n}`),
      corrections: IDS,
    };
    expect(result.peoplePageSizes).toEqual(
      Object.keys(keys).flatMap((kind) => sizes.map((rows) => ({ kind, rows }))),
    );
    expect(result.people).toEqual(keys);
    expect(result.snapshotPeople).toBeUndefined();
    expect(result.retainedPeople).toEqual([]);
    expect(result.peopleAfterItemBatch).toBe(false);
    expect(result.items.length).toBeGreaterThan(0);
    for (const table of TABLES.filter((name) => name.startsWith('people_'))) {
      const reads = result.reads.filter(([sql]) =>
        new RegExp(`\\bFROM ${table}\\b`, 'i').test(sql),
      );
      expect(Math.max(...reads.map(([, rows]) => rows))).toBeLessThanOrEqual(PAGE_SIZE);
      expect(reads.some(([, rows]) => rows > 0)).toBe(true);
    }
  }));
