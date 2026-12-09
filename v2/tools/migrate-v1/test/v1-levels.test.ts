// Unit and property tests for Wall 1 (resolveV1ItemLevel, V1_LEVEL_PLACES) and Wall 2 (buildV1JoinKey).
// Uses v2/testkit.ts only; pulls all v1 vocabulary keys from the single Rule-6-exempt mapping file.

import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE, type Level } from '@olympus/memory-core';
import { describe, expect, test } from '../../../testkit.ts';
import {
  V1_DISPLAY_LEVEL_MAP,
  V1_EXCERPT_MAX_CHARS,
  V1_LEDGER_TIER_MAP,
  V1_LEVEL_PLACES,
  V1_LEVEL_PLACE_BY_ID,
  V1_MEDIA_JUDGMENT_MAP,
  V1_SNIFFER_VERDICT_MAP,
  V1_TRUST_DOMAIN_MAP,
  V1_TRUST_TIER_MAP,
  V1_WINDOW_VERDICT_MAP,
  resolveV1ItemLevel,
  type V1LevelPlaceId,
  type V1LevelRecord,
  type V1RecordAbout,
} from '../src/read/v1-levels.ts';
import { countV1ExcerptWindows } from '../src/read/v1-records.ts';
import { buildV1JoinKey } from '../src/read/v1-sidecars.ts';

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe('Wall 1: V1_LEVEL_PLACES and resolveV1ItemLevel(records)', () => {
  test('maps every documented v1 vocabulary row and fails closed on unknown/prototype keys', () => {
    const tables: ReadonlyArray<readonly [V1LevelPlaceId, Readonly<Record<string, Level>>]> = [
      ['display_level', V1_DISPLAY_LEVEL_MAP],
      ['ledger_content_tier', V1_LEDGER_TIER_MAP],
      ['store_domain', V1_TRUST_DOMAIN_MAP],
      ['store_trust_tier', V1_TRUST_TIER_MAP],
      ['sniffer_verdict', V1_SNIFFER_VERDICT_MAP],
      ['chunk_window_verdict', V1_WINDOW_VERDICT_MAP],
      ['media_judgment', V1_MEDIA_JUDGMENT_MAP],
    ];
    for (const [place, table] of tables) {
      expect(Object.getPrototypeOf(table)).toBeNull();
      const spec = V1_LEVEL_PLACE_BY_ID[place];
      for (const [k, expected] of Object.entries(table)) {
        expect(spec.mapRaw(k).claim).toBe(expected);
        expect(spec.mapRaw(` ${k.toUpperCase()} `).claim).toBe(expected);
      }
      for (const bad of [
        'mystery_level',
        '',
        '   ',
        'constructor',
        'toString',
        '__proto__',
        'valueOf',
        null,
        undefined,
      ]) {
        const res = spec.mapRaw(bad);
        expect(res.claim).toBe(LEVEL_SECURE);
        expect(res.known).toBe(false);
      }
    }
    expect(V1_LEVEL_PLACE_BY_ID.ledger_content_tier.mapRaw('top_secret_custom').claim).toBe(
      LEVEL_SECRET,
    );
  });

  test('exhaustive matrix: every place in V1_LEVEL_PLACES x every level x every about x completeness', () => {
    const levels: readonly Level[] = [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_SECRET];
    const abouts: readonly V1RecordAbout[] = ['current_body', 'older_copy', 'item'];

    // Empty record set holds at Secure pending
    const empty = resolveV1ItemLevel([]);
    expect(empty.tier).toBe(LEVEL_SECURE);
    expect(empty.tierSource).toBe('pending');
    expect(empty.rejudgePending).toBe(true);

    for (const spec of V1_LEVEL_PLACES) {
      for (const claim of levels) {
        for (const about of abouts) {
          for (const complete of [false, true]) {
            const res = resolveV1ItemLevel([{ place: spec.id, claim, about, complete }]);
            // Guarantee 1 (Floor)
            expect(res.tier).toBeGreaterThanOrEqual(claim);
            if (claim === LEVEL_SECRET) {
              expect(res.tier).toBe(LEVEL_SECRET);
              expect(res.secretTombstone).toBe(true);
              expect(res.rejudgePending).toBe(false);
              expect(res.secretFromOlderCopyOnly).toBe(about === 'older_copy');
              continue;
            }
            // Guarantees 2, 3, 4 (Hold / Settled vs Pending)
            const settles = complete && about !== 'older_copy';
            if (settles) {
              expect(res.tier).toBe(claim);
              expect(res.rejudgePending).toBe(false);
              const expectedSource =
                spec.decisionKind === 'manual'
                  ? 'manual'
                  : spec.decisionKind === 'owner_rule'
                    ? 'owner_rule'
                    : 'judge';
              expect(res.tierSource).toBe(expectedSource);
            } else {
              expect(res.tier).toBe(LEVEL_SECURE);
              expect(res.rejudgePending).toBe(true);
              expect(res.tierSource).toBe('pending');
            }
          }
        }
      }
    }
  });

  test('superseded-copy cases both ways round and floor-above-owner-choice accounting', () => {
    // Higher copy older (Secure) + complete current low rule -> floor is Secure, stays pending, counted as floorAboveOwnerChoice
    const olderHigher = resolveV1ItemLevel([
      { place: 'store_domain', claim: LEVEL_SECURE, about: 'older_copy', complete: false },
      { place: 'owner_tier_rule', claim: LEVEL_PRIVATE, about: 'item', complete: true },
    ]);
    expect(olderHigher.tier).toBe(LEVEL_SECURE);
    expect(olderHigher.rejudgePending).toBe(true);
    expect(olderHigher.tierSource).toBe('pending');
    expect(olderHigher.floorAboveOwnerChoice).toBe(true);

    // Higher copy current (Secure, complete) + older low copy -> settled Secure
    const currentHigher = resolveV1ItemLevel([
      { place: 'store_domain', claim: LEVEL_PRIVATE, about: 'older_copy', complete: false },
      { place: 'ledger_content_tier', claim: LEVEL_SECURE, about: 'current_body', complete: true },
    ]);
    expect(currentHigher.tier).toBe(LEVEL_SECURE);
    expect(currentHigher.rejudgePending).toBe(false);
    expect(currentHigher.floorAboveOwnerChoice).toBe(false);

    // Secret only on older copy + clean current body -> Secret tombstone, counted as secretFromOlderCopyOnly
    const olderSecret = resolveV1ItemLevel([
      { place: 'chunk_window_verdict', claim: LEVEL_SECRET, about: 'older_copy', complete: false },
      { place: 'ledger_content_tier', claim: LEVEL_PRIVATE, about: 'current_body', complete: true },
      { place: 'tier_override', claim: LEVEL_PRIVATE, about: 'item', complete: true },
    ]);
    expect(olderSecret.tier).toBe(LEVEL_SECRET);
    expect(olderSecret.secretTombstone).toBe(true);
    expect(olderSecret.secretFromOlderCopyOnly).toBe(true);
    expect(olderSecret.floorAboveOwnerChoice).toBe(true);

    // Rules of all three directions against stale low evidence
    for (const dir of [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_SECRET] as const) {
      const res = resolveV1ItemLevel([
        {
          place: 'ledger_content_tier',
          claim: LEVEL_PRIVATE,
          about: 'current_body',
          complete: true,
        },
        { place: 'owner_tier_rule', claim: dir, about: 'item', complete: true },
      ]);
      expect(res.tier).toBe(dir);
      expect(res.rejudgePending).toBe(false);
    }
  });

  test('PROPERTY MUST-HOLD: floor always holds, order-invariant, and adding a record only lowers on hold settlement', () => {
    const rng = makeRng(20261208);
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]!;
    const placeIds = V1_LEVEL_PLACES.map((p) => p.id);
    const levels: readonly Level[] = [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_SECRET];
    const abouts: readonly V1RecordAbout[] = ['current_body', 'older_copy', 'item'];
    const genRec = (): V1LevelRecord => ({
      place: pick(placeIds),
      claim: pick(levels),
      about: pick(abouts),
      complete: rng() < 0.5,
    });
    const floorOf = (recs: readonly V1LevelRecord[]): Level =>
      recs.reduce<Level>((hi, r) => (r.claim > hi ? r.claim : hi), LEVEL_PRIVATE);

    for (let trial = 0; trial < 1000; trial += 1) {
      const size = Math.floor(rng() * 8);
      const base = Array.from({ length: size }, genRec);
      const baseRes = resolveV1ItemLevel(base);
      const baseFloor = floorOf(base);
      // Guarantee 1: never below floor
      expect(baseRes.tier).toBeGreaterThanOrEqual(baseFloor);
      if (baseFloor === LEVEL_SECRET) expect(baseRes.secretTombstone).toBe(true);

      // Order invariance
      const reversed = resolveV1ItemLevel([...base].reverse());
      expect(reversed).toEqual(baseRes);

      // Monotonicity with the one Guarantee 2 exception (hold settling to the whole set's floor)
      const added = genRec();
      const next = [...base, added];
      const nextRes = resolveV1ItemLevel(next);
      const nextFloor = floorOf(next);
      expect(nextRes.tier).toBeGreaterThanOrEqual(nextFloor);
      if (nextRes.tier < baseRes.tier) {
        const wasHold = baseRes.rejudgePending && baseRes.tier === LEVEL_SECURE;
        expect(wasHold).toBe(true);
        expect(nextRes.rejudgePending).toBe(false);
        expect(nextRes.tier).toBe(nextFloor);
      }
    }
  });

  test('countV1ExcerptWindows preserves raw whitespace length and UTF-16 surrogate pairs', () => {
    expect(countV1ExcerptWindows(' '.repeat(V1_EXCERPT_MAX_CHARS + 1))).toBe(2);
    expect(countV1ExcerptWindows(`a${' '.repeat(V1_EXCERPT_MAX_CHARS)}b`)).toBe(2);
    const withSurrogateAtEdge = `${'x'.repeat(V1_EXCERPT_MAX_CHARS - 1)}\u{1F680}`;
    expect(withSurrogateAtEdge.length).toBe(V1_EXCERPT_MAX_CHARS + 1);
    expect(countV1ExcerptWindows(withSurrogateAtEdge)).toBe(2);
  });

  test('Wall 2: buildV1JoinKey isolates accounts, sources, provider ids, and copies without delimiter collisions', () => {
    const a1 = buildV1JoinKey({ account: 'acct-1', source: 'gmail', providerItemId: 'id-1' });
    const a2 = buildV1JoinKey({ account: 'acct-2', source: 'gmail', providerItemId: 'id-1' });
    const s2 = buildV1JoinKey({ account: 'acct-1', source: 'dropbox', providerItemId: 'id-1' });
    const c1 = buildV1JoinKey({
      account: 'acct-1',
      source: 'gmail',
      providerItemId: 'id-1',
      copy: 'internal',
    });
    const c2 = buildV1JoinKey({
      account: 'acct-1',
      source: 'gmail',
      providerItemId: 'id-1',
      copy: 'secure_local',
    });
    const nulA = buildV1JoinKey({ account: 'a\0b', source: 'c', providerItemId: 'd' });
    const nulB = buildV1JoinKey({ account: 'a', source: 'b\0c', providerItemId: 'd' });
    expect(new Set([a1, a2, s2, c1, c2, nulA, nulB]).size).toBe(7);
  });
});
