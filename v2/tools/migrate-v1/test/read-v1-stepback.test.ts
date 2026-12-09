import { fixtureAudio, writeReaderArchive } from './archive-with-audio.ts';
import { mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type Level,
  type UpsertOwnerRuleInput,
} from '@olympus/memory-core';
import { SeededRng } from '../../../proving-ground/archive/util.ts';
import { V1_TIERS } from '../../../proving-ground/archive/v1-names.ts';
import { buildCanaries } from '../../../proving-ground/archive/world.ts';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import { createV1Reader, type ReadV1Options, type V1DataRootSnapshot } from '../src/read/index.ts';
import { plantSettingsCopy } from './settings-writer-fixtures.ts';

const LOCAL_SOURCE = 'local.files';
const RULE_TARGET = 'files/scanned-receipt-2026.pdf';
const LEGACY_BY_LEVEL: Readonly<Record<Level, string>> = {
  [LEVEL_PRIVATE]: V1_TIERS.low,
  [LEVEL_SECURE]: V1_TIERS.mid,
  20: V1_TIERS.mid,
  [LEVEL_SECRET]: V1_TIERS.secret,
};

async function makeArchive(dir: string) {
  const rng = new SeededRng(42);
  const canaries = buildCanaries(rng);
  const archive = join(dir, 'v1-data');
  await writeReaderArchive(dir, { v1Root: archive, rng, scale: 'small', canaries }, fixtureAudio);
  const workDir = join(dir, 'reader-work');
  mkdirSync(workDir, { mode: 0o700 });
  const defaultV2Dir = join(dir, 'v2-data');
  mkdirSync(defaultV2Dir);

  function readRoot(
    root: string,
    options: ReadV1Options & { readonly v2DataDir?: string } = {},
  ): V1DataRootSnapshot {
    const { v2DataDir, ...readOpts } = options;
    const reader = createV1Reader({
      limits: DEFAULT_LIMITS,
      v1Roots: [root],
      workDir,
      v2DataDir: v2DataDir ?? defaultV2Dir,
      ownerConfigDir: null,
    });
    return reader.readDataRoot(root, readOpts);
  }

  const readLocal = (root: string) => readRoot(root, { v1Sources: [LOCAL_SOURCE] });
  return { dir, archive, readRoot, readLocal };
}

function archiveTest(
  name: string,
  run: (archive: Awaited<ReturnType<typeof makeArchive>>) => void,
) {
  test(name, () => withTempDir('olympus-l8-stepback-', async (dir) => run(await makeArchive(dir))));
}

function localItem(snapshot: V1DataRootSnapshot, id: string) {
  for (const { batch, settlements } of snapshot.batches()) {
    const item = batch.items.find(({ external_id }) => external_id === id);
    const settlement = settlements.find(({ external_id }) => external_id === id);
    if (item && settlement) return { item, settlement };
  }
  return fail(`Missing archive item ${id}`);
}

function plantPathRule(archive: string, target: string, tier: Level) {
  plantSettingsCopy(join(archive, 'olympus-config'), 'tier-rules.json', {
    rules: [
      {
        id: 'class-rule-floor',
        tier: LEGACY_BY_LEVEL[tier],
        strength: 'force',
        match: { pathPrefix: target },
      },
    ],
  });
}

archiveTest(
  'Wall 1: a Secure claim about an older copy is a floor and stays pending',
  (fixture) => {
    const { archive, readLocal } = fixture;
    const snapshot = readLocal(archive);
    const older = localItem(snapshot, 'case-long-excerpt-zero');
    expect(older.settlement.tier).toBe(LEVEL_SECURE);
    expect(older.settlement.rejudge_pending).toBe(true);
    expect(older.item.body_text).toBeTruthy();

    // A complete low rule clears an ordinary hold. The older Secure copy must still set a floor.
    const olderLocator = older.item.canonical_url;
    if (!olderLocator) fail('Expected a locator for the older-copy fixture');
    plantPathRule(archive, olderLocator, LEVEL_PRIVATE);
    const { settlement } = localItem(readLocal(archive), 'case-long-excerpt-zero');
    expect(settlement.tier).toBe(LEVEL_SECURE);
    expect(settlement.rejudge_pending).toBe(true);
  },
);

archiveTest('Wall 1: a current Secure claim settles above a lower copy', (fixture) => {
  const { archive, readLocal } = fixture;
  const snapshot = readLocal(archive);
  const current = localItem(snapshot, 'case-dual-store');
  expect(current.settlement.tier).toBe(LEVEL_SECURE);
  expect(current.settlement.rejudge_pending).toBe(false);
});

archiveTest('Wall 1: a manual item choice is yielded as a frozen owner-rule input', (fixture) => {
  const { archive, readLocal } = fixture;
  const snapshot = readLocal(archive);
  expect(localItem(snapshot, 'case-long-manual').settlement.tier).toBe(LEVEL_PRIVATE);
  const itemRules: UpsertOwnerRuleInput[] = snapshot.ownerRules.map(({ ruleInput }) => ruleInput);
  expect(
    itemRules.some(
      (rule) =>
        rule.target_kind === 'item' &&
        rule.rule_kind === 'tier' &&
        rule.tier === LEVEL_PRIVATE &&
        rule.source_origin === 'migrator',
    ),
  ).toBe(true);
});

for (const [direction, tier] of [
  ['lowest', LEVEL_PRIVATE],
  ['Secure', LEVEL_SECURE],
  ['Secret', LEVEL_SECRET],
] as const) {
  archiveTest(
    `Wall 1: a matching ${direction} rule is yielded and sets a floor over stale low evidence`,
    (fixture) => {
      const { archive, readLocal } = fixture;
      const current = localItem(readLocal(archive), 'lf-scan-pdf');
      expect(current.settlement.tier).toBe(LEVEL_PRIVATE);
      expect(current.item.canonical_url).toBe(RULE_TARGET);
      plantPathRule(archive, RULE_TARGET, tier);
      const snapshot = readLocal(archive);
      const decision = snapshot.ownerRules.find(
        ({ ruleInput }) => ruleInput.id === 'class-rule-floor',
      )?.ruleInput;
      expect(decision?.tier).toBe(tier);
      expect(decision?.target_id).toBe(RULE_TARGET);
      const { item, settlement } = localItem(snapshot, 'lf-scan-pdf');
      expect(settlement.tier).toBe(tier);
      expect(settlement.rejudge_pending).toBe(false);
      if (tier === LEVEL_SECRET) {
        expect(settlement.secret_tombstone).toBe(true);
        expect(settlement.chunks).toEqual([]);
        expect(item.body_text ?? null).toBeNull();
        expect(item.title ?? null).toBeNull();
        expect(item.canonical_url ?? null).toBeNull();
        expect(item.conversation_external_id ?? null).toBeNull();
      }
    },
  );
}

archiveTest('Wall 3: a caller root symlink is pinned before the first open', (fixture) => {
  const { dir, archive, readRoot, readLocal } = fixture;
  const alternate = join(dir, 'other-install');
  const link = join(dir, 'moved-install');
  mkdirSync(alternate);
  symlinkSync(archive, link, 'dir');
  const expected = localItem(readLocal(archive), 'lf-scan-pdf');
  expect(localItem(readLocal(link), 'lf-scan-pdf')).toEqual(expected);

  const opened: string[] = [];
  const snapshot = readRoot(link, {
    v1Sources: [LOCAL_SOURCE],
    onReadPath(path) {
      opened.push(path);
      if (opened.length === 1) {
        unlinkSync(link);
        symlinkSync(alternate, link, 'dir');
      }
    },
  });
  const result = [...snapshot.batches()];
  expect(opened[0]).toBe(realpathSync(join(archive, 'olympus-config', 'tier-rules.json')));
  const item = result
    .flatMap(({ batch }) => batch.items)
    .find(({ external_id }) => external_id === expected.item.external_id);
  expect(item).toEqual(expected.item);
});

type RootReport = {
  readonly roots?: readonly string[];
  readonly skippedRoots?: readonly string[];
};

archiveTest('Wall 3: reports both the real caller root and real discovered roots', (fixture) => {
  const { dir, archive, readRoot } = fixture;
  const home = join(dir, 'report-home');
  const root = join(home, '.local', 'share', 'openclaw', 'olympus');
  const config = join(home, '.olympus');
  mkdirSync(root, { recursive: true });
  mkdirSync(config);
  const rules = JSON.parse(
    readFileSync(join(archive, 'olympus-config', 'tier-rules.json'), 'utf8'),
  );
  plantSettingsCopy(config, 'tier-rules.json', { exact: rules });
  const link = join(home, 'named-install');
  symlinkSync(root, link, 'dir');

  const discovered: RootReport = readRoot(root) as V1DataRootSnapshot & RootReport;
  const named: RootReport = readRoot(link) as V1DataRootSnapshot & RootReport;
  expect(discovered.roots?.slice().sort()).toEqual(
    [realpathSync(root), realpathSync(config)].sort(),
  );
  expect(named.roots).toContain(realpathSync(root));
  expect(named.roots).toEqual(named.roots?.map((path) => realpathSync(path)));
});

archiveTest(
  'Wall 3: an automatically discovered config symlink is skipped and reported',
  (fixture) => {
    const { dir, archive, readRoot } = fixture;
    const home = join(dir, 'symlink-home');
    const root = join(home, '.local', 'share', 'openclaw', 'olympus');
    const discovered = join(home, '.olympus');
    mkdirSync(root, { recursive: true });
    symlinkSync(join(archive, 'olympus-config'), discovered, 'dir');
    const opened: string[] = [];
    const snapshot = readRoot(root, {
      onReadPath: (path) => opened.push(path),
    }) as V1DataRootSnapshot & RootReport;
    expect(opened).toEqual([]);
    expect(snapshot.ownerRules).toEqual([]);
    expect(snapshot.skippedRoots).toContain(join(realpathSync(home), '.olympus'));
  },
);

for (const relation of [
  'equals',
  'contains',
  'lies inside',
  'has a discovered root inside',
] as const) {
  archiveTest(
    `Wall 3: refuses a v1 root whose real path ${relation} the v2 data folder`,
    (fixture) => {
      const { dir, readRoot } = fixture;
      const parent = join(dir, `overlap-${relation}`);
      const child = join(parent, 'nested');
      mkdirSync(child, { recursive: true });
      let v1 = relation === 'lies inside' ? child : parent;
      let v2 = relation === 'contains' ? child : parent;
      if (relation === 'has a discovered root inside') {
        v1 = join(parent, '.local', 'share', 'openclaw', 'olympus');
        v2 = join(parent, '.config');
        mkdirSync(v1, { recursive: true });
        mkdirSync(join(v2, 'olympus'), { recursive: true });
      }
      const alias = join(dir, `alias-${relation}`);
      symlinkSync(v1, alias, 'dir');
      const discoversRoots = relation === 'has a discovered root inside';
      const overlappingRoot = discoversRoots ? join(v2, 'olympus') : v1;

      const opened: string[] = [];
      let message: string | undefined;
      try {
        const snapshot = readRoot(discoversRoots ? v1 : alias, {
          v2DataDir: v2,
          onReadPath: (path) => opened.push(path),
        });
        [...snapshot.batches()];
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        message = error.message;
      }
      expect(message).toBeDefined();
      expect(message).toContain(realpathSync(overlappingRoot));
      expect(message).toContain(realpathSync(v2));
      expect(opened).toEqual([]);
    },
  );
}
