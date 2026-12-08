import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE, type Level } from '@olympus/memory-core';
import { SeededRng } from '../../../proving-ground/m0/lib/rng.ts';
import {
  afterAll,
  beforeAll,
  expect,
  fail,
  makeTempDir,
  test,
  type TempDirHandle,
} from '../../../testkit.ts';
import { readV1SourceBatches } from '../src/read/index.ts';
import {
  ARCHIVE_LEVEL_SOURCE,
  plantArchiveLevelRecords,
  type ArchiveLevelRecord,
} from './v1-fixture-helper.ts';

type Evidence = { record: ArchiveLevelRecord; level: Level };
type Scenario = { id: string; base: Evidence[]; additions: Evidence[] };
type FixtureCase = { id: string; records: readonly ArchiveLevelRecord[] };

const SEED = 0x8c1a55;
const GENERATE_ARCHIVE = fileURLToPath(
  new URL('../../../proving-ground/archive/generate.ts', import.meta.url),
);
const SHORT = 'A synthetic workshop note.';
const LONG = `Workshop${' '.repeat(1_200)}note.`;
const LEDGER_LOW: Evidence = {
  record: { kind: 'ledger', file: 'secure_local', metadata: 'private', content: 'private' },
  level: LEVEL_PRIVATE,
};

function copy(
  domain: 'internal' | 'public_safe' | 'secure_local',
  body: string,
  state: 'current' | 'superseded',
): Evidence {
  return {
    record: { kind: 'copy', domain, body, state },
    level: domain === 'secure_local' ? LEVEL_SECURE : LEVEL_PRIVATE,
  };
}

function window(
  file: 'internal' | 'secure_local',
  body: string,
  level: Level,
  version: string,
): Evidence {
  const tier = level === LEVEL_SECRET ? 'secrets' : level === LEVEL_SECURE ? 'secure' : 'private';
  return { record: { kind: 'window', file, body, tier, version }, level };
}

const rng = new SeededRng(SEED);
const ranks = [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_SECRET] as const;

const scenarios: Scenario[] = Array.from({ length: 320 }, (_, trial) => {
  const body = rng.int(2) ? SHORT : LONG;
  const lower = rng.int(2) ? 'public_safe' : 'internal';
  const state = rng.int(2) ? 'current' : 'superseded';
  const upperBody = `${body} Updated copy.`;
  const dual = [copy('secure_local', upperBody, 'current'), copy(lower, body, state), LEDGER_LOW];
  const single = [copy(lower, SHORT, 'current'), LEDGER_LOW];
  const rank = ranks[rng.int(ranks.length)]!;
  const sidecar = rng.int(2) ? 'internal' : 'secure_local';
  const noisyWindows = [
    window(sidecar, body, LEVEL_PRIVATE, 'older'),
    window(sidecar, body, rank, 'newer'),
  ];

  // Rotate the decisive signal so one always-present Secret record cannot hide a dropped record.
  switch (trial % 5) {
    case 0:
      return { id: `lower-copy-${state}-${trial}`, base: dual, additions: noisyWindows };
    case 1: {
      const raisedColumn = rng.int(2) ? 'metadata' : 'content';
      return {
        id: `split-ledger-${trial}`,
        base: rng.int(2) ? dual : single,
        additions: [
          {
            record: {
              kind: 'ledger',
              file: lower,
              metadata: 'private',
              content: 'private',
              [raisedColumn]: 'secrets',
            },
            level: LEVEL_SECRET,
          },
        ],
      };
    }
    case 2:
      return {
        id: `secret-location-${trial}`,
        base: rng.int(2) ? dual : single,
        additions: [{ record: { kind: 'location', file: lower }, level: LEVEL_SECRET }],
      };
    case 3:
      return {
        id: `verdict-versions-${trial}`,
        base: dual,
        additions: [
          window('secure_local', upperBody, LEVEL_SECRET, 'older'),
          window(sidecar, upperBody, rank, 'newer'),
        ],
      };
    default:
      return {
        id: `added-copy-${trial}`,
        base: [...single, window('secure_local', SHORT, LEVEL_SECRET, 'older')],
        additions: [copy('secure_local', upperBody, 'current')],
      };
  }
});

const fixtures: FixtureCase[] = scenarios.flatMap(({ id, base, additions }) => {
  const full = [...base, ...additions];
  const records = (evidence: Evidence[]) => evidence.map(({ record }) => record);
  return [
    { id: `class-base-${id}`, records: records(rng.shuffle(base)) },
    { id: `class-full-${id}`, records: records(full) },
    { id: `class-reversed-${id}`, records: records([...full].reverse()) },
    { id: `class-shuffled-${id}`, records: records(rng.shuffle(full)) },
    ...additions.map((_, index) => ({
      id: `class-added-${index}-${id}`,
      records: records(rng.shuffle([...base, additions[index]!])),
    })),
  ];
});

for (const [label, body] of [
  ['short', SHORT],
  ['long', LONG],
] as const) {
  const item = copy('internal', body, 'current').record;
  fixtures.push(
    { id: `class-missing-ledger-${label}`, records: [item] },
    { id: `class-added-ledger-${label}`, records: [item, LEDGER_LOW.record] },
  );
}

let temp: TempDirHandle;
let settled: ReturnType<typeof collect>;

function collect(root: string) {
  const entries = [...readV1SourceBatches(root, { v1Sources: [ARCHIVE_LEVEL_SOURCE] })].flatMap(
    ({ batch, settlements }) =>
      batch.items
        .filter(({ external_id }) => external_id.startsWith('class-'))
        .map((item) => {
          const settlement = settlements.find(
            ({ external_id }) => external_id === item.external_id,
          );
          if (!settlement) fail(`No settlement for ${item.external_id}`);
          return [item.external_id, { item, settlement }] as const;
        }),
  );
  const items = new Map(entries);
  expect(entries.map(([id]) => id).sort()).toEqual(fixtures.map(({ id }) => id).sort());
  return items;
}

beforeAll(async () => {
  temp = await makeTempDir('olympus-l8-level-class-');
  execFileSync(process.execPath, [
    GENERATE_ARCHIVE,
    '--seed',
    String(SEED),
    '--scale',
    'small',
    '--out',
    temp.dir,
  ]);
  const root = join(temp.dir, 'v1-data');
  plantArchiveLevelRecords(root, fixtures);
  settled = collect(root);
});

afterAll(async () => {
  await temp?.cleanup();
});

function highest(evidence: readonly Evidence[]): number {
  return Math.max(...evidence.map(({ level }) => level));
}

for (const [kind, finding] of [
  ['lower-copy-current', 'a window on a different current copy'],
  ['lower-copy-superseded', 'a window on a superseded copy'],
  ['split-ledger', 'a ledger row in another store'],
  ['secret-location', 'a Secret location in another store'],
  ['verdict-versions', 'conflicting window verdicts across files and versions'],
  ['added-copy', 'a stronger verdict on the copy that was already present'],
]) {
  test(`settlement keeps the most restrictive signal from ${finding} in every record order`, () => {
    const failures: string[] = [];
    for (const { id, base, additions } of scenarios.filter(({ id }) => id.startsWith(`${kind}-`))) {
      const before = settled.get(`class-base-${id}`)!.settlement;
      if (before.tier !== highest(base)) {
        failures.push(`${id} baseline: expected ${highest(base)}, saw ${before.tier}`);
      }

      const expected = highest([...base, ...additions]);
      const prefixes = additions.map((addition, index) => {
        const after = settled.get(`class-added-${index}-${id}`)!.settlement;
        const minimum = highest([...base, addition]);
        const settlesHold =
          before.rejudge_pending && before.tier === LEVEL_SECURE && !after.rejudge_pending;
        if (after.tier !== minimum || (after.tier < before.tier && !settlesHold)) {
          failures.push(
            `${id} added ${index}: expected ${minimum}, saw ${after.tier} (before ${before.tier})`,
          );
        }
        return after;
      });
      for (const ordering of ['full', 'reversed', 'shuffled']) {
        const { item, settlement } = settled.get(`class-${ordering}-${id}`)!;
        const lowersSettled = prefixes.some(
          ({ tier, rejudge_pending }) =>
            settlement.tier < tier &&
            !(rejudge_pending && tier === LEVEL_SECURE && !settlement.rejudge_pending),
        );
        if (settlement.tier !== expected || lowersSettled) {
          failures.push(
            `${id} ${ordering}: expected ${expected}, saw ${settlement.tier} (after ${prefixes.map(({ tier }) => tier).join(', ')})`,
          );
        }
        if (
          expected === LEVEL_SECRET &&
          (item.body_text != null ||
            item.title != null ||
            item.canonical_url != null ||
            item.conversation_external_id != null ||
            settlement.chunks.length ||
            !settlement.secret_tombstone)
        ) {
          failures.push(
            `${id} ${ordering}: expected a Secret tombstone without body, names or chunks`,
          );
        }
      }
    }
    if (failures.length)
      fail(`Seed ${SEED}: ${failures.length} violations\n${failures.slice(0, 6).join('\n')}`);
  });
}

for (const [body, tier, pending] of [
  ['short', LEVEL_PRIVATE, false],
  ['long', LEVEL_SECURE, true],
] as const) {
  test(`the first low ledger signal settles a Secure hold only when complete for the ${body} body`, () => {
    const before = settled.get(`class-missing-ledger-${body}`)!.settlement;
    const after = settled.get(`class-added-ledger-${body}`)!.settlement;
    expect(before.tier).toBe(LEVEL_SECURE);
    expect(before.rejudge_pending).toBe(true);
    expect(after.tier).toBe(tier);
    expect(after.rejudge_pending).toBe(pending);
  });
}
