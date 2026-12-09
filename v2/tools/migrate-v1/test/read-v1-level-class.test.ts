import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE, type Level } from '@olympus/memory-core';
import { SeededRng } from '../../../proving-ground/archive/util.ts';
import { V1_DOMAINS, V1_TIERS } from '../../../proving-ground/archive/v1-names.ts';
import {
  writeV1Ledger,
  writeV1Sniffer,
  writeV1Store,
} from '../../../proving-ground/archive/v1-writer.ts';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import {
  BODY,
  EXCERPT_CHARS,
  TIMESTAMP,
  keyed,
  ledgerRow,
  locator,
  makePaths,
  readFixture,
  storeRows,
  storeStem,
  windowRow,
  yieldedItem,
} from './reader-door-fixtures.ts';
import { plantSettingsCopy } from './settings-writer-fixtures.ts';

const LONG = `${BODY}${' '.repeat(EXCERPT_CHARS)}End of note.`;
const ranks = [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_SECRET] as const;
const legacy = {
  [LEVEL_PRIVATE]: V1_TIERS.low,
  [LEVEL_SECURE]: V1_TIERS.mid,
  [LEVEL_SECRET]: V1_TIERS.secret,
};
const SEED = 0x8c1a55;

type Signal = { tier: Level; complete: boolean };

function expected({ tier, complete }: Signal, additional: Signal | undefined) {
  const floor = Math.max(tier, additional?.tier ?? LEVEL_PRIVATE);
  if (floor === LEVEL_SECRET) return { tier: floor, pending: false };
  if (!complete && !additional?.complete) return { tier: LEVEL_SECURE, pending: true };
  const settledAtFloor =
    (complete && tier === floor) || (additional?.complete && additional.tier === floor);
  return { tier: floor, pending: !settledAtFloor };
}

test('Wall 1 property: floors survive generated order and file splits, except a provisional hold can settle', () =>
  withTempDir('l8-level-property-', (dir) => {
    const paths = makePaths(dir);
    const domains = [V1_DOMAINS.internal, V1_DOMAINS.publicSafe];
    const stems = domains.map((domain) => storeStem(paths.root, domain));

    const rng = new SeededRng(SEED);
    const signalPairs = ranks.flatMap((first) =>
      ranks.flatMap((second) =>
        [false, true].flatMap((short) =>
          [false, true].map((current) => ({ first, second, short, current })),
        ),
      ),
    );
    const scenarios = signalPairs.map(({ first, second, short, current }, index) => {
      const body = short ? BODY : LONG;
      const olderBody = `${body} Previous copy.`;
      const before = { id: `before-${index}` };
      const after = { id: `after-${index}` };
      const primary = { tier: first, complete: short || first >= LEVEL_SECURE };
      // A single current verdict covers a short body. A stale verdict is only a floor.
      const addition = { tier: second, complete: current && short };
      const order = rng.int(stems.length);
      const rows = [
        { stem: stems[order]!, subject: before, level: primary },
        { stem: stems[1 - order]!, subject: after, level: primary },
      ];
      if (rng.int(stems.length)) rows.reverse();
      for (const [offset, { stem, subject, level }] of rows.entries()) {
        const pk = index * rows.length + offset + 1;
        writeV1Store(`${stems[order]}.sqlite`, storeRows(subject, body, pk));
        writeV1Store(`${stems[1 - order]}.sqlite`, storeRows(subject, olderBody, pk));
        writeV1Ledger(`${stem}.tier-ledger.sqlite`, {
          tier_copies: domains.map((domain, copyIndex) => ({
            ...keyed(subject),
            corpus_id: domain,
            trust_domain: domain,
            layers: 'both',
            copy_state: copyIndex === order ? 'current' : 'superseded',
            updated_at: TIMESTAMP,
          })),
          tier_items: [
            {
              ...ledgerRow(subject),
              metadata_tier: legacy[level.tier],
              content_tier: legacy[level.tier],
            },
          ],
        });
      }
      writeV1Sniffer(`${stems[order]}.tier-sniffer.sqlite`, {
        chunk_window_verdicts: [
          windowRow(after, current ? body : olderBody, legacy[second], 'fixture'),
        ],
      });
      return { before, after, primary, addition };
    });
    const results = new Map(
      [...readFixture(paths).batches()].flatMap(({ settlements }) =>
        settlements.map((entry) => [entry.external_id, entry] as const),
      ),
    );
    const failures: string[] = [];
    for (const { before, after, primary, addition } of scenarios) {
      const baseline = results.get(before.id);
      const augmented = results.get(after.id);
      if (!baseline || !augmented) fail(`Seed ${SEED}: missing pair ${before.id}/${after.id}`);
      for (const [actual, extra] of [
        [baseline, undefined],
        [augmented, addition],
      ] as const) {
        const prediction = expected(primary, extra);
        if (actual.tier !== prediction.tier || actual.rejudge_pending !== prediction.pending) {
          failures.push(
            `${actual.external_id}: expected ${JSON.stringify(prediction)}, saw ${actual.tier}/${actual.rejudge_pending}`,
          );
        }
      }
      const clearsHold =
        !primary.complete &&
        addition.complete &&
        baseline.tier === LEVEL_SECURE &&
        baseline.rejudge_pending &&
        augmented.tier === Math.max(primary.tier, addition.tier);
      if (augmented.tier < baseline.tier && !clearsHold)
        failures.push(`${after.id}: adding a record lowered ${baseline.tier} to ${augmented.tier}`);
    }
    expect(failures).toEqual([]);
  }));

for (const [body, tier, pending] of [
  [BODY, LEVEL_PRIVATE, false],
  [LONG, LEVEL_SECURE, true],
] as const) {
  test(`Wall 1 property: the first low ledger judgment settles a Secure hold only when complete (pending=${pending})`, () =>
    withTempDir('l8-first-judgment-', (dir) => {
      const paths = makePaths(dir);
      const subject = { id: 'held-note' };
      const stem = storeStem(paths.root);
      writeV1Store(`${stem}.sqlite`, storeRows(subject, body));
      const before = yieldedItem(readFixture(paths), subject.id).settlement;
      writeV1Ledger(`${stem}.tier-ledger.sqlite`, { tier_items: [ledgerRow(subject)] });
      const after = yieldedItem(readFixture(paths), subject.id).settlement;
      expect([before.tier, before.rejudge_pending]).toEqual([LEVEL_SECURE, true]);
      expect([after.tier, after.rejudge_pending]).toEqual([tier, pending]);
    }));
}

for (const tier of ranks) {
  test(`Wall 1: a matching owner rule at level ${tier} is yielded and sets a floor`, () =>
    withTempDir('l8-rule-direction-', (dir) => {
      const paths = makePaths(dir);
      const subject = { id: 'ruled-note' };
      const stem = storeStem(paths.root);
      writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
      writeV1Ledger(`${stem}.tier-ledger.sqlite`, { tier_items: [ledgerRow(subject)] });
      plantSettingsCopy(paths.root, 'tier-rules.json', {
        rules: [
          {
            id: 'decision',
            strength: 'prior',
            tier: legacy[tier],
            match: { pathPrefix: locator(subject.id) },
          },
        ],
      });
      const snapshot = readFixture(paths);
      expect(snapshot.ownerRules.map(({ ruleInput }) => [ruleInput.id, ruleInput.tier])).toEqual([
        ['decision', tier],
      ]);
      expect(yieldedItem(snapshot, subject.id).settlement.tier).toBe(tier);
    }));
}
