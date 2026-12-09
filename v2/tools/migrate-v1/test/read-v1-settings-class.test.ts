import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_SECRET } from '@olympus/memory-core';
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
import { fileScopeApproval, plantSettingsCopy } from './settings-writer-fixtures.ts';

const subject = { id: 'settings-subject' };
const raisedRule = {
  id: 'raises-migration-level',
  strength: 'prior',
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
  });
}

test('Wall 6: conflicting settings, including an earlier empty rules list, stop with paths only', () =>
  withTempDir('l8-conflicting-settings-', (dir) => {
    const { paths } = fixture(dir);
    const original = plantSettingsCopy(paths.root, 'tier-rules.json', { rules: [raisedRule] });
    expect(yieldedItem(readFixture(paths), subject.id).settlement.tier).toBe(LEVEL_SECRET);
    const other = plantSettingsCopy(join(paths.root, 'olympus-config'), 'tier-rules.json', {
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
    const error = refusal(() =>
      createV1Reader(deps as unknown as Parameters<typeof createV1Reader>[0]),
    );
    expect(error).toMatch(/owner.config.dir|settings (?:dir|folder)/i);
  }));

test('Wall 6 audit: the empty copy named in deps cannot drop the other copy’s Secret rule', () =>
  withTempDir('l8-chosen-empty-', (dir) => {
    const { paths } = fixture(dir);
    const chosen = join(paths.root, 'olympus-config');
    plantSettingsCopy(chosen, 'tier-rules.json', { rules: [] });
    plantSettingsCopy(paths.root, 'tier-rules.json', { rules: [raisedRule] });

    const reader = createV1Reader({ ...doorDeps(paths), ownerConfigDir: chosen });
    const { item, settlement } = yieldedItem(reader.readDataRoot(paths.root), subject.id);
    expect([settlement.tier, item.body_text]).toEqual([LEVEL_SECRET, undefined]);
  }));

const levels = [
  { tier: V1_TIERS.low, rank: LEVEL_PRIVATE },
  { tier: V1_TIERS.mid, rank: LEVEL_SECURE },
  { tier: V1_TIERS.secret, rank: LEVEL_SECRET },
] as const;

for (const chosenIndex of [0, 1] as const) {
  test(`Wall 6: generated rules preserve the stricter level on shared and disjoint targets (copy ${chosenIndex + 1} named)`, () =>
    withTempDir('l8-protective-rules-', (dir) => {
      const paths = makePaths(dir);
      const folders = [paths.root, join(paths.root, 'olympus-config')];
      const sameTargets = levels.flatMap((first, a) =>
        levels.map((second, b) => ({ id: `shared-${a}-${b}`, rules: [first, second] })),
      );
      const differentTargets = levels.flatMap((level, index) => [
        { id: `first-only-${index}`, rules: [level, undefined] },
        { id: `second-only-${index}`, rules: [undefined, level] },
      ]);
      const scenarios = [...sameTargets, ...differentTargets];
      const stem = storeStem(paths.root);
      for (const [index, target] of scenarios.entries()) {
        writeV1Store(`${stem}.sqlite`, storeRows(target, BODY, index + 1));
      }
      writeV1Ledger(`${stem}.tier-ledger.sqlite`, { tier_items: scenarios.map(ledgerRow) });
      for (const [index, folder] of folders.entries()) {
        plantSettingsCopy(folder, 'tier-rules.json', {
          rules: scenarios.flatMap(({ id, rules }) => {
            const rule = rules[index];
            return rule
              ? [
                  {
                    id: `copy-${index}-${id}`,
                    strength: 'force',
                    tier: rule.tier,
                    match: { pathPrefix: locator(id) },
                  },
                ]
              : [];
          }),
        });
      }
      const reader = createV1Reader({ ...doorDeps(paths), ownerConfigDir: folders[chosenIndex]! });
      const snapshot = reader.readDataRoot(paths.root);
      const actual = [...snapshot.batches()].flatMap(({ settlements }) => settlements);
      const byId = new Map(actual.map((item) => [item.external_id, item.tier] as const));
      const violations = scenarios.flatMap(({ id, rules }) => {
        const floor = Math.max(...rules.map((rule) => rule?.rank ?? LEVEL_PRIVATE));
        const tier = byId.get(id);
        return tier !== undefined && tier >= floor ? [] : [{ id, floor, tier }];
      });
      expect(violations).toEqual([]);
    }));
}

test('Wall 6: only the named copy can settle a provisional Secure hold to Private', () =>
  withTempDir('l8-named-lowering-rule-', (dir) => {
    const { paths, stem } = fixture(dir);
    const held = { id: 'held-note' };
    writeV1Store(`${stem}.sqlite`, storeRows(held, BODY, 2));
    const other = join(paths.root, 'olympus-config');
    plantSettingsCopy(paths.root, 'tier-rules.json', {
      rules: [
        {
          id: 'lowering-rule',
          strength: 'prior',
          tier: V1_TIERS.low,
          match: { pathPrefix: locator(held.id) },
        },
      ],
    });
    plantSettingsCopy(other, 'tier-rules.json', { rules: [] });

    const read = (ownerConfigDir: string) => {
      const reader = createV1Reader({ ...doorDeps(paths), ownerConfigDir });
      return yieldedItem(reader.readDataRoot(paths.root), held.id).settlement.tier;
    };
    expect(read(paths.root)).toBe(LEVEL_PRIVATE);
    expect(read(other)).toBe(LEVEL_SECURE);
  }));

const settingsPlaces = {
  'tier-rules.json': {
    list: 'rules',
    rule: raisedRule,
  },
  'privacy.json': {
    list: 'rules',
    rule: { kind: 'label', source_id: 'gmail.email', key: 'archive-label', value: 'Archive' },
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
  'sources/ingestion-exclusions.json': {
    list: 'rules',
    rule: {
      id: 'keep-archive-names-only',
      mode: 'metadata_only',
      sources: ['dropbox.files'],
      folder_ids: [{ id: 'archive-folder', name: 'Archive' }],
      reason: 'Fixture owner policy',
    },
  },
} as const;

type SettingsFile = keyof typeof settingsPlaces;
function plantEntries(folder: string, file: SettingsFile, entries: readonly unknown[]) {
  if (file === 'mail-source-scopes.json') {
    return plantSettingsCopy(folder, file, {
      approvals: [],
      ...(entries.length
        ? { carried_owner_rules: { source_id: 'gmail.email', always_private_senders: entries } }
        : {}),
    });
  }
  if (file === 'file-source-scopes.json') {
    return plantSettingsCopy(folder, file, {
      approvals: entries.length
        ? [{ ...fileScopeApproval('dropbox.files', []), selections: entries }]
        : [],
    });
  }
  return plantSettingsCopy(folder, file, { [settingsPlaces[file].list]: entries });
}

test('Add one thing structure: every settings filename in the reader has a fixture', () =>
  withTempDir('l8-settings-inventory-', () => {
    const src = new URL('../src/read/', import.meta.url);
    const known = new Set(Object.keys(settingsPlaces));
    const names = new Set(
      readdirSync(src, { recursive: true, encoding: 'utf8' })
        .filter((file) => file.endsWith('.ts'))
        .flatMap((file) =>
          Array.from(
            readFileSync(new URL(file, src), 'utf8').matchAll(
              /['"]([a-z][a-z.-]*(?:rules|floors|scopes)\.json|privacy\.json|sources\/ingestion-exclusions\.json)['"]/g,
            ),
            (match) => match[1]!,
          ),
        ),
    );
    expect([...names].filter((file) => !known.has(file))).toEqual([]);
    expect([...known].filter((file) => !names.has(file))).toEqual([]);
  }));

for (const file of Object.keys(settingsPlaces) as SettingsFile[]) {
  for (const invalid of ['invalid scalar', { unknown_shape: 'value excluded from diagnostics' }]) {
    const form = typeof invalid === 'string' ? 'scalar' : 'object';
    test(`Wall 6: ${file} refuses an unrecognized ${form} and names its position`, () =>
      withTempDir('l8-invalid-settings-', (dir) => {
        const { paths } = fixture(dir);
        const first = settingsPlaces[file].rule;
        const path = plantEntries(paths.root, file, [first, invalid]);
        const error = refusal(() => output(readFixture(paths)));

        expect(error).toContain(path);
        expect(error).toMatch(/(?:index|position|entry)\D*(?:1|2)\b|\[(?:1|2)\]/i);
        expect(error).not.toMatch(/invalid scalar|unknown_shape|excluded from diagnostics/);
      }));
  }
}

function entryCounts(value: { read: number; yielded: number; noLevel: number } | undefined) {
  if (!value) return undefined;
  const { read, yielded, noLevel } = value;
  return { read, yielded, noLevel };
}

test('Wall 6: report accounts for both a yielded rule and an entry carrying no level', () =>
  withTempDir('l8-settings-outcomes-', (dir) => {
    const { paths } = fixture(dir);
    const privacy = plantEntries(paths.root, 'privacy.json', [
      settingsPlaces['privacy.json'].rule,
    ]);
    const scopes = plantEntries(paths.root, 'file-source-scopes.json', [
      settingsPlaces['file-source-scopes.json'].rule,
    ]);
    const snapshot = readFixture(paths);
    output(snapshot);
    const report = snapshot.report as typeof snapshot.report & {
      settingsEntryCounts?: Readonly<
        Record<string, { read: number; yielded: number; noLevel: number }>
      >;
    };
    expect(snapshot.ownerRules).toHaveLength(1);
    expect({
      privacy: entryCounts(report.settingsEntryCounts?.[realpathSync(privacy)]),
      scopes: entryCounts(report.settingsEntryCounts?.[realpathSync(scopes)]),
    }).toEqual({
      privacy: { read: 1, yielded: 1, noLevel: 0 },
      scopes: { read: 1, yielded: 0, noLevel: 1 },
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
        plantEntries(original, file, entries);
        const baseline = output(read());
        plantEntries(duplicate, file, entries);
        expect(output(read())).toBe(baseline);
      }));
  }
}

test('Add one thing: an empty optional settings file with no competing copy keeps the yield identical', () =>
  withTempDir('l8-empty-optional-settings-', (dir) => {
    const { paths } = fixture(dir);
    const baseline = output(readFixture(paths));
    for (const file of Object.keys(settingsPlaces) as SettingsFile[]) {
      plantEntries(paths.root, file, []);
      expect(output(readFixture(paths))).toBe(baseline);
    }
  }));
