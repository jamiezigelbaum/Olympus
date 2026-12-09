import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { LEVEL_SECURE, LEVEL_SECRET } from '@olympus/memory-core';
import { V1_TIERS } from '../../../proving-ground/archive/v1-names.ts';
import {
  writeV1Ledger,
  writeV1NamedFile,
  writeV1OwnerConfig,
  writeV1Root,
  writeV1Store,
} from '../../../proving-ground/archive/v1-writer.ts';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { createV1Reader } from '../src/read/index.ts';
import {
  BODY,
  CONVERSATION,
  TIMESTAMP,
  doorDeps,
  keyed,
  ledgerRow,
  locator,
  makePaths,
  readFixture,
  refusal,
  storeRows,
  storeStem,
  yieldedItem,
} from './reader-door-fixtures.ts';

const subject = { id: 'settings-subject' };
const raisedRule = {
  id: 'raises-migration-level',
  tier: V1_TIERS.secret,
  match: { pathPrefix: locator(subject.id) },
};

function fixture(dir: string, root?: string) {
  const paths = makePaths(dir);
  const selectedPaths = root ? { ...paths, root } : paths;
  const stem = storeStem(selectedPaths.root);
  writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
  writeV1Ledger(`${stem}.tier-ledger.sqlite`, { tier_items: [ledgerRow(subject)] });
  return { paths: selectedPaths, stem };
}

function output(snapshot: ReturnType<typeof readFixture>) {
  return JSON.stringify({
    batches: [...snapshot.batches()],
    ownerRules: snapshot.ownerRules,
    people: snapshot.people,
  });
}

test('Wall 6: conflicting settings, including an earlier empty rules list, stop with paths only', () =>
  withTempDir('l8-conflicting-settings-', (dir) => {
    const { paths } = fixture(dir);
    const original = writeV1OwnerConfig(paths.root, 'tier-rules.json', { rules: [raisedRule] });
    expect(yieldedItem(readFixture(paths), subject.id).settlement.tier).toBe(LEVEL_SECRET);
    const other = writeV1OwnerConfig(join(paths.root, 'olympus-config'), 'tier-rules.json', {
      rules: [],
    });

    const error = refusal(() => output(readFixture(paths)));
    expect([error.includes(original), error.includes(other)]).toEqual([true, true]);
    expect(error).not.toContain(raisedRule.id);
    expect(error).not.toContain(raisedRule.match.pathPrefix);
  }));

test('Wall 6: an explicit settings path or null is required at construction', () =>
  withTempDir('l8-settings-dependency-', (dir) => {
    const { ownerConfigDir: _omitted, ...deps } = doorDeps(makePaths(dir));
    const error = refusal(() => createV1Reader(deps as Parameters<typeof createV1Reader>[0]));
    expect(error).toMatch(/owner.config.dir|settings (?:dir|folder)/i);
  }));

test('Wall 6: the named settings folder wins and other copies are counted but never applied', () =>
  withTempDir('l8-selected-settings-', (dir) => {
    const { paths } = fixture(dir);
    const selected = join(paths.root, 'selected-settings');
    writeV1OwnerConfig(selected, 'tier-rules.json', { rules: [] });
    const read = () => {
      const deps = { ...doorDeps(paths), ownerConfigDir: selected };
      return createV1Reader(deps).readDataRoot(paths.root);
    };
    const baseline = output(read());
    const ignored = writeV1OwnerConfig(paths.root, 'tier-rules.json', {
      rules: [raisedRule, { ...raisedRule, id: 'keeps-migration-level', tier: V1_TIERS.low }],
    });
    const unreadable = writeV1NamedFile(join(paths.root, 'olympus-config', 'tier-rules.json'), '{');

    const snapshot = read();
    expect(output(snapshot)).toBe(baseline);
    const report = snapshot.report as typeof snapshot.report & {
      ignoredSettingsCopies?: readonly (
        | { path: string; entries: number; levelRaises: number }
        | { path: string; readable: false }
      )[];
    };
    expect(
      [...(report.ignoredSettingsCopies ?? [])].sort((a, b) => a.path.localeCompare(b.path)),
    ).toEqual(
      [
        { path: realpathSync(unreadable), readable: false },
        { path: realpathSync(ignored), entries: 2, levelRaises: 1 },
      ].sort((a, b) => a.path.localeCompare(b.path)),
    );
  }));

const settingsPlaces = {
  'tier-rules.json': {
    list: 'rules',
    rule: raisedRule,
  },
  'privacy.json': {
    list: 'rules',
    rule: { kind: 'label', key: 'archive-label' },
  },
  'chat-floors.json': {
    list: 'floors',
    rule: { chat: CONVERSATION, tier: V1_TIERS.mid },
  },
  'mail-source-scopes.json': {
    list: 'always_private_senders',
    rule: 'sender@example.invalid',
  },
  'file-source-scopes.json': {
    list: 'selections',
    rule: { key: 'archive-folder', state: 'metadata_only' },
  },
} as const;

type SettingsFile = keyof typeof settingsPlaces;
function writeSettings(folder: string, file: SettingsFile, entries: readonly unknown[]) {
  const list = { [settingsPlaces[file].list]: entries };
  const doc = file === 'mail-source-scopes.json' ? { mail_scope: list } : list;
  return file === 'file-source-scopes.json'
    ? writeV1NamedFile(join(folder, file), JSON.stringify(doc, null, 2) + '\n')
    : writeV1OwnerConfig(folder, file, doc);
}

test('Add one thing structure: every settings filename in the reader has a fixture', () => {
  const src = new URL('../src/read/', import.meta.url);
  const known = new Set(Object.keys(settingsPlaces));
  const names = new Set(
    readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .flatMap((file) =>
        Array.from(
          readFileSync(new URL(file, src), 'utf8').matchAll(
            /['"]([a-z][a-z.-]*(?:rules|floors|scopes)\.json|privacy\.json)['"]/g,
          ),
          (match) => match[1]!,
        ),
      ),
  );
  expect([...names].filter((file) => !known.has(file))).toEqual([]);
  expect([...known].filter((file) => !names.has(file))).toEqual([]);
});

for (const file of Object.keys(settingsPlaces) as SettingsFile[]) {
  for (const invalid of ['invalid scalar', { unknown_shape: 'value excluded from diagnostics' }]) {
    const form = typeof invalid === 'string' ? 'scalar' : 'object';
    test(`Wall 6: ${file} refuses an unrecognized ${form} and names its position`, () =>
      withTempDir('l8-invalid-settings-', (dir) => {
        const { paths } = fixture(dir);
        const first = settingsPlaces[file].rule;
        const path = writeSettings(paths.root, file, [first, invalid]);
        const error = refusal(() => output(readFixture(paths)));

        expect(error).toContain(path);
        expect(error).toMatch(/(?:index|position|entry)\D*(?:1|2)\b|\[(?:1|2)\]/i);
        expect(error).not.toMatch(/invalid scalar|unknown_shape|excluded from diagnostics/);
      }));
  }
}

test('Wall 6: report accounts for both a yielded rule and an entry carrying no level', () =>
  withTempDir('l8-settings-outcomes-', (dir) => {
    const { paths } = fixture(dir);
    const privacy = writeSettings(paths.root, 'privacy.json', [
      settingsPlaces['privacy.json'].rule,
    ]);
    const scopes = writeSettings(paths.root, 'file-source-scopes.json', [
      settingsPlaces['file-source-scopes.json'].rule,
    ]);
    const snapshot = readFixture(paths);
    output(snapshot);
    const report = snapshot.report as typeof snapshot.report & {
      settingsEntryCounts?: Readonly<
        Record<string, { read: number; yielded: number; noLevel: number; notUnderstood: number }>
      >;
    };
    expect(snapshot.ownerRules).toHaveLength(1);
    expect({
      privacy: report.settingsEntryCounts?.[realpathSync(privacy)],
      scopes: report.settingsEntryCounts?.[realpathSync(scopes)],
    }).toEqual({
      privacy: { read: 1, yielded: 1, noLevel: 0, notUnderstood: 0 },
      scopes: { read: 1, yielded: 0, noLevel: 1, notUnderstood: 0 },
    });
  }));

test('Wall 6: an unparseable manual choice is counted and claims Secure for its item', () =>
  withTempDir('l8-manual-choice-unreadable-', (dir) => {
    const { paths, stem } = fixture(dir);
    const source = `${stem}.tier-ledger.sqlite`;
    writeV1Ledger(source, {
      tier_overrides: [{ ...keyed(subject), override_json: '{', set_at: TIMESTAMP }],
    });
    const snapshot = readFixture(paths);
    expect(yieldedItem(snapshot, subject.id).settlement.tier).toBe(LEVEL_SECURE);
    const report = snapshot.report as typeof snapshot.report & {
      manualChoiceCounts?: {
        read: number;
        yielded: number;
        noLevel: number;
        notUnderstood: number;
      };
    };
    expect(report.manualChoiceCounts).toEqual({
      read: 1,
      yielded: 0,
      noLevel: 0,
      notUnderstood: 1,
    });
  }));

// v1 owner-config-read.ts and the reader's config lookup include both in-root
// locations, the two legacy home locations, and the caller-selected settings folder.
for (const file of Object.keys(settingsPlaces) as SettingsFile[]) {
  for (const location of ['olympus-config', '.olympus', '.config/olympus', 'chosen']) {
    test(`Add one thing: a byte-identical ${file} in ${location} keeps the yield identical`, () =>
      withTempDir('l8-identical-settings-', (dir) => {
        const home = join(dir, 'archive-home');
        const root = writeV1Root(join(home, '.local/share/openclaw/olympus'));
        const duplicateDir =
          location === 'olympus-config' || location === 'chosen'
            ? join(root, location)
            : join(home, location);
        writeV1Root(duplicateDir);
        const { paths } = fixture(dir, root);
        const deps = {
          ...doorDeps(paths),
          ownerConfigDir: location === 'chosen' ? duplicateDir : null,
        };
        const read = () => createV1Reader(deps).readDataRoot(root);
        const entries = [settingsPlaces[file].rule];
        const original = location === 'chosen' ? duplicateDir : root;
        const duplicate = location === 'chosen' ? root : duplicateDir;
        writeSettings(original, file, entries);
        const baseline = output(read());
        writeSettings(duplicate, file, entries);
        expect(output(read())).toBe(baseline);
      }));
  }
}

test('Add one thing: an empty optional settings file with no competing copy keeps the yield identical', () =>
  withTempDir('l8-empty-optional-settings-', (dir) => {
    const { paths } = fixture(dir);
    const baseline = output(readFixture(paths));
    for (const file of Object.keys(settingsPlaces) as SettingsFile[]) {
      writeSettings(paths.root, file, []);
      expect(output(readFixture(paths))).toBe(baseline);
    }
  }));
