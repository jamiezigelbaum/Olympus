// v1 -> v2 numeric privacy level mapping (Plan 12 steps 2-3, R24a/b/e, R45).
// ONLY file under v2/tools/migrate-v1/ where legacy v1 level names and S-codes appear.
// Single derivation point: `resolveV1ItemLevel` gathers every signal across all v1 vocabularies
// and takes the most restrictive. Missing or unreadable signals fail closed to Secure (10) pending.

import {
  LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE, type Level, type TierSource,
} from '@olympus/memory-core';

export const V1_EXCERPT_MAX_CHARS = 1_200; // number-ok: v1 SNIFFER_EXCERPT_MAX_CHARS
export const V1_LEGACY_WHATSAPP_SOURCE_ID = 'whatsapp.personal.messages';

const isHighSurrogate = (c: number): boolean => c >= 0xd800 && c <= 0xdbff; // number-ok: UTF-16
const isLowSurrogate = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff; // number-ok: UTF-16

function tbl(entries: Record<string, Level>): Readonly<Record<string, Level>> {
  return Object.freeze(Object.assign(Object.create(null) as Record<string, Level>, entries));
}

// 1. User-facing / Plan 12 step 2 vocabulary (tier-rules.ts:295-311; contracts.ts:161-163).
export const V1_DISPLAY_LEVEL_MAP = tbl({
  public: LEVEL_PRIVATE, personal: LEVEL_PRIVATE,
  private: LEVEL_SECURE, secret: LEVEL_SECRET, secrets: LEVEL_SECRET,
});

// 2. Tier-ledger & tier-rules.json keys (privacy-language.ts:2-7; tier-ledger.ts:6422).
export const V1_LEDGER_TIER_MAP = tbl({
  public: LEVEL_PRIVATE, private: LEVEL_PRIVATE, secure: LEVEL_SECURE, secrets: LEVEL_SECRET,
});

// 3. Store trust domains (source-index/types.ts:255-258,326-330; tier-ledger.ts:5902-5906).
export const V1_TRUST_DOMAIN_MAP = tbl({
  public_safe: LEVEL_PRIVATE, internal: LEVEL_PRIVATE, secure_local: LEVEL_SECURE,
});

// 4. S-code trust tiers (source-index/types.ts:3,239-241,326-330; admission.ts:80-81).
export const V1_TRUST_TIER_MAP = tbl({
  S0: LEVEL_PRIVATE, S1: LEVEL_PRIVATE, S2: LEVEL_PRIVATE, S3: LEVEL_PRIVATE,
  S4: LEVEL_SECURE, 'S4+': LEVEL_SECURE, S5: LEVEL_SECRET,
});

// 5. Sniffer cached verdicts (sniffer_verdicts.tier, sniffer-store.ts:236-237,675).
export const V1_SNIFFER_VERDICT_MAP = tbl({
  personal: LEVEL_PRIVATE, private: LEVEL_SECURE,
});

// 6. Per-window verdicts (chunk_window_verdicts.tier, sniffer-store.ts:766-771).
export const V1_WINDOW_VERDICT_MAP = tbl({
  private: LEVEL_PRIVATE, secure: LEVEL_SECURE, secrets: LEVEL_SECRET,
});

// 7. Photo media judgments (media_judgments.verdict, connector-store/local-index.ts:737-739).
export const V1_MEDIA_JUDGMENT_MAP = tbl({
  ordinary: LEVEL_PRIVATE, sensitive: LEVEL_SECURE, unjudged: LEVEL_SECURE,
});

interface EvalSig {
  readonly level: Level;
  readonly pending: boolean;
}

const PENDING_MEDIA = new Set(['unjudged']);

function evalVocab(
  table: Readonly<Record<string, Level>>,
  raw: string | null | undefined,
  upper = false,
  pend?: ReadonlySet<string>,
): EvalSig {
  if (typeof raw !== 'string') return { level: LEVEL_SECURE, pending: true };
  const trimmed = raw.trim();
  if (!trimmed) return { level: LEVEL_SECURE, pending: true };
  const key = upper ? trimmed.toUpperCase() : trimmed.toLowerCase();
  if (Object.hasOwn(table, key)) {
    return { level: table[key]!, pending: pend?.has(key) === true };
  }
  if (key.toLowerCase().includes('secret')) return { level: LEVEL_SECRET, pending: false };
  return { level: LEVEL_SECURE, pending: true };
}

export const mapV1DisplayLevel = (raw: string): Level =>
  evalVocab(V1_DISPLAY_LEVEL_MAP, raw).level;
export const mapV1LedgerTier = (raw: string): Level =>
  evalVocab(V1_LEDGER_TIER_MAP, raw).level;
export const mapV1TrustDomain = (raw: string): Level =>
  evalVocab(V1_TRUST_DOMAIN_MAP, raw).level;
export const mapV1TrustTier = (raw: string): Level =>
  evalVocab(V1_TRUST_TIER_MAP, raw, true).level;
export const mapV1SnifferVerdict = (raw: string): Level =>
  evalVocab(V1_SNIFFER_VERDICT_MAP, raw).level;
export const mapV1WindowVerdict = (raw: string): Level =>
  evalVocab(V1_WINDOW_VERDICT_MAP, raw).level;
export const mapV1MediaJudgment = (raw: string): Level =>
  evalVocab(V1_MEDIA_JUDGMENT_MAP, raw, false, PENDING_MEDIA).level;

export function maxLevel(...levels: readonly (Level | null | undefined)[]): Level {
  let hi: Level = LEVEL_PRIVATE;
  for (const lvl of levels) {
    if (lvl !== null && lvl !== undefined && lvl > hi) hi = lvl;
  }
  return hi;
}

/** Surrogate-safe 1,200-char raw window count matching v1 chunk-release.ts:158-165. */
export function countV1ExcerptWindows(text: string): number {
  let count = 0;
  for (let off = 0; off < text.length; count += 1) {
    let end = Math.min(text.length, off + V1_EXCERPT_MAX_CHARS);
    if (
      end < text.length &&
      isHighSurrogate(text.charCodeAt(end - 1)) &&
      isLowSurrogate(text.charCodeAt(end))
    ) {
      end = Math.max(off + 1, end - 1);
    }
    off = end;
  }
  return count;
}

export interface V1ChunkCoverageInput {
  readonly text: string;
  readonly windowVerdicts: ReadonlyMap<number, readonly (string | null | undefined)[]>;
}

export interface V1LedgerSignal {
  readonly metadataTier: string | null | undefined;
  readonly contentTier: string | null | undefined;
  readonly targetMetadataTier?: string | null;
  readonly targetContentTier?: string | null;
  readonly storedTrustDomain?: string | null;
  readonly storedTrustTier?: string | null;
  readonly decidedBy: string;
  readonly reasons: readonly string[];
  readonly metadataPending: boolean;
  readonly contentPending: boolean;
}

export interface V1LevelSignals {
  readonly activeTrustDomains?: readonly (string | null | undefined)[];
  readonly trustTiers?: readonly (string | null | undefined)[];
  readonly ledger?: V1LedgerSignal | null;
  readonly ledgers?: readonly V1LedgerSignal[] | null;
  readonly overrideTier?: string | null;
  readonly overrideTiers?: readonly (string | null | undefined)[];
  readonly snifferVerdicts?: readonly (string | null | undefined)[];
  readonly extraWindowVerdicts?: readonly (string | null | undefined)[];
  readonly mediaVerdicts?: readonly (string | null | undefined)[];
  readonly displayLevels?: readonly (string | null | undefined)[];
  readonly inSecretLocations?: boolean;
  readonly writeIntentKind?: string | null;
  readonly writeIntentKinds?: readonly (string | null | undefined)[];
  readonly signalUnreadable?: boolean;
  readonly matchesForceLowestOwnerRule?: boolean;
  readonly bodyText: string;
  readonly chunks: readonly V1ChunkCoverageInput[];
}

export interface V1ResolvedLevel {
  readonly tier: Level;
  readonly tierSource: TierSource;
  readonly minExpectedLevel: Level;
  readonly secretTombstone: boolean;
  readonly rejudgePending: boolean;
}

function mk(
  tier: Level,
  tierSource: TierSource,
  minExpectedLevel: Level,
  secretTombstone = false,
  rejudgePending = false,
): V1ResolvedLevel {
  return { tier, tierSource, minExpectedLevel, secretTombstone, rejudgePending };
}

/** Sole derivation point for a v1 item's 2.0 privacy level across every v1 vocabulary. */
export function resolveV1ItemLevel(signals: V1LevelSignals): V1ResolvedLevel {
  const entries: EvalSig[] = [];
  for (const d of signals.activeTrustDomains ?? []) entries.push(evalVocab(V1_TRUST_DOMAIN_MAP, d));
  for (const t of signals.trustTiers ?? []) entries.push(evalVocab(V1_TRUST_TIER_MAP, t, true));

  const ledgerList: V1LedgerSignal[] = [];
  if (signals.ledger === null || signals.ledgers === null) {
    entries.push({ level: LEVEL_SECURE, pending: true });
  }
  if (signals.ledger) ledgerList.push(signals.ledger);
  if (signals.ledgers) ledgerList.push(...signals.ledgers);
  for (const l of ledgerList) {
    entries.push(
      evalVocab(V1_LEDGER_TIER_MAP, l.metadataTier),
      evalVocab(V1_LEDGER_TIER_MAP, l.contentTier),
    );
    for (const opt of [l.targetMetadataTier, l.targetContentTier]) {
      if (opt != null) entries.push(evalVocab(V1_LEDGER_TIER_MAP, opt));
    }
    if (l.storedTrustDomain != null) {
      entries.push(evalVocab(V1_TRUST_DOMAIN_MAP, l.storedTrustDomain));
    }
    if (l.storedTrustTier != null) {
      entries.push(evalVocab(V1_TRUST_TIER_MAP, l.storedTrustTier, true));
    }
    if (
      l.metadataPending ||
      l.contentPending ||
      l.reasons.includes('content:owner_override_secret_review')
    ) {
      entries.push({ level: LEVEL_SECURE, pending: true });
    }
  }

  const overrides: (string | null | undefined)[] = [...(signals.overrideTiers ?? [])];
  if (signals.overrideTier != null) overrides.push(signals.overrideTier);
  for (const ov of overrides) entries.push(evalVocab(V1_LEDGER_TIER_MAP, ov));
  for (const v of signals.snifferVerdicts ?? []) entries.push(evalVocab(V1_SNIFFER_VERDICT_MAP, v));
  for (const m of signals.mediaVerdicts ?? []) {
    entries.push(evalVocab(V1_MEDIA_JUDGMENT_MAP, m, false, PENDING_MEDIA));
  }
  for (const d of signals.displayLevels ?? []) entries.push(evalVocab(V1_DISPLAY_LEVEL_MAP, d));
  for (const wt of signals.extraWindowVerdicts ?? []) {
    entries.push(evalVocab(V1_WINDOW_VERDICT_MAP, wt));
  }
  for (const ch of signals.chunks) {
    for (const list of ch.windowVerdicts.values()) {
      for (const wt of list) entries.push(evalVocab(V1_WINDOW_VERDICT_MAP, wt));
    }
  }
  const hasSecretIntent =
    signals.writeIntentKind === 'secret' || (signals.writeIntentKinds ?? []).includes('secret');
  if (signals.inSecretLocations === true || hasSecretIntent) {
    entries.push({ level: LEVEL_SECRET, pending: false });
  }
  if (signals.signalUnreadable === true) entries.push({ level: LEVEL_SECURE, pending: true });
  if (entries.length === 0) return mk(LEVEL_SECURE, 'pending', LEVEL_SECURE, false, true);

  let hi: Level = LEVEL_PRIVATE;
  let anyPending = false;
  for (const e of entries) {
    if (e.level > hi) hi = e.level;
    if (e.pending) anyPending = true;
  }
  if (hi === LEVEL_SECRET) return mk(LEVEL_SECRET, 'secret_screen', LEVEL_SECRET, true);
  if (anyPending) {
    const lvl = maxLevel(hi, LEVEL_SECURE);
    return mk(lvl, 'pending', lvl, false, true);
  }

  const isManual = overrides.length > 0 || ledgerList.some((l) => l.decidedBy === 'override');
  const isRule =
    signals.matchesForceLowestOwnerRule === true ||
    ledgerList.some(
      (l) =>
        l.decidedBy === 'owner_rule' ||
        l.reasons.some((r) => r.startsWith('metadata:owner_rule:')),
    );
  if (hi >= LEVEL_SECURE) {
    return mk(hi, isManual ? 'manual' : isRule ? 'owner_rule' : 'judge', hi);
  }

  // Every signal agrees on v1's lowest level (0); apply R24(a) raw length before whitespace change.
  if (isManual) return mk(LEVEL_PRIVATE, 'manual', LEVEL_PRIVATE);
  if (isRule) return mk(LEVEL_PRIVATE, 'owner_rule', LEVEL_PRIVATE);
  if (signals.bodyText.length <= V1_EXCERPT_MAX_CHARS) {
    return mk(LEVEL_PRIVATE, 'judge', LEVEL_PRIVATE);
  }
  let allCovered = signals.chunks.length > 0;
  let coveredChars = 0;
  let totalWindows = 0;
  for (const ch of signals.chunks) {
    coveredChars += ch.text.length;
    const n = countV1ExcerptWindows(ch.text);
    totalWindows += n;
    for (let w = 0; w < n; w += 1) {
      const list = ch.windowVerdicts.get(w);
      if (
        !list ||
        list.length === 0 ||
        list.some((wt) => {
          const ev = evalVocab(V1_WINDOW_VERDICT_MAP, wt);
          return ev.level !== LEVEL_PRIVATE || ev.pending;
        })
      ) {
        allCovered = false;
        break;
      }
    }
    if (!allCovered) break;
  }
  if (allCovered && totalWindows > 0 && coveredChars >= signals.bodyText.length) {
    return mk(LEVEL_PRIVATE, 'judge', LEVEL_PRIVATE);
  }
  return mk(LEVEL_SECURE, 'pending', LEVEL_PRIVATE, false, true);
}
