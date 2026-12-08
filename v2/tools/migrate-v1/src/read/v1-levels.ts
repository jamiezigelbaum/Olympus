// v1 -> v2 numeric privacy level mapping (Plan 12 steps 2-3, R24a/b/e, R45).
// ONLY file under v2/tools/migrate-v1/ where legacy v1 level names and S-codes appear.
// Single derivation point: `resolveV1ItemLevel` gathers every signal across all v1 vocabularies
// and takes the most restrictive. Missing or unreadable signals fail closed to Secure (10) pending.

import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE, type Level, type TierSource } from '@olympus/memory-core';

export const V1_EXCERPT_MAX_CHARS = 1_200; // number-ok: v1 SNIFFER_EXCERPT_MAX_CHARS (tier-classifier.ts:281)
export const V1_LEGACY_WHATSAPP_SOURCE_ID = 'whatsapp.personal.messages';

const tbl = (e: Record<string, Level>): Readonly<Record<string, Level>> => Object.freeze(Object.assign(Object.create(null) as Record<string, Level>, e));
// 1. User-facing / Plan 12 step 2 vocabulary (tier-rules.ts:295-311; contracts.ts:161-163).
export const V1_DISPLAY_LEVEL_MAP = tbl({ public: LEVEL_PRIVATE, personal: LEVEL_PRIVATE, private: LEVEL_SECURE, secret: LEVEL_SECRET, secrets: LEVEL_SECRET });
// 2. Tier-ledger & tier-rules.json keys (privacy-language.ts:2-7; tier-ledger.ts:6422; tier-rules.ts:17-18).
export const V1_LEDGER_TIER_MAP = tbl({ public: LEVEL_PRIVATE, private: LEVEL_PRIVATE, secure: LEVEL_SECURE, secrets: LEVEL_SECRET });
// 3. Store trust domains (source-index/types.ts:255-258,326-330; tier-ledger.ts:5902-5906).
export const V1_TRUST_DOMAIN_MAP = tbl({ public_safe: LEVEL_PRIVATE, internal: LEVEL_PRIVATE, secure_local: LEVEL_SECURE });
// 4. S-code trust tiers (source-index/types.ts:3,239-241,326-330; admission.ts:80-81).
export const V1_TRUST_TIER_MAP = tbl({ S0: LEVEL_PRIVATE, S1: LEVEL_PRIVATE, S2: LEVEL_PRIVATE, S3: LEVEL_PRIVATE, S4: LEVEL_SECURE, 'S4+': LEVEL_SECURE, S5: LEVEL_SECRET });
// 5. Sniffer cached verdicts (sniffer_verdicts.tier, sniffer-store.ts:236-237,675; tier-owner-items.ts:571-572).
export const V1_SNIFFER_VERDICT_MAP = tbl({ personal: LEVEL_PRIVATE, private: LEVEL_SECURE });
// 6. Per-window verdicts (chunk_window_verdicts.tier, sniffer-store.ts:766-771; chunk-release.ts:175-192).
export const V1_WINDOW_VERDICT_MAP = tbl({ private: LEVEL_PRIVATE, secure: LEVEL_SECURE, secrets: LEVEL_SECRET });
// 7. Photo media judgments (media_judgments.verdict, connector-store/local-index.ts:737-739,3502-3506,7745-7751).
export const V1_MEDIA_JUDGMENT_MAP = tbl({ ordinary: LEVEL_PRIVATE, sensitive: LEVEL_SECURE, unjudged: LEVEL_SECURE });

interface EvalSig { readonly level: Level; readonly pending: boolean; }
const PENDING_MEDIA = new Set(['unjudged']);

function evalVocab(table: Readonly<Record<string, Level>>, raw: string | null | undefined, upper = false, pend?: ReadonlySet<string>): EvalSig {
  if (typeof raw !== 'string') return { level: LEVEL_SECURE, pending: true };
  const s = raw.trim();
  if (!s) return { level: LEVEL_SECURE, pending: true };
  const k = upper ? s.toUpperCase() : s.toLowerCase();
  if (Object.hasOwn(table, k)) return { level: table[k]!, pending: pend?.has(k) === true };
  return k.toLowerCase().includes('secret') ? { level: LEVEL_SECRET, pending: false } : { level: LEVEL_SECURE, pending: true };
}

export const mapV1DisplayLevel = (raw: string): Level => evalVocab(V1_DISPLAY_LEVEL_MAP, raw).level;
export const mapV1LedgerTier = (raw: string): Level => evalVocab(V1_LEDGER_TIER_MAP, raw).level;
export const mapV1TrustDomain = (raw: string): Level => evalVocab(V1_TRUST_DOMAIN_MAP, raw).level;
export const mapV1TrustTier = (raw: string): Level => evalVocab(V1_TRUST_TIER_MAP, raw, true).level;
export const mapV1SnifferVerdict = (raw: string): Level => evalVocab(V1_SNIFFER_VERDICT_MAP, raw).level;
export const mapV1WindowVerdict = (raw: string): Level => evalVocab(V1_WINDOW_VERDICT_MAP, raw).level;
export const mapV1MediaJudgment = (raw: string): Level => evalVocab(V1_MEDIA_JUDGMENT_MAP, raw, false, PENDING_MEDIA).level;

export function maxLevel(...levels: readonly (Level | null | undefined)[]): Level {
  let hi: Level = LEVEL_PRIVATE;
  for (const lvl of levels) if (lvl !== null && lvl !== undefined && lvl > hi) hi = lvl;
  return hi;
}

/** Exact surrogate-safe 1,200-char raw window count matching olympus-v1/src/workers/classification/chunk-release.ts:158-165. */
export function countV1ExcerptWindows(text: string): number {
  let count = 0;
  for (let off = 0; off < text.length; count += 1) {
    let end = Math.min(text.length, off + V1_EXCERPT_MAX_CHARS);
    if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff && text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end = Math.max(off + 1, end - 1); // number-ok: UTF-16 surrogate pair
    off = end;
  }
  return count;
}

export interface V1ChunkCoverageInput { readonly text: string; readonly windowVerdicts: ReadonlyMap<number, readonly (string | null | undefined)[]>; }
export interface V1LedgerSignal { readonly metadataTier: string | null | undefined; readonly contentTier: string | null | undefined; readonly targetMetadataTier?: string | null; readonly targetContentTier?: string | null; readonly storedTrustDomain?: string | null; readonly storedTrustTier?: string | null; readonly decidedBy: string; readonly reasons: readonly string[]; readonly metadataPending: boolean; readonly contentPending: boolean; }
export interface V1LevelSignals { readonly activeTrustDomains?: readonly (string | null | undefined)[]; readonly trustTiers?: readonly (string | null | undefined)[]; readonly ledger?: V1LedgerSignal | null; readonly overrideTier?: string | null; readonly snifferVerdicts?: readonly (string | null | undefined)[]; readonly mediaVerdicts?: readonly (string | null | undefined)[]; readonly displayLevels?: readonly (string | null | undefined)[]; readonly inSecretLocations?: boolean; readonly writeIntentKind?: string | null; readonly signalUnreadable?: boolean; readonly matchesForceLowestOwnerRule?: boolean; readonly bodyText: string; readonly chunks: readonly V1ChunkCoverageInput[]; }
export interface V1ResolvedLevel { readonly tier: Level; readonly tierSource: TierSource; readonly minExpectedLevel: Level; readonly secretTombstone: boolean; readonly rejudgePending: boolean; }

const mk = (tier: Level, tierSource: TierSource, minExpectedLevel: Level, secretTombstone = false, rejudgePending = false): V1ResolvedLevel =>
  ({ tier, tierSource, minExpectedLevel, secretTombstone, rejudgePending });

/** Sole derivation point for a v1 item's 2.0 privacy level across every v1 vocabulary. */
export function resolveV1ItemLevel(signals: V1LevelSignals): V1ResolvedLevel {
  const entries: EvalSig[] = [];
  for (const d of signals.activeTrustDomains ?? []) entries.push(evalVocab(V1_TRUST_DOMAIN_MAP, d));
  for (const t of signals.trustTiers ?? []) entries.push(evalVocab(V1_TRUST_TIER_MAP, t, true));
  if (signals.ledger === null) entries.push({ level: LEVEL_SECURE, pending: true });
  else if (signals.ledger) {
    const l = signals.ledger;
    entries.push(evalVocab(V1_LEDGER_TIER_MAP, l.metadataTier), evalVocab(V1_LEDGER_TIER_MAP, l.contentTier));
    for (const opt of [l.targetMetadataTier, l.targetContentTier]) if (opt != null) entries.push(evalVocab(V1_LEDGER_TIER_MAP, opt));
    if (l.storedTrustDomain != null) entries.push(evalVocab(V1_TRUST_DOMAIN_MAP, l.storedTrustDomain));
    if (l.storedTrustTier != null) entries.push(evalVocab(V1_TRUST_TIER_MAP, l.storedTrustTier, true));
    if (l.metadataPending || l.contentPending || l.reasons.includes('content:owner_override_secret_review')) entries.push({ level: LEVEL_SECURE, pending: true });
  }
  if (signals.overrideTier != null) entries.push(evalVocab(V1_LEDGER_TIER_MAP, signals.overrideTier));
  for (const v of signals.snifferVerdicts ?? []) entries.push(evalVocab(V1_SNIFFER_VERDICT_MAP, v));
  for (const m of signals.mediaVerdicts ?? []) entries.push(evalVocab(V1_MEDIA_JUDGMENT_MAP, m, false, PENDING_MEDIA));
  for (const d of signals.displayLevels ?? []) entries.push(evalVocab(V1_DISPLAY_LEVEL_MAP, d));
  for (const ch of signals.chunks) for (const list of ch.windowVerdicts.values()) for (const wt of list) entries.push(evalVocab(V1_WINDOW_VERDICT_MAP, wt));
  if (signals.inSecretLocations === true || signals.writeIntentKind === 'secret') entries.push({ level: LEVEL_SECRET, pending: false });
  if (signals.signalUnreadable === true) entries.push({ level: LEVEL_SECURE, pending: true });
  if (entries.length === 0) return mk(LEVEL_SECURE, 'pending', LEVEL_SECURE, false, true);

  let hi: Level = LEVEL_PRIVATE, anyPending = false;
  for (const e of entries) { if (e.level > hi) hi = e.level; if (e.pending) anyPending = true; }
  if (hi === LEVEL_SECRET) return mk(LEVEL_SECRET, 'secret_screen', LEVEL_SECRET, true);
  if (anyPending) return mk(maxLevel(hi, LEVEL_SECURE), 'pending', maxLevel(hi, LEVEL_SECURE), false, true);
  const ldg = signals.ledger ?? null; const reasons = ldg?.reasons ?? [];
  const isManual = Boolean(signals.overrideTier) || ldg?.decidedBy === 'override';
  const isRule = ldg?.decidedBy === 'owner_rule' || reasons.some((r) => r.startsWith('metadata:owner_rule:')) || signals.matchesForceLowestOwnerRule === true;
  if (hi >= LEVEL_SECURE) return mk(hi, isManual ? 'manual' : isRule ? 'owner_rule' : 'judge', hi);

  // Every signal agrees on v1's lowest level (0); apply R24(a) raw length before any whitespace change.
  if (isManual) return mk(LEVEL_PRIVATE, 'manual', LEVEL_PRIVATE);
  if (isRule) return mk(LEVEL_PRIVATE, 'owner_rule', LEVEL_PRIVATE);
  if (signals.bodyText.length <= V1_EXCERPT_MAX_CHARS) return mk(LEVEL_PRIVATE, 'judge', LEVEL_PRIVATE);
  let allCovered = signals.chunks.length > 0, coveredChars = 0, totalWindows = 0;
  for (const ch of signals.chunks) {
    coveredChars += ch.text.length; const n = countV1ExcerptWindows(ch.text); totalWindows += n;
    for (let w = 0; w < n; w += 1) {
      const list = ch.windowVerdicts.get(w);
      if (!list || list.length === 0 || list.some((wt) => { const ev = evalVocab(V1_WINDOW_VERDICT_MAP, wt); return ev.level !== LEVEL_PRIVATE || ev.pending; })) { allCovered = false; break; }
    }
    if (!allCovered) break;
  }
  return allCovered && totalWindows > 0 && coveredChars >= signals.bodyText.length ? mk(LEVEL_PRIVATE, 'judge', LEVEL_PRIVATE) : mk(LEVEL_SECURE, 'pending', LEVEL_PRIVATE, false, true);
}
