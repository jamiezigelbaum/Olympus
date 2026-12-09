import { realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { LEVEL_PRIVATE, LEVEL_SECRET } from '@olympus/memory-core';
import { V1_TIERS } from '../../../proving-ground/archive/v1-names.ts';
import {
  writeV1Ledger,
  writeV1Root,
  writeV1Store,
} from '../../../proving-ground/archive/v1-writer.ts';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { createV1Reader } from '../src/read/index.ts';
import {
  BODY,
  doorDeps,
  ledgerRow,
  locator,
  makePaths,
  refusal,
  storeRows,
  storeStem,
  yieldedItem,
} from './reader-door-fixtures.ts';
import { plantSettingsCopy } from './settings-writer-fixtures.ts';

const subject = { id: 'legacy-file' };
const secretRule = {
  id: 'fixture-secret',
  strength: 'prior',
  tier: V1_TIERS.secret,
  match: { pathPrefix: locator(subject.id) },
};

function fixture(dir: string) {
  const paths = makePaths(dir);
  const stem = storeStem(paths.root);
  writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
  writeV1Ledger(`${stem}.tier-ledger.sqlite`, { tier_items: [ledgerRow(subject)] });
  return paths;
}

function readWithLegacyOptions(
  reader: ReturnType<typeof createV1Reader>,
  root: string,
  options: Record<string, string>,
) {
  // Exercise an untyped caller even after the path options leave the public type.
  return Reflect.apply(reader.readDataRoot, reader, [root, options]) as ReturnType<
    typeof reader.readDataRoot
  >;
}

test('Wall 5 audit: a per-call empty owner config cannot override the folder named in deps', () =>
  withTempDir('l8-config-override-', (dir) => {
    const paths = fixture(dir);
    const empty = join(paths.root, 'olympus-config');
    plantSettingsCopy(paths.root, 'tier-rules.json', { rules: [secretRule] });
    plantSettingsCopy(empty, 'tier-rules.json', { rules: [] });
    const reader = createV1Reader({ ...doorDeps(paths), ownerConfigDir: paths.root });

    let snapshot: ReturnType<typeof reader.readDataRoot> | undefined;
    const error = refusal(() => {
      snapshot = readWithLegacyOptions(reader, paths.root, { ownerConfigDir: empty });
    });
    if (error) {
      expect(error).toMatch(/option|ownerConfigDir/i);
      return;
    }
    const { item, settlement } = yieldedItem(snapshot!, subject.id);
    expect([settlement.tier, item.body_text]).toEqual([LEVEL_SECRET, undefined]);
  }));

test('Wall 5: an untyped per-call settings path cannot supply a lowering rule', () =>
  withTempDir('l8-lowering-override-', (dir) => {
    const paths = fixture(dir);
    const held = { id: 'held-note' };
    writeV1Store(`${storeStem(paths.root)}.sqlite`, storeRows(held, BODY, 2));
    const alternative = join(paths.root, 'olympus-config');
    plantSettingsCopy(paths.root, 'tier-rules.json', { rules: [] });
    plantSettingsCopy(alternative, 'tier-rules.json', {
      rules: [{ ...secretRule, tier: V1_TIERS.low, match: { pathPrefix: locator(held.id) } }],
    });
    const reader = createV1Reader({ ...doorDeps(paths), ownerConfigDir: paths.root });
    const baseline = yieldedItem(reader.readDataRoot(paths.root), held.id).settlement.tier;

    let snapshot: ReturnType<typeof reader.readDataRoot> | undefined;
    const error = refusal(() => {
      snapshot = readWithLegacyOptions(reader, paths.root, { ownerConfigDir: alternative });
    });
    if (error) {
      expect(error).toMatch(/option|ownerConfigDir/i);
      return;
    }
    expect(yieldedItem(snapshot!, held.id).settlement.tier).toBe(baseline);
  }));

test('Wall 5: deps freezes the named settings folder outside the primary root', () =>
  withTempDir('l8-explicit-settings-folder-', (dir) => {
    const paths = fixture(dir);
    const ownerConfigDir = join(dir, 'archive-settings');
    plantSettingsCopy(ownerConfigDir, 'tier-rules.json', { rules: [secretRule] });
    const reader = createV1Reader({ ...doorDeps(paths), ownerConfigDir });
    const snapshot = reader.readDataRoot(paths.root);
    expect(snapshot.report.roots).toContain(realpathSync(ownerConfigDir));
    expect(yieldedItem(snapshot, subject.id).settlement.tier).toBe(LEVEL_SECRET);
  }));

test('Wall 5: the home named in deps supplies settings from its frozen config location', () =>
  withTempDir('l8-explicit-legacy-home-', (dir) => {
    const paths = fixture(dir);
    const homeDir = writeV1Root(join(dir, 'archive-home'));
    const config = join(homeDir, '.olympus');
    plantSettingsCopy(config, 'tier-rules.json', { rules: [secretRule] });
    const deps = { ...doorDeps(paths), homeDir };
    const reader = createV1Reader(deps);
    const snapshot = reader.readDataRoot(paths.root);
    expect(yieldedItem(snapshot, subject.id).settlement.tier).toBe(LEVEL_SECRET);
    expect(
      snapshot.report.roots.some(
        (root) => root === realpathSync(homeDir) || root === realpathSync(config),
      ),
    ).toBe(true);
  }));

test('Wall 5: deps freezes the named WhatsApp state location', () =>
  withTempDir('l8-explicit-whatsapp-state-', (dir) => {
    const paths = fixture(dir);
    const whatsappStateDir = writeV1Root(join(dir, 'archive-whatsapp'));
    const message = { id: 'archive-message', provider: 'whatsapp' };
    writeV1Store(join(whatsappStateDir, 'connector-store-internal.db'), storeRows(message, BODY));

    const deps = { ...doorDeps(paths), whatsappStateDir };
    const reader = createV1Reader(deps);
    const snapshot = reader.readDataRoot(paths.root);
    expect(snapshot.report.roots).toContain(realpathSync(whatsappStateDir));
    expect(yieldedItem(snapshot, message.id).item.body_text).toBe(BODY);
  }));

test('Wall 5: a call cannot supply a second v2 data folder', () =>
  withTempDir('l8-call-only-v2-path-', (dir) => {
    const paths = fixture(dir);
    const reader = createV1Reader(doorDeps(paths));
    let snapshot: ReturnType<typeof reader.readDataRoot> | undefined;
    const error = refusal(() => {
      snapshot = readWithLegacyOptions(reader, paths.root, { v2DataDir: paths.root });
    });
    if (error) {
      expect(error).toMatch(/option|v2DataDir/i);
      return;
    }
    expect(yieldedItem(snapshot!, subject.id).item.body_text).toBe(BODY);
  }));

for (const option of ['homeDir', 'whatsappStateDir'] as const) {
  test(`Wall 5: readDataRoot cannot add a ${option} to the frozen read places`, () =>
    withTempDir('l8-per-call-path-', (dir) => {
      const paths = fixture(dir);
      const alternate = writeV1Root(join(paths.root, 'call-only-path'));
      plantSettingsCopy(join(alternate, '.olympus'), 'tier-rules.json', { rules: [secretRule] });
      const message = { id: 'call-only-message', provider: 'whatsapp' };
      writeV1Store(join(alternate, 'connector-store-internal.db'), storeRows(message, BODY));
      const deps = { ...doorDeps(paths), homeDir: null, whatsappStateDir: null };
      const reader = createV1Reader(deps);

      let snapshot: ReturnType<typeof reader.readDataRoot> | undefined;
      const error = refusal(() => {
        snapshot = readWithLegacyOptions(reader, paths.root, { [option]: alternate });
      });
      if (error) {
        expect(error).toMatch(new RegExp(`option|${option}`, 'i'));
        return;
      }
      const batches = [...snapshot!.batches()];
      const ids = batches.flatMap(({ batch }) => batch.items.map((item) => item.external_id));
      expect(ids).toEqual([subject.id]);
      expect(batches[0]?.settlements[0]?.tier).toBe(LEVEL_PRIVATE);
    }));
}

test('Wall 5: readDataRoot selects a named root, even when an unlisted child is readable', () =>
  withTempDir('l8-unlisted-root-', (dir) => {
    const paths = fixture(dir);
    const child = writeV1Root(join(paths.root, 'unlisted-install'));
    writeV1Store(`${storeStem(child)}.sqlite`, storeRows(subject, BODY));
    const reader = createV1Reader(doorDeps(paths));
    const error = refusal(() => [...reader.readDataRoot(child).batches()]);
    expect(error).toMatch(/root|allowlist/i);
  }));

for (const key of [
  'v1Roots',
  'workDir',
  'v2DataDir',
  'ownerConfigDir',
  'homeDir',
  'whatsappStateDir',
] as const) {
  test(`Wall 5: deps refuses a relative ${key}`, () =>
    withTempDir('l8-relative-dependency-', (dir) => {
      const paths = makePaths(dir);
      const settings = writeV1Root(join(paths.root, 'olympus-config'));
      const deps = {
        ...doorDeps(paths),
        ownerConfigDir: settings,
        homeDir: settings,
        whatsappStateDir: settings,
      };
      const local = relative(process.cwd(), key === 'v1Roots' ? paths.root : deps[key]);
      const input = { ...deps, [key]: key === 'v1Roots' ? [local] : local };
      expect(() => createV1Reader(input)).toThrow(/absolute|relative/i);
    }));
}

test('Wall 5: readDataRoot refuses a relative root selector', () =>
  withTempDir('l8-relative-selector-', (dir) => {
    const paths = makePaths(dir);
    const reader = createV1Reader(doorDeps(paths));
    const selector = relative(process.cwd(), paths.root);
    expect(() => reader.readDataRoot(selector)).toThrow(/absolute|relative/i);
  }));
