import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type Level,
  type UpsertOwnerRuleInput,
} from '@olympus/memory-core';
import { afterAll, beforeAll, expect, fail, makeTempDir, test } from '../../../testkit.ts';
import { readV1DataRoot, V1_LEDGER_TIER_MAP, type V1DataRootSnapshot } from '../src/read/index.ts';

const LOCAL_SOURCE = 'local.files';
const RULE_TARGET = 'files/scanned-receipt-2026.pdf';
const GENERATE_ARCHIVE = fileURLToPath(
  new URL('../../../proving-ground/archive/generate.ts', import.meta.url),
);

let temp: Awaited<ReturnType<typeof makeTempDir>>;
let archive: string;

beforeAll(async () => {
  temp = await makeTempDir('olympus-l8-stepback-');
  execFileSync(process.execPath, [
    GENERATE_ARCHIVE,
    '--seed',
    '42',
    '--scale',
    'small',
    '--out',
    temp.dir,
  ]);
  archive = join(temp.dir, 'v1-data');
});

afterAll(async () => {
  await temp?.cleanup();
});

function readLocal(root: string) {
  return readV1DataRoot(root, { v1Sources: [LOCAL_SOURCE] });
}

function localItem(snapshot: V1DataRootSnapshot, id: string) {
  for (const { batch, settlements } of snapshot.batches()) {
    const item = batch.items.find(({ external_id }) => external_id === id);
    const settlement = settlements.find(({ external_id }) => external_id === id);
    if (item && settlement) return { item, settlement };
  }
  return fail(`Missing archive item ${id}`);
}

function withPathRule(target: string, tier: Level, run: () => void) {
  const file = join(archive, 'olympus-config', 'tier-rules.json');
  const savedRules = readFileSync(file);
  const legacyTier = Object.keys(V1_LEDGER_TIER_MAP).find(
    (key) => V1_LEDGER_TIER_MAP[key] === tier,
  );
  if (!legacyTier) fail(`No v1 encoding for level ${tier}`);
  try {
    writeFileSync(
      file,
      JSON.stringify({
        rules: [
          {
            id: 'class-rule-floor',
            tier: legacyTier,
            strength: 'force',
            match: { pathPrefix: target },
          },
        ],
      }),
    );
    run();
  } finally {
    writeFileSync(file, savedRules);
  }
}

test('Wall 1: a Secure claim about an older copy is a floor and stays pending', () => {
  const snapshot = readLocal(archive);
  const older = localItem(snapshot, 'case-long-excerpt-zero');
  expect(older.settlement.tier).toBe(LEVEL_SECURE);
  expect(older.settlement.rejudge_pending).toBe(true);
  expect(older.item.body_text).toBeTruthy();

  // A complete low rule clears an ordinary hold. The older Secure copy must still set a floor.
  const olderLocator = older.item.canonical_url;
  if (!olderLocator) fail('Expected a locator for the older-copy fixture');
  withPathRule(olderLocator, LEVEL_PRIVATE, () => {
    const { settlement } = localItem(readLocal(archive), 'case-long-excerpt-zero');
    expect(settlement.tier).toBe(LEVEL_SECURE);
    expect(settlement.rejudge_pending).toBe(true);
  });
});

test('Wall 1: a current Secure claim settles above a lower copy', () => {
  const snapshot = readLocal(archive);
  const current = localItem(snapshot, 'case-dual-store');
  expect(current.settlement.tier).toBe(LEVEL_SECURE);
  expect(current.settlement.rejudge_pending).toBe(false);
});

test('Wall 1: a manual item choice is yielded as a frozen owner-rule input', () => {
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
  test(`Wall 1: a matching ${direction} rule is yielded and sets a floor over stale low evidence`, () => {
    const current = localItem(readLocal(archive), 'lf-scan-pdf');
    expect(current.settlement.tier).toBe(LEVEL_PRIVATE);
    expect(current.item.canonical_url).toBe(RULE_TARGET);
    withPathRule(RULE_TARGET, tier, () => {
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
    });
  });
}

test('Wall 3: a caller root symlink is pinned before the first open', () => {
  const alternate = join(temp.dir, 'other-install');
  const link = join(temp.dir, 'moved-install');
  mkdirSync(alternate);
  symlinkSync(archive, link, 'dir');
  const expected = localItem(readLocal(archive), 'lf-scan-pdf');
  expect(localItem(readLocal(link), 'lf-scan-pdf')).toEqual(expected);

  const opened: string[] = [];
  const snapshot = readV1DataRoot(link, {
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

test('Wall 3: reports both the real caller root and real discovered roots', () => {
  const home = join(temp.dir, 'report-home');
  const root = join(home, '.local', 'share', 'openclaw', 'olympus');
  const config = join(home, '.olympus');
  mkdirSync(root, { recursive: true });
  mkdirSync(config);
  copyFileSync(join(archive, 'olympus-config', 'tier-rules.json'), join(config, 'tier-rules.json'));
  const link = join(home, 'named-install');
  symlinkSync(root, link, 'dir');

  const discovered: RootReport = readV1DataRoot(root) as V1DataRootSnapshot & RootReport;
  const named: RootReport = readV1DataRoot(link) as V1DataRootSnapshot & RootReport;
  expect(discovered.roots?.slice().sort()).toEqual(
    [realpathSync(root), realpathSync(config)].sort(),
  );
  expect(named.roots).toContain(realpathSync(root));
  expect(named.roots).toEqual(named.roots?.map((path) => realpathSync(path)));
});

test('Wall 3: an automatically discovered config symlink is skipped and reported', () => {
  const home = join(temp.dir, 'symlink-home');
  const root = join(home, '.local', 'share', 'openclaw', 'olympus');
  const discovered = join(home, '.olympus');
  mkdirSync(root, { recursive: true });
  symlinkSync(join(archive, 'olympus-config'), discovered, 'dir');
  const opened: string[] = [];
  const snapshot = readV1DataRoot(root, {
    onReadPath: (path) => opened.push(path),
  }) as V1DataRootSnapshot & RootReport;
  expect(opened).toEqual([]);
  expect(snapshot.ownerRules).toEqual([]);
  expect(snapshot.skippedRoots).toContain(join(realpathSync(home), '.olympus'));
});

for (const relation of [
  'equals',
  'contains',
  'lies inside',
  'has a discovered root inside',
] as const) {
  test(`Wall 3: refuses a v1 root whose real path ${relation} the v2 data folder`, () => {
    const parent = join(temp.dir, `overlap-${relation}`);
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
    const alias = join(temp.dir, `alias-${relation}`);
    symlinkSync(v1, alias, 'dir');
    const discoversRoots = relation === 'has a discovered root inside';
    const overlappingRoot = discoversRoots ? join(v2, 'olympus') : v1;

    const priorDataDir = process.env.OLYMPUS_DATA_DIR;
    process.env.OLYMPUS_DATA_DIR = v2;
    const opened: string[] = [];
    let message: string | undefined;
    try {
      const snapshot = readV1DataRoot(discoversRoots ? v1 : alias, {
        onReadPath: (path) => opened.push(path),
      });
      [...snapshot.batches()];
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      message = error.message;
    } finally {
      if (priorDataDir === undefined) delete process.env.OLYMPUS_DATA_DIR;
      else process.env.OLYMPUS_DATA_DIR = priorDataDir;
    }
    expect(message).toBeDefined();
    expect(message).toContain(realpathSync(overlappingRoot));
    expect(message).toContain(realpathSync(v2));
    expect(opened).toEqual([]);
  });
}
