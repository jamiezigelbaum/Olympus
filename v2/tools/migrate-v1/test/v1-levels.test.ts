// Unit and property tests for the single v1 -> v2 level derivation point (Plan 12 steps 2-3, R24a/b/e, R45).
// Uses v2/testkit.ts only; pulls all v1 vocabulary keys from the single Rule-6-exempt mapping file.

import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE, type Level } from '@olympus/memory-core';
import { describe, expect, test } from '../../../testkit.ts';
import {
  V1_DISPLAY_LEVEL_MAP,
  V1_EXCERPT_MAX_CHARS,
  V1_LEDGER_TIER_MAP,
  V1_MEDIA_JUDGMENT_MAP,
  V1_SNIFFER_VERDICT_MAP,
  V1_TRUST_DOMAIN_MAP,
  V1_TRUST_TIER_MAP,
  V1_WINDOW_VERDICT_MAP,
  countV1ExcerptWindows,
  mapV1DisplayLevel,
  mapV1LedgerTier,
  mapV1MediaJudgment,
  mapV1SnifferVerdict,
  mapV1TrustDomain,
  mapV1TrustTier,
  mapV1WindowVerdict,
  maxLevel,
  resolveV1ItemLevel,
  type V1LevelSignals,
} from '../src/read/v1-levels.ts';

function keyForLevel(table: Readonly<Record<string, Level>>, level: Level, index = 0): string {
  const matches = Object.entries(table).filter(([, lvl]) => lvl === level).map(([k]) => k);
  const found = matches[index] ?? matches[0];
  if (!found) throw new Error(`No key for level ${level}`);
  return found;
}

const LOW_DOMAIN = keyForLevel(V1_TRUST_DOMAIN_MAP, LEVEL_PRIVATE, 1);
const HIGH_DOMAIN = keyForLevel(V1_TRUST_DOMAIN_MAP, LEVEL_SECURE);
const LOW_TRUST_TIER = keyForLevel(V1_TRUST_TIER_MAP, LEVEL_PRIVATE);
const HIGH_TRUST_TIER = keyForLevel(V1_TRUST_TIER_MAP, LEVEL_SECURE);
const SECRET_TRUST_TIER = keyForLevel(V1_TRUST_TIER_MAP, LEVEL_SECRET);
const LOW_LEDGER = keyForLevel(V1_LEDGER_TIER_MAP, LEVEL_PRIVATE, 1);
const HIGH_LEDGER = keyForLevel(V1_LEDGER_TIER_MAP, LEVEL_SECURE);
const SECRET_LEDGER = keyForLevel(V1_LEDGER_TIER_MAP, LEVEL_SECRET);
const LOW_SNIFFER = keyForLevel(V1_SNIFFER_VERDICT_MAP, LEVEL_PRIVATE);
const HIGH_SNIFFER = keyForLevel(V1_SNIFFER_VERDICT_MAP, LEVEL_SECURE);
const LOW_WINDOW = keyForLevel(V1_WINDOW_VERDICT_MAP, LEVEL_PRIVATE);
const HIGH_WINDOW = keyForLevel(V1_WINDOW_VERDICT_MAP, LEVEL_SECURE);
const SECRET_WINDOW = keyForLevel(V1_WINDOW_VERDICT_MAP, LEVEL_SECRET);
const LOW_MEDIA = keyForLevel(V1_MEDIA_JUDGMENT_MAP, LEVEL_PRIVATE);
const HIGH_MEDIA = keyForLevel(V1_MEDIA_JUDGMENT_MAP, LEVEL_SECURE, 0);
const PENDING_MEDIA = keyForLevel(V1_MEDIA_JUDGMENT_MAP, LEVEL_SECURE, 1);

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe('v1-levels single derivation point (R24e, R45)', () => {
  test('maps every documented v1 vocabulary row to its verified v2 numeric level', () => {
    const pairs: ReadonlyArray<readonly [Readonly<Record<string, Level>>, (raw: string) => Level]> = [
      [V1_DISPLAY_LEVEL_MAP, mapV1DisplayLevel],
      [V1_LEDGER_TIER_MAP, mapV1LedgerTier],
      [V1_TRUST_DOMAIN_MAP, mapV1TrustDomain],
      [V1_TRUST_TIER_MAP, mapV1TrustTier],
      [V1_SNIFFER_VERDICT_MAP, mapV1SnifferVerdict],
      [V1_WINDOW_VERDICT_MAP, mapV1WindowVerdict],
      [V1_MEDIA_JUDGMENT_MAP, mapV1MediaJudgment],
    ];
    for (const [table, mapper] of pairs) {
      expect(Object.getPrototypeOf(table)).toBeNull();
      for (const [k, expected] of Object.entries(table)) {
        expect(mapper(k)).toBe(expected);
        expect(mapper(` ${k.toUpperCase()} `)).toBe(expected);
      }
    }
    expect(Object.values(V1_DISPLAY_LEVEL_MAP)).toContain(LEVEL_PRIVATE);
    expect(Object.values(V1_DISPLAY_LEVEL_MAP)).toContain(LEVEL_SECURE);
    expect(Object.values(V1_DISPLAY_LEVEL_MAP)).toContain(LEVEL_SECRET);
    expect(Object.values(V1_TRUST_TIER_MAP)).toContain(LEVEL_SECRET);
  });

  test('fails closed on unknown, empty, prototype-name, and missing/unreadable signals', () => {
    for (const bad of ['mystery_level', '', '   ', 'constructor', 'toString', '__proto__', 'valueOf']) {
      expect(mapV1DisplayLevel(bad)).toBe(LEVEL_SECURE);
      expect(mapV1LedgerTier(bad)).toBe(LEVEL_SECURE);
      expect(mapV1TrustDomain(bad)).toBe(LEVEL_SECURE);
      expect(mapV1TrustTier(bad)).toBe(LEVEL_SECURE);
      expect(mapV1SnifferVerdict(bad)).toBe(LEVEL_SECURE);
      expect(mapV1WindowVerdict(bad)).toBe(LEVEL_SECURE);
      expect(mapV1MediaJudgment(bad)).toBe(LEVEL_SECURE);
    }
    expect(mapV1LedgerTier('top_secret_custom')).toBe(LEVEL_SECRET);

    // Prototype key 'constructor' in resolveV1ItemLevel must NOT settle at 0
    const protoRes = resolveV1ItemLevel({
      activeTrustDomains: [LOW_DOMAIN],
      trustTiers: ['constructor'],
      bodyText: 'short',
      chunks: [],
    });
    expect(protoRes.tier).toBe(LEVEL_SECURE);
    expect(protoRes.tierSource).toBe('pending');
    expect(protoRes.rejudgePending).toBe(true);

    // Zero signals -> Secure (10) pending
    const emptyRes = resolveV1ItemLevel({ bodyText: 'short', chunks: [] });
    expect(emptyRes.tier).toBe(LEVEL_SECURE);
    expect(emptyRes.tierSource).toBe('pending');
    expect(emptyRes.rejudgePending).toBe(true);

    // Missing ledger (explicit null) or unreadable signal or missing media judgment -> Secure (10) pending
    for (const missingCase of [
      { activeTrustDomains: [LOW_DOMAIN], ledger: null, bodyText: 'short', chunks: [] },
      { activeTrustDomains: [LOW_DOMAIN], signalUnreadable: true, bodyText: 'short', chunks: [] },
      { activeTrustDomains: [LOW_DOMAIN], mediaVerdicts: [null], bodyText: 'short', chunks: [] },
      { activeTrustDomains: [LOW_DOMAIN], mediaVerdicts: [PENDING_MEDIA], bodyText: 'short', chunks: [] },
    ] satisfies V1LevelSignals[]) {
      const res = resolveV1ItemLevel(missingCase);
      expect(res.tier).toBe(LEVEL_SECURE);
      expect(res.tierSource).toBe('pending');
      expect(res.rejudgePending).toBe(true);
    }
  });

  test('resolves audit blockers at one point: secret location precedence, multi-verdict windows, raw length', () => {
    // 1. Secret location alongside older lowest-level ledger row MUST land at 30
    const secWithLowLedger = resolveV1ItemLevel({
      activeTrustDomains: [LOW_DOMAIN],
      trustTiers: [LOW_TRUST_TIER],
      ledger: { metadataTier: LOW_LEDGER, contentTier: LOW_LEDGER, decidedBy: 'sniffer', reasons: [], metadataPending: false, contentPending: false },
      inSecretLocations: true,
      bodyText: 'short',
      chunks: [],
    });
    expect(secWithLowLedger.tier).toBe(LEVEL_SECRET);
    expect(secWithLowLedger.secretTombstone).toBe(true);

    // 2. Two window verdicts for the same window under different model/prompt versions: higher MUST win
    for (const [verdicts, expected] of [
      [[HIGH_WINDOW, LOW_WINDOW], LEVEL_SECURE],
      [[LOW_WINDOW, HIGH_WINDOW], LEVEL_SECURE],
      [[SECRET_WINDOW, LOW_WINDOW], LEVEL_SECRET],
      [[LOW_WINDOW, SECRET_WINDOW], LEVEL_SECRET],
    ] as const) {
      const res = resolveV1ItemLevel({
        activeTrustDomains: [LOW_DOMAIN],
        trustTiers: [LOW_TRUST_TIER],
        ledger: { metadataTier: LOW_LEDGER, contentTier: LOW_LEDGER, decidedBy: 'sniffer', reasons: [], metadataPending: false, contentPending: false },
        bodyText: 'short',
        chunks: [{ text: 'short', windowVerdicts: new Map([[0, verdicts]]) }],
      });
      expect(res.tier).toBe(expected);
    }

    // 3. Whitespace body (`a` + 1200 spaces + `b` = 1202 raw chars) MUST NOT collapse whitespace before check
    const spaceBody = `a${' '.repeat(V1_EXCERPT_MAX_CHARS)}b`;
    expect(spaceBody.length).toBe(V1_EXCERPT_MAX_CHARS + 2);
    const spaceRes = resolveV1ItemLevel({
      activeTrustDomains: [LOW_DOMAIN],
      trustTiers: [LOW_TRUST_TIER],
      ledger: { metadataTier: LOW_LEDGER, contentTier: LOW_LEDGER, decidedBy: 'sniffer', reasons: [], metadataPending: false, contentPending: false },
      bodyText: spaceBody,
      chunks: [{ text: spaceBody, windowVerdicts: new Map() }],
    });
    expect(spaceRes.tier).toBe(LEVEL_SECURE);
    expect(spaceRes.tierSource).toBe('pending');
    expect(spaceRes.rejudgePending).toBe(true);

    // Pure whitespace > 1200 chars with no verdicts also lands at 10 pending
    const pureSpaces = ' '.repeat(V1_EXCERPT_MAX_CHARS + 1);
    expect(countV1ExcerptWindows(pureSpaces)).toBe(2);
    const pureSpaceRes = resolveV1ItemLevel({
      activeTrustDomains: [LOW_DOMAIN],
      bodyText: pureSpaces,
      chunks: [{ text: pureSpaces, windowVerdicts: new Map() }],
    });
    expect(pureSpaceRes.tier).toBe(LEVEL_SECURE);
    expect(pureSpaceRes.rejudgePending).toBe(true);
  });

  test('enforces R24(a) 1,200-char long-item rule and surrogate-safe windowing', () => {
    const exact1200 = 'a'.repeat(V1_EXCERPT_MAX_CHARS);
    const over1200 = 'a'.repeat(V1_EXCERPT_MAX_CHARS + 1);
    const baseLedger = {
      metadataTier: LOW_LEDGER, contentTier: LOW_LEDGER, decidedBy: 'sniffer',
      reasons: [], metadataPending: false, contentPending: false,
    };

    expect(resolveV1ItemLevel({ activeTrustDomains: [LOW_DOMAIN], ledger: baseLedger, bodyText: exact1200, chunks: [{ text: exact1200, windowVerdicts: new Map() }] }).tier).toBe(LEVEL_PRIVATE);

    const longZero = resolveV1ItemLevel({ activeTrustDomains: [LOW_DOMAIN], ledger: baseLedger, bodyText: over1200, chunks: [{ text: over1200, windowVerdicts: new Map() }] });
    expect(longZero.tier).toBe(LEVEL_SECURE);
    expect(longZero.tierSource).toBe('pending');
    expect(longZero.rejudgePending).toBe(true);

    const longPartial = resolveV1ItemLevel({ activeTrustDomains: [LOW_DOMAIN], ledger: baseLedger, bodyText: over1200, chunks: [{ text: over1200, windowVerdicts: new Map([[0, [LOW_WINDOW]]]) }] });
    expect(longPartial.tier).toBe(LEVEL_SECURE);
    expect(longPartial.rejudgePending).toBe(true);

    const longFull = resolveV1ItemLevel({ activeTrustDomains: [LOW_DOMAIN], ledger: baseLedger, bodyText: over1200, chunks: [{ text: over1200, windowVerdicts: new Map([[0, [LOW_WINDOW]], [1, [LOW_WINDOW]]]) }] });
    expect(longFull.tier).toBe(LEVEL_PRIVATE);
    expect(longFull.tierSource).toBe('judge');

    const longRule = resolveV1ItemLevel({ activeTrustDomains: [LOW_DOMAIN], ledger: { ...baseLedger, decidedBy: 'owner_rule', reasons: ['metadata:owner_rule:force'] }, bodyText: over1200, chunks: [{ text: over1200, windowVerdicts: new Map() }] });
    expect(longRule.tier).toBe(LEVEL_PRIVATE);
    expect(longRule.tierSource).toBe('owner_rule');

    const longManual = resolveV1ItemLevel({ activeTrustDomains: [LOW_DOMAIN], ledger: { ...baseLedger, decidedBy: 'override' }, overrideTier: LOW_LEDGER, bodyText: over1200, chunks: [{ text: over1200, windowVerdicts: new Map() }] });
    expect(longManual.tier).toBe(LEVEL_PRIVATE);
    expect(longManual.tierSource).toBe('manual');

    const withSurrogateAtEdge = `${'x'.repeat(V1_EXCERPT_MAX_CHARS - 1)}\u{1F680}`;
    expect(withSurrogateAtEdge.length).toBe(V1_EXCERPT_MAX_CHARS + 1);
    expect(countV1ExcerptWindows(withSurrogateAtEdge)).toBe(2);
  });

  test('PROPERTY MUST-HOLD: for random signal sets, result >= highest signal and adding a signal never lowers it', () => {
    const rng = makeRng(20261208);
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]!;

    type AtomicSignal =
      | { kind: 'domain'; raw: string | null; expected: Level }
      | { kind: 'trustTier'; raw: string | null; expected: Level }
      | { kind: 'ledgerMeta'; raw: string | null; expected: Level }
      | { kind: 'ledgerContent'; raw: string | null; expected: Level }
      | { kind: 'sniffer'; raw: string | null; expected: Level }
      | { kind: 'window'; raw: string | null; expected: Level }
      | { kind: 'media'; raw: string | null; expected: Level }
      | { kind: 'display'; raw: string | null; expected: Level }
      | { kind: 'secretLoc'; expected: Level }
      | { kind: 'secretIntent'; expected: Level }
      | { kind: 'unreadable'; expected: Level };

    const universe: readonly AtomicSignal[] = [
      ...Object.entries(V1_TRUST_DOMAIN_MAP).map(([raw, expected]) => ({ kind: 'domain' as const, raw, expected })),
      { kind: 'domain', raw: 'unknown_domain', expected: LEVEL_SECURE },
      { kind: 'domain', raw: null, expected: LEVEL_SECURE },
      ...Object.entries(V1_TRUST_TIER_MAP).map(([raw, expected]) => ({ kind: 'trustTier' as const, raw, expected })),
      { kind: 'trustTier', raw: 'constructor', expected: LEVEL_SECURE },
      ...Object.entries(V1_LEDGER_TIER_MAP).map(([raw, expected]) => ({ kind: 'ledgerMeta' as const, raw, expected })),
      ...Object.entries(V1_LEDGER_TIER_MAP).map(([raw, expected]) => ({ kind: 'ledgerContent' as const, raw, expected })),
      { kind: 'ledgerContent', raw: '', expected: LEVEL_SECURE },
      ...Object.entries(V1_SNIFFER_VERDICT_MAP).map(([raw, expected]) => ({ kind: 'sniffer' as const, raw, expected })),
      { kind: 'sniffer', raw: 'unknown_verdict', expected: LEVEL_SECURE },
      ...Object.entries(V1_WINDOW_VERDICT_MAP).map(([raw, expected]) => ({ kind: 'window' as const, raw, expected })),
      { kind: 'window', raw: null, expected: LEVEL_SECURE },
      ...Object.entries(V1_MEDIA_JUDGMENT_MAP).map(([raw, expected]) => ({ kind: 'media' as const, raw, expected })),
      { kind: 'media', raw: null, expected: LEVEL_SECURE },
      ...Object.entries(V1_DISPLAY_LEVEL_MAP).map(([raw, expected]) => ({ kind: 'display' as const, raw, expected })),
      { kind: 'secretLoc', expected: LEVEL_SECRET },
      { kind: 'secretIntent', expected: LEVEL_SECRET },
      { kind: 'unreadable', expected: LEVEL_SECURE },
    ];

    const buildInput = (sigs: readonly AtomicSignal[]): V1LevelSignals => {
      const domains: (string | null)[] = [];
      const trustTiers: (string | null)[] = [];
      const snifferVerdicts: (string | null)[] = [];
      const mediaVerdicts: (string | null)[] = [];
      const displayLevels: (string | null)[] = [];
      const winList: (string | null)[] = [];
      let metaTier: string | null = LOW_LEDGER;
      let contentTier: string | null = LOW_LEDGER;
      let targetMeta: string | null = null;
      let targetContent: string | null = null;
      let hasLedger = false;
      let inSecretLocations = false;
      let writeIntentKind: string | null = null;
      let signalUnreadable = false;
      for (const s of sigs) {
        if (s.kind === 'domain') domains.push(s.raw);
        else if (s.kind === 'trustTier') trustTiers.push(s.raw);
        else if (s.kind === 'sniffer') snifferVerdicts.push(s.raw);
        else if (s.kind === 'media') mediaVerdicts.push(s.raw);
        else if (s.kind === 'display') displayLevels.push(s.raw);
        else if (s.kind === 'window') winList.push(s.raw);
        else if (s.kind === 'ledgerMeta') {
          if (!hasLedger) { metaTier = s.raw; hasLedger = true; }
          else if (targetMeta === null) targetMeta = s.raw;
          else displayLevels.push(s.raw === LOW_LEDGER ? keyForLevel(V1_DISPLAY_LEVEL_MAP, LEVEL_PRIVATE) : s.raw === HIGH_LEDGER ? keyForLevel(V1_DISPLAY_LEVEL_MAP, LEVEL_SECURE) : s.raw === SECRET_LEDGER ? keyForLevel(V1_DISPLAY_LEVEL_MAP, LEVEL_SECRET) : s.raw);
        } else if (s.kind === 'ledgerContent') {
          if (!hasLedger) { contentTier = s.raw; hasLedger = true; }
          else if (targetContent === null) targetContent = s.raw;
          else displayLevels.push(s.raw === LOW_LEDGER ? keyForLevel(V1_DISPLAY_LEVEL_MAP, LEVEL_PRIVATE) : s.raw === HIGH_LEDGER ? keyForLevel(V1_DISPLAY_LEVEL_MAP, LEVEL_SECURE) : s.raw === SECRET_LEDGER ? keyForLevel(V1_DISPLAY_LEVEL_MAP, LEVEL_SECRET) : s.raw);
        } else if (s.kind === 'secretLoc') inSecretLocations = true;
        else if (s.kind === 'secretIntent') writeIntentKind = 'secret';
        else if (s.kind === 'unreadable') signalUnreadable = true;
      }
      return {
        activeTrustDomains: domains,
        trustTiers,
        ...(hasLedger ? { ledger: { metadataTier: metaTier, contentTier, targetMetadataTier: targetMeta, targetContentTier: targetContent, decidedBy: 'sniffer', reasons: [], metadataPending: false, contentPending: false } } : {}),
        snifferVerdicts,
        mediaVerdicts,
        displayLevels,
        inSecretLocations,
        writeIntentKind,
        signalUnreadable,
        bodyText: 'short',
        chunks: winList.length > 0 ? [{ text: 'short', windowVerdicts: new Map([[0, winList]]) }] : [],
      };
    };

    for (let trial = 0; trial < 600; trial += 1) {
      const size = 1 + Math.floor(rng() * 7);
      const base: AtomicSignal[] = Array.from({ length: size }, () => pick(universe));
      const baseExpectedMax = maxLevel(...base.map((s) => s.expected));
      const baseRes = resolveV1ItemLevel(buildInput(base));
      expect(baseRes.tier).toBeGreaterThanOrEqual(baseExpectedMax);
      if (baseExpectedMax === LEVEL_SECRET) expect(baseRes.secretTombstone).toBe(true);
      if (baseRes.tier === LEVEL_PRIVATE) expect(baseExpectedMax).toBe(LEVEL_PRIVATE);

      // Monotonicity: adding ANY signal from the universe MUST NEVER lower the resulting level
      const added = pick(universe);
      const extended = [...base, added];
      const extRes = resolveV1ItemLevel(buildInput(extended));
      expect(extRes.tier).toBeGreaterThanOrEqual(baseRes.tier);
      expect(extRes.tier).toBeGreaterThanOrEqual(maxLevel(baseExpectedMax, added.expected));
    }

    // Confirm high signals cannot be lowered even with low override or force rule
    expect(resolveV1ItemLevel({ activeTrustDomains: [HIGH_DOMAIN], overrideTier: LOW_LEDGER, matchesForceLowestOwnerRule: true, bodyText: 'short', chunks: [] }).tier).toBe(LEVEL_SECURE);
    expect(resolveV1ItemLevel({ activeTrustDomains: [LOW_DOMAIN], trustTiers: [HIGH_TRUST_TIER], overrideTier: LOW_LEDGER, bodyText: 'short', chunks: [] }).tier).toBe(LEVEL_SECURE);
    expect(resolveV1ItemLevel({ activeTrustDomains: [LOW_DOMAIN], trustTiers: [SECRET_TRUST_TIER], overrideTier: LOW_LEDGER, bodyText: 'short', chunks: [] }).tier).toBe(LEVEL_SECRET);
    expect(resolveV1ItemLevel({ activeTrustDomains: [LOW_DOMAIN], snifferVerdicts: [HIGH_SNIFFER, LOW_SNIFFER], bodyText: 'short', chunks: [] }).tier).toBe(LEVEL_SECURE);
    expect(resolveV1ItemLevel({ activeTrustDomains: [LOW_DOMAIN], mediaVerdicts: [LOW_MEDIA, HIGH_MEDIA], bodyText: 'short', chunks: [] }).tier).toBe(LEVEL_SECURE);

    // Multi-ledger, extraWindowVerdicts, and long-body monotonicity (for any non-empty signal set)
    const longText = `a${' '.repeat(V1_EXCERPT_MAX_CHARS)}b`;
    for (let trial = 0; trial < 200; trial += 1) {
      const size = 1 + Math.floor(rng() * 6);
      const base: AtomicSignal[] = Array.from({ length: size }, () => pick(universe));
      const added = pick(universe);
      const makeLong = (sigs: readonly AtomicSignal[]): V1LevelSignals => {
        const built = buildInput(sigs);
        return {
          ...built,
          extraWindowVerdicts: sigs.filter((s) => s.kind === 'window').map((s) => s.raw),
          bodyText: longText,
          chunks: [{ text: longText, windowVerdicts: new Map() }],
        };
      };
      const baseRes = resolveV1ItemLevel(makeLong(base));
      const extRes = resolveV1ItemLevel(makeLong([...base, added]));
      expect(baseRes.tier).toBeGreaterThanOrEqual(LEVEL_SECURE);
      expect(extRes.tier).toBeGreaterThanOrEqual(baseRes.tier);
    }
  });
});
