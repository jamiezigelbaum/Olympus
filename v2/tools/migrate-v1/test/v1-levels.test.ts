// Unit tests for v1 -> v2 privacy level mapping (Plan 12 steps 2-3, R24a/b/e, R45).
// Uses v2/testkit.ts only; imports v1 legacy vocabulary keys from the single exempt mapping module.

import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE } from '@olympus/memory-core';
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
  resolveV1ItemLevel,
} from '../src/read/v1-levels.ts';

describe('v1-levels mapping table (R24e, R45)', () => {
  test('maps every documented v1 vocabulary row to the exact numeric v2 level', () => {
    // Display / Plan 12 step 2 vocabulary
    for (const [k, expected] of Object.entries(V1_DISPLAY_LEVEL_MAP)) {
      expect(mapV1DisplayLevel(k)).toBe(expected);
    }
    expect(mapV1DisplayLevel('private')).toBe(LEVEL_SECURE);
    expect(mapV1DisplayLevel('secret')).toBe(LEVEL_SECRET);

    // Tier-ledger vocabulary (where stored 'private' was v1 lowest, 'secure' was protected)
    expect(mapV1LedgerTier('public')).toBe(LEVEL_PRIVATE);
    expect(mapV1LedgerTier('private')).toBe(LEVEL_PRIVATE);
    expect(mapV1LedgerTier('secure')).toBe(LEVEL_SECURE);
    expect(mapV1LedgerTier('secrets')).toBe(LEVEL_SECRET);

    // Trust domains
    expect(mapV1TrustDomain('public_safe')).toBe(LEVEL_PRIVATE);
    expect(mapV1TrustDomain('internal')).toBe(LEVEL_PRIVATE);
    expect(mapV1TrustDomain('secure_local')).toBe(LEVEL_SECURE);

    // S-codes (check all table keys without repeating banned codes in this file)
    for (const [code, expected] of Object.entries(V1_TRUST_TIER_MAP)) {
      expect(mapV1TrustTier(code)).toBe(expected);
    }
    expect(mapV1TrustTier('S4')).toBe(LEVEL_SECURE);
    expect(mapV1TrustTier('S4+')).toBe(LEVEL_SECURE);
    expect(mapV1TrustTier('S5')).toBe(LEVEL_SECRET);

    // Sniffer verdicts
    for (const [v, expected] of Object.entries(V1_SNIFFER_VERDICT_MAP)) {
      expect(mapV1SnifferVerdict(v)).toBe(expected);
    }
    expect(mapV1SnifferVerdict('private')).toBe(LEVEL_SECURE);

    // Window verdicts & media judgments
    for (const [v, expected] of Object.entries(V1_WINDOW_VERDICT_MAP)) {
      expect(mapV1WindowVerdict(v)).toBe(expected);
    }
    for (const [v, expected] of Object.entries(V1_MEDIA_JUDGMENT_MAP)) {
      expect(mapV1MediaJudgment(v)).toBe(expected);
    }
    expect(mapV1MediaJudgment('unjudged')).toBe(LEVEL_SECURE);
  });

  test('fails closed to Secure (10) or Secret (30) on unrecognized values', () => {
    expect(mapV1DisplayLevel('mystery_level')).toBe(LEVEL_SECURE);
    expect(mapV1LedgerTier('x-custom')).toBe(LEVEL_SECURE);
    expect(mapV1TrustDomain('x-extension-domain')).toBe(LEVEL_SECURE);
    expect(mapV1TrustTier('S9')).toBe(LEVEL_SECURE);
    expect(mapV1SnifferVerdict('uncertain')).toBe(LEVEL_SECURE);
    expect(mapV1WindowVerdict('unknown')).toBe(LEVEL_SECURE);
    expect(mapV1MediaJudgment('corrupt')).toBe(LEVEL_SECURE);
    expect(mapV1LedgerTier('top_secret_custom')).toBe(LEVEL_SECRET);
  });

  test('NEVER maps any v1 protected or secret item to level 0 (R24e guard)', () => {
    const protectedInputs = [
      // Protected via store domain
      { activeTrustDomains: ['secure_local'], trustTiers: ['S4'], bodyText: 'short', chunks: [] },
      // Protected via dual store (R24b)
      { activeTrustDomains: ['internal', 'secure_local'], trustTiers: ['S4'], bodyText: 'short', chunks: [] },
      // Protected via ledger metadata_tier higher than content_tier
      { activeTrustDomains: ['internal'], trustTiers: [], ledger: { metadataTier: 'secure', contentTier: 'private', decidedBy: 'sniffer', reasons: [], metadataPending: false, contentPending: false }, bodyText: 'short', chunks: [] },
      // Protected via ledger content_tier higher than metadata_tier
      { activeTrustDomains: ['internal'], trustTiers: [], ledger: { metadataTier: 'private', contentTier: 'secure', decidedBy: 'sniffer', reasons: [], metadataPending: false, contentPending: false }, bodyText: 'short', chunks: [] },
      // Protected via sniffer verdict 'private'
      { activeTrustDomains: ['internal'], trustTiers: [], snifferVerdicts: ['private'], bodyText: 'short', chunks: [] },
      // Protected via window verdict 'secure'
      { activeTrustDomains: ['internal'], trustTiers: [], bodyText: 'short', chunks: [{ text: 'short', windowVerdicts: new Map([[0, 'secure']]) }] },
      // Protected via media judgment 'sensitive'
      { activeTrustDomains: ['internal'], trustTiers: [], mediaVerdict: 'sensitive', bodyText: 'short', chunks: [] },
      // Protected via S4+
      { activeTrustDomains: ['internal'], trustTiers: ['S4+'], bodyText: 'short', chunks: [] },
      // Secret via ledger
      { activeTrustDomains: ['secure_local'], trustTiers: ['S5'], ledger: { metadataTier: 'secrets', contentTier: 'secrets', decidedBy: 'secret_detector', reasons: [], metadataPending: false, contentPending: false }, bodyText: 'leaked', chunks: [] },
      // Secret via secret_locations
      { activeTrustDomains: ['secure_local'], trustTiers: [], inSecretLocations: true, bodyText: 'leaked', chunks: [] },
      // Secret via write intent
      { activeTrustDomains: ['internal'], trustTiers: [], writeIntentKind: 'secret', bodyText: 'leaked', chunks: [] },
      // Secret via window verdict
      { activeTrustDomains: ['internal'], trustTiers: [], bodyText: 'short', chunks: [{ text: 'short', windowVerdicts: new Map([[0, 'secrets']]) }] },
    ];

    for (const input of protectedInputs) {
      const res = resolveV1ItemLevel(input);
      expect(res.tier).not.toBe(LEVEL_PRIVATE);
      expect(res.tier).toBeGreaterThanOrEqual(LEVEL_SECURE);
    }

    // Secret inputs must specifically land at 30 with secretTombstone = true
    const secretCases = protectedInputs.slice(-4);
    for (const input of secretCases) {
      const res = resolveV1ItemLevel(input);
      expect(res.tier).toBe(LEVEL_SECRET);
      expect(res.secretTombstone).toBe(true);
    }
  });

  test('enforces R24(a) 1,200-char long-item rule and surrogate-safe windowing', () => {
    const exact1200 = 'a'.repeat(V1_EXCERPT_MAX_CHARS);
    const over1200 = 'a'.repeat(V1_EXCERPT_MAX_CHARS + 1);
    const baseLedger = {
      metadataTier: 'private', contentTier: 'private', decidedBy: 'sniffer',
      reasons: [], metadataPending: false, contentPending: false,
    };

    // <= 1,200 chars settles at 0
    const shortRes = resolveV1ItemLevel({
      activeTrustDomains: ['internal'], trustTiers: [], ledger: baseLedger,
      bodyText: exact1200, chunks: [{ text: exact1200, windowVerdicts: new Map() }],
    });
    expect(shortRes.tier).toBe(LEVEL_PRIVATE);
    expect(shortRes.rejudgePending).toBe(false);

    // > 1,200 chars with 0 window verdicts -> Secure (10) pending
    const longZero = resolveV1ItemLevel({
      activeTrustDomains: ['internal'], trustTiers: [], ledger: baseLedger,
      bodyText: over1200, chunks: [{ text: over1200, windowVerdicts: new Map() }],
    });
    expect(longZero.tier).toBe(LEVEL_SECURE);
    expect(longZero.tierSource).toBe('pending');
    expect(longZero.rejudgePending).toBe(true);

    // > 1,200 chars with partial window verdicts -> Secure (10) pending
    const longPartial = resolveV1ItemLevel({
      activeTrustDomains: ['internal'], trustTiers: [], ledger: baseLedger,
      bodyText: over1200, chunks: [{ text: over1200, windowVerdicts: new Map([[0, 'private']]) }],
    });
    expect(longPartial.tier).toBe(LEVEL_SECURE);
    expect(longPartial.tierSource).toBe('pending');
    expect(longPartial.rejudgePending).toBe(true);

    // > 1,200 chars with full window verdicts covering all windows -> settled 0
    const longFull = resolveV1ItemLevel({
      activeTrustDomains: ['internal'], trustTiers: [], ledger: baseLedger,
      bodyText: over1200, chunks: [{ text: over1200, windowVerdicts: new Map([[0, 'private'], [1, 'private']]) }],
    });
    expect(longFull.tier).toBe(LEVEL_PRIVATE);
    expect(longFull.tierSource).toBe('judge');
    expect(longFull.rejudgePending).toBe(false);

    // > 1,200 chars with owner rule -> settled 0 ('owner_rule')
    const longRule = resolveV1ItemLevel({
      activeTrustDomains: ['internal'], trustTiers: [],
      ledger: { ...baseLedger, decidedBy: 'owner_rule', reasons: ['metadata:owner_rule:force'] },
      bodyText: over1200, chunks: [{ text: over1200, windowVerdicts: new Map() }],
    });
    expect(longRule.tier).toBe(LEVEL_PRIVATE);
    expect(longRule.tierSource).toBe('owner_rule');

    // > 1,200 chars with manual override -> settled 0 ('manual')
    const longManual = resolveV1ItemLevel({
      activeTrustDomains: ['internal'], trustTiers: [],
      ledger: { ...baseLedger, decidedBy: 'override' },
      overrideTier: 'private',
      bodyText: over1200, chunks: [{ text: over1200, windowVerdicts: new Map() }],
    });
    expect(longManual.tier).toBe(LEVEL_PRIVATE);
    expect(longManual.tierSource).toBe('manual');

    // Surrogate pair sitting right at index 1199..1200 must not be split (needs 2 windows)
    const withSurrogateAtEdge = `${'x'.repeat(V1_EXCERPT_MAX_CHARS - 1)}\u{1F680}`;
    expect(withSurrogateAtEdge.length).toBe(V1_EXCERPT_MAX_CHARS + 1);
    expect(countV1ExcerptWindows(withSurrogateAtEdge)).toBe(2);
  });
});
