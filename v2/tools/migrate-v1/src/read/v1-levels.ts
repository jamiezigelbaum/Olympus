// v1 -> v2 numeric privacy level mapping (Plan 12 steps 2-3, R24a/b/e, R45).
// ONLY file under v2/tools/migrate-v1/ where legacy v1 level names and S-codes appear.
// Every vocabulary row cites its source at `v1-archive` (`../olympus-v1`). Unknowns fail closed to 10 (or 30 if secret-named).

import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE, type Level, type TierSource } from '@olympus/memory-core';

// v1 excerpt window length (olympus-v1/src/workers/classification/tier-classifier.ts:281); describes v1 data, not a v2 limit.
export const V1_EXCERPT_MAX_CHARS = 1_200; // number-ok: v1 SNIFFER_EXCERPT_MAX_CHARS (tier-classifier.ts:281)
// v1 on-disk WhatsApp folder id (olympus-v1/src/core/olympus-layout.ts); kept in this Rule-6-exempt file.
export const V1_LEGACY_WHATSAPP_SOURCE_ID = 'whatsapp.personal.messages';

// 1. User-facing / Plan 12 step 2 vocabulary (olympus-v1/src/core/contracts.ts:161-163).
export const V1_DISPLAY_LEVEL_MAP: Readonly<Record<string, Level>> = Object.freeze({ public: LEVEL_PRIVATE, personal: LEVEL_PRIVATE, private: LEVEL_SECURE, secret: LEVEL_SECRET, secrets: LEVEL_SECRET });
// 2. Tier-ledger & tier-rules.json keys (contracts.ts:161-164; tier-classifier.ts:95-102; tier-ledger.ts:6510-6522; tier-rules.ts:17-18).
export const V1_LEDGER_TIER_MAP: Readonly<Record<string, Level>> = Object.freeze({ public: LEVEL_PRIVATE, private: LEVEL_PRIVATE, secure: LEVEL_SECURE, secrets: LEVEL_SECRET });
// 3. Store trust domains (source-index/types.ts:4,18,255-259; tier-ledger.ts:5902-5906).
export const V1_TRUST_DOMAIN_MAP: Readonly<Record<string, Level>> = Object.freeze({ public_safe: LEVEL_PRIVATE, internal: LEVEL_PRIVATE, secure_local: LEVEL_SECURE });
// 4. S-code trust tiers (source-index/types.ts:3,239-241,326-330; admission.ts:80-82,182-186; tier-placement.ts:143-167;
//    classification/engine.ts:27,85-189,688; readwise/connector.ts:499; x-bookmarks/connector.ts:95; local-index.ts:17667).
export const V1_TRUST_TIER_MAP: Readonly<Record<string, Level>> = Object.freeze({ S0: LEVEL_PRIVATE, S1: LEVEL_PRIVATE, S2: LEVEL_PRIVATE, S3: LEVEL_PRIVATE, S4: LEVEL_SECURE, 'S4+': LEVEL_SECURE, S5: LEVEL_SECRET });
// 5. Sniffer cached verdicts (sniffer_verdicts.tier, sniffer-store.ts:39,675).
export const V1_SNIFFER_VERDICT_MAP: Readonly<Record<string, Level>> = Object.freeze({ personal: LEVEL_PRIVATE, private: LEVEL_SECURE });
// 6. Per-window verdicts (chunk_window_verdicts.tier, sniffer-store.ts:770; tier-classifier.ts:229; chunk-release.ts:175,192).
export const V1_WINDOW_VERDICT_MAP: Readonly<Record<string, Level>> = Object.freeze({ private: LEVEL_PRIVATE, secure: LEVEL_SECURE, secrets: LEVEL_SECRET });
// 7. Photo media judgments (media_judgments.verdict, connector-store/local-index.ts:739; unjudged -> fail higher).
export const V1_MEDIA_JUDGMENT_MAP: Readonly<Record<string, Level>> = Object.freeze({ ordinary: LEVEL_PRIVATE, sensitive: LEVEL_SECURE, unjudged: LEVEL_SECURE });

const lookup = (table: Readonly<Record<string, Level>>, raw: string, upper = false): Level => {
  const key = upper ? raw.trim().toUpperCase() : raw.trim().toLowerCase();
  return table[key] ?? (key.toLowerCase().includes('secret') ? LEVEL_SECRET : LEVEL_SECURE);
};

export const mapV1DisplayLevel = (raw: string): Level => lookup(V1_DISPLAY_LEVEL_MAP, raw);
export const mapV1LedgerTier = (raw: string): Level => lookup(V1_LEDGER_TIER_MAP, raw);
export const mapV1TrustDomain = (raw: string): Level => lookup(V1_TRUST_DOMAIN_MAP, raw);
export const mapV1TrustTier = (raw: string): Level => lookup(V1_TRUST_TIER_MAP, raw, true);
export const mapV1SnifferVerdict = (raw: string): Level => lookup(V1_SNIFFER_VERDICT_MAP, raw);
export const mapV1WindowVerdict = (raw: string): Level => lookup(V1_WINDOW_VERDICT_MAP, raw);
export const mapV1MediaJudgment = (raw: string): Level => lookup(V1_MEDIA_JUDGMENT_MAP, raw);

export function maxLevel(...levels: readonly (Level | null | undefined)[]): Level {
  let hi: Level = LEVEL_PRIVATE;
  for (const lvl of levels) if (lvl !== null && lvl !== undefined && lvl > hi) hi = lvl;
  return hi;
}

/** Exact surrogate-safe 1,200-char window count matching olympus-v1/src/workers/classification/chunk-release.ts:158-165. */
export function countV1ExcerptWindows(text: string): number {
  if (!text.trim()) return 0;
  let count = 0;
  for (let offset = 0; offset < text.length; count += 1) {
    let end = Math.min(text.length, offset + V1_EXCERPT_MAX_CHARS);
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end = Math.max(offset + 1, end - 1); // number-ok: UTF-16 high-surrogate range
    }
    offset = end;
  }
  return count;
}

export interface V1ChunkCoverageInput { readonly text: string; readonly windowVerdicts: ReadonlyMap<number, string>; }
export interface V1LevelSignals {
  readonly activeTrustDomains: readonly string[]; readonly trustTiers: readonly string[];
  readonly ledger?: { readonly metadataTier: string; readonly contentTier: string; readonly targetMetadataTier?: string | null; readonly targetContentTier?: string | null; readonly decidedBy: string; readonly reasons: readonly string[]; readonly metadataPending: boolean; readonly contentPending: boolean } | null;
  readonly overrideTier?: string | null; readonly overrideNotSecret?: boolean;
  readonly snifferVerdicts?: readonly string[]; readonly mediaVerdict?: string | null;
  readonly inSecretLocations?: boolean; readonly writeIntentKind?: string | null;
  readonly matchesForceLowestOwnerRule?: boolean; readonly bodyText: string; readonly chunks: readonly V1ChunkCoverageInput[];
}
export interface V1ResolvedLevel {
  readonly tier: Level; readonly tierSource: TierSource; readonly minExpectedLevel: Level;
  readonly secretTombstone: boolean; readonly rejudgePending: boolean;
}

const mk = (tier: Level, tierSource: TierSource, minExpectedLevel: Level, secretTombstone = false, rejudgePending = false): V1ResolvedLevel =>
  ({ tier, tierSource, minExpectedLevel, secretTombstone, rejudgePending });

export function resolveV1ItemLevel(signals: V1LevelSignals): V1ResolvedLevel {
  const ledger = signals.ledger ?? null;
  const levels: Level[] = [
    ...signals.activeTrustDomains.map(mapV1TrustDomain), ...signals.trustTiers.map(mapV1TrustTier),
    ...(ledger ? [mapV1LedgerTier(ledger.metadataTier), mapV1LedgerTier(ledger.contentTier), ...(ledger.targetMetadataTier ? [mapV1LedgerTier(ledger.targetMetadataTier)] : []), ...(ledger.targetContentTier ? [mapV1LedgerTier(ledger.targetContentTier)] : [])] : []),
    ...(signals.overrideTier ? [mapV1LedgerTier(signals.overrideTier)] : []),
    ...(signals.snifferVerdicts ?? []).map(mapV1SnifferVerdict),
    ...(signals.mediaVerdict ? [mapV1MediaJudgment(signals.mediaVerdict)] : []),
  ];
  for (const ch of signals.chunks) for (const wt of ch.windowVerdicts.values()) levels.push(mapV1WindowVerdict(wt));
  if (signals.writeIntentKind === 'secret' || (signals.inSecretLocations === true && signals.overrideNotSecret !== true && (!ledger || levels.includes(LEVEL_SECRET)))) levels.push(LEVEL_SECRET);

  const hi = maxLevel(...levels);
  if (hi === LEVEL_SECRET) return mk(LEVEL_SECRET, 'secret_screen', LEVEL_SECRET, true);
  const reasons = ledger?.reasons ?? [];
  if (ledger?.metadataPending || ledger?.contentPending || reasons.includes('content:owner_override_secret_review') || signals.mediaVerdict === 'unjudged') {
    return mk(maxLevel(hi, LEVEL_SECURE), 'pending', hi, false, true);
  }
  if (hi >= LEVEL_SECURE) {
    return mk(hi, signals.overrideTier || ledger?.decidedBy === 'override' ? 'manual' : ledger?.decidedBy === 'owner_rule' ? 'owner_rule' : 'judge', hi);
  }
  // Lowest v1 level (0): apply R24(a) / Plan 12 step 3 long-item rule.
  if (signals.overrideTier || ledger?.decidedBy === 'override') return mk(LEVEL_PRIVATE, 'manual', LEVEL_PRIVATE);
  if (ledger?.decidedBy === 'owner_rule' || reasons.some((r) => r.startsWith('metadata:owner_rule:')) || signals.matchesForceLowestOwnerRule) return mk(LEVEL_PRIVATE, 'owner_rule', LEVEL_PRIVATE);
  if (signals.bodyText.replace(/\s+/g, ' ').trim().length <= V1_EXCERPT_MAX_CHARS || reasons.includes('content:names_only')) return mk(LEVEL_PRIVATE, 'judge', LEVEL_PRIVATE);

  let allCovered = signals.chunks.length > 0;
  for (const ch of signals.chunks) {
    for (let w = 0, n = countV1ExcerptWindows(ch.text); w < n; w += 1) {
      const v = ch.windowVerdicts.get(w);
      if (!v || mapV1WindowVerdict(v) !== LEVEL_PRIVATE) { allCovered = false; break; }
    }
    if (!allCovered) break;
  }
  return allCovered ? mk(LEVEL_PRIVATE, 'judge', LEVEL_PRIVATE) : mk(LEVEL_SECURE, 'pending', LEVEL_PRIVATE, false, true);
}
