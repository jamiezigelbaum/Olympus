import { lstatSync, readFileSync, realpathSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { V1_DOMAINS, V1_TIERS } from '../../../proving-ground/archive/v1-names.ts';
import {
  writeV1Ledger,
  writeV1Root,
  writeV1SecretLocations,
  writeV1Sniffer,
  writeV1Store,
} from '../../../proving-ground/archive/v1-writer.ts';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { createV1Reader } from '../src/read/index.ts';
import {
  ACCOUNT,
  BODY,
  TIMESTAMP,
  doorDeps,
  keyed,
  ledgerRow,
  locationRow,
  locator,
  makePaths,
  readFixture,
  storeRows,
  storeStem,
  windowRow,
  yieldedItem,
} from './reader-door-fixtures.ts';
import { LEVEL_SECRET } from '@olympus/memory-core';
import { plantSettingsCopy } from './settings-writer-fixtures.ts';

test('Wall 4: the reader module exposes exactly the factory', async () => {
  expect(Object.keys(await import('../src/read/index.ts')).sort()).toEqual(['createV1Reader']);
});

test('Wall 4: the entry point uses explicit exports', () => {
  const entry = new URL('../src/read/index.ts', import.meta.url);
  expect(readFileSync(entry, 'utf8')).not.toMatch(/\bexport\s*\*/);
});

for (const missing of ['limits', 'v1Roots', 'workDir'] as const) {
  test(`Wall 4: factory immediately refuses a caller missing ${missing}`, () =>
    withTempDir('l8-incomplete-reader-', (dir) => {
      const deps: Partial<Parameters<typeof createV1Reader>[0]> & Record<string, unknown> =
        doorDeps(makePaths(dir));
      delete deps[missing];
      // Exercise callers from JavaScript that bypass TypeScript.
      expect(() => Reflect.apply(createV1Reader, undefined, [deps])).toThrow();
    }));
}

test('Wall 4: an empty root allowlist cannot authorize a read', () =>
  withTempDir('l8-no-root-', (dir) => {
    const paths = makePaths(dir);
    writeV1Store(`${storeStem(paths.root)}.sqlite`, storeRows({ id: 'outside-allowlist' }, BODY));
    expect(() => {
      const reader = createV1Reader({ ...doorDeps(paths), ...{ v1Roots: [] } });
      [...reader.readDataRoot(paths.root).batches()];
    }).toThrow();
  }));

test('Wall 4: a per-call override cannot raise the injected batch cap', () =>
  withTempDir('l8-cap-', (dir) => {
    const paths = makePaths(dir);
    const stem = storeStem(paths.root);
    writeV1Store(`${stem}.sqlite`, storeRows({ id: 'first' }, BODY));
    writeV1Store(`${stem}.sqlite`, storeRows({ id: 'second' }, BODY, 2));
    const assertCapped = (snapshot: ReturnType<typeof readFixture>) => {
      const batches = [...snapshot.batches()];
      expect(
        batches.flatMap(({ batch }) => batch.items.map((item) => item.external_id)).sort(),
      ).toEqual(['first', 'second']);
      expect(Math.max(...batches.map(({ batch }) => batch.items.length))).toBeLessThanOrEqual(
        doorDeps(paths).limits.PUSH_BATCH_MAX_ITEMS,
      );
    };
    assertCapped(readFixture(paths));
    const override = { batchSize: 2 };
    let snapshot: ReturnType<typeof readFixture>;
    try {
      snapshot = readFixture(paths, override);
    } catch (error) {
      expect(String(error)).toMatch(/batch|limit|cap/i);
      return;
    }
    assertCapped(snapshot);
  }));

test('Wall 3: replacing the resolved root before the lazy read refuses the new v2 target', () =>
  withTempDir('l8-root-swap-', (dir) => {
    const paths = makePaths(dir);
    const path = `${storeStem(paths.root)}.sqlite`;
    writeV1Store(path, storeRows({ id: 'v1-original' }, BODY));
    writeV1Store(`${storeStem(paths.v2DataDir)}.sqlite`, storeRows({ id: 'v2-sentinel' }, BODY));
    const original = realpathSync(paths.root);
    const destination = realpathSync(paths.v2DataDir);
    const opened: string[] = [];
    const snapshot = readFixture(paths, { onReadPath: (p) => opened.push(p) });
    expect(snapshot.report.roots).toEqual([original]);
    renameSync(paths.root, join(dir, 'v1-moved'));
    writeV1Root(paths.root, paths.v2DataDir);
    let message = '';
    try {
      [...snapshot.batches()];
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain(original);
    expect(message).toContain(destination);
    expect(opened.filter((p) => p.startsWith(`${destination}/`))).toEqual([]);
  }));

test('Wall 3: a database symlink inside a root cannot point outside it', () =>
  withTempDir('l8-escaping-link-', (dir) => {
    const paths = makePaths(dir);
    const inside = writeV1Store(
      `${storeStem(paths.root)}.sqlite`,
      storeRows({ id: 'inside' }, BODY),
    );
    const outside = writeV1Store(join(dir, 'outside.sqlite'), storeRows({ id: 'outside' }, BODY));
    const snapshot = readFixture(paths);
    renameSync(inside, join(dir, 'inside-backup.sqlite'));
    symlinkSync(outside, inside);
    expect(lstatSync(inside).isSymbolicLink()).toBe(true);
    expect(() => [...snapshot.batches()]).toThrow();
  }));

for (const reason of ['current', 'older', 'rule', 'location', 'sec-releasable'] as const) {
  test(`Wall 1: the entire Secret item has the allowed shape (${reason})`, () =>
    withTempDir('l8-secret-shape-', (dir) => {
      const paths = makePaths(dir);
      const subject = { id: reason };
      const stem = storeStem(paths.root);
      writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
      if (reason === 'older') {
        const old = storeStem(paths.root, V1_DOMAINS.publicSafe);
        const oldBody = 'An older synthetic copy.';
        writeV1Store(`${old}.sqlite`, storeRows(subject, oldBody));
        writeV1Ledger(`${stem}.tier-ledger.sqlite`, {
          tier_copies: [
            {
              ...keyed(subject),
              corpus_id: 'old',
              trust_domain: V1_DOMAINS.publicSafe,
              layers: 'both',
              copy_state: 'superseded',
              updated_at: TIMESTAMP,
            },
            {
              ...keyed(subject),
              corpus_id: 'current',
              trust_domain: V1_DOMAINS.internal,
              layers: 'both',
              copy_state: 'current',
              updated_at: TIMESTAMP,
            },
          ],
        });
        writeV1Sniffer(`${old}.tier-sniffer.sqlite`, {
          chunk_window_verdicts: [windowRow(subject, oldBody, V1_TIERS.secret, 'first')],
        });
      } else if (reason === 'current') {
        writeV1Ledger(`${stem}.tier-ledger.sqlite`, {
          tier_items: [{ ...ledgerRow(subject), content_tier: V1_TIERS.secret }],
        });
      } else if (reason === 'rule') {
        plantSettingsCopy(paths.root, 'tier-rules.json', {
          rules: [
            {
              id: 'secret-rule',
              strength: 'prior',
              tier: V1_TIERS.secret,
              match: { pathPrefix: locator(subject.id) },
            },
          ],
        });
      } else {
        writeV1SecretLocations(`${stem}.secret-locations.sqlite`, {
          secret_locations: [locationRow(subject, reason === 'sec-releasable' ? 1 : 0)],
        });
      }

      const snapshot = readFixture(paths);
      const { item, settlement, envelope } = yieldedItem(snapshot, subject.id);
      expect(settlement.tier).toBe(LEVEL_SECRET);
      expect(settlement.chunks).toEqual([]);
      expect(settlement.secret_tombstone).toBe(true);
      if (reason === 'older') expect(snapshot.report.secretFromOlderCopyCount).toBe(1);
      expect(item).toEqual({
        external_id: subject.id,
        part: 'files',
        authored_at: Date.parse(TIMESTAMP),
        saved_at: Date.parse(TIMESTAMP),
      });
      expect(envelope.account_external_id).toBe(ACCOUNT);
      expect(envelope.source).toBe('local-files');
      expect(envelope.batch.conversations ?? []).toEqual([]);
      expect(envelope.batch.folders ?? []).toEqual([]);
    }));
}
