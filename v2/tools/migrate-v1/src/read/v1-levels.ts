// v1 -> v2 numeric privacy level mapping and places table (Plan 12 steps 2-3, R24a/b/e, R45).
// ONLY file under v2/tools/migrate-v1/ where legacy v1 level names and S-codes appear.
// Exports one level-derivation function: `resolveV1ItemLevel(records: readonly V1LevelRecord[])`.

import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type Level,
  type TierSource,
} from '@olympus/memory-core';

export const V1_EXCERPT_MAX_CHARS = 1_200; // number-ok: v1 SNIFFER_EXCERPT_MAX_CHARS
export const V1_LEGACY_WHATSAPP_SOURCE_ID = 'whatsapp.personal.messages';
export const V1_GMAIL_CATEGORY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  primary: 'CATEGORY_PERSONAL',
  social: 'CATEGORY_SOCIAL',
  promotions: 'CATEGORY_PROMOTIONS',
  updates: 'CATEGORY_UPDATES',
  forums: 'CATEGORY_FORUMS',
});

/** Builds SQLite CASE expressions matching vocabMapper semantics for single-row SQL verdict queries. */
export function sqlLevelCaseExpr(
  table: Readonly<Record<string, Level>>,
  col: string,
): { readonly claimSql: string; readonly knownSql: string } {
  const norm = `LOWER(TRIM(COALESCE(${col}, '')))`;
  const entries = Object.entries(table);
  const claimWhen = entries.map(([k, lvl]) => `WHEN '${k.toLowerCase()}' THEN ${lvl}`).join(' ');
  const knownWhen = entries.map(([k]) => `WHEN '${k.toLowerCase()}' THEN 1`).join(' ');
  return {
    claimSql: `CASE ${norm} ${claimWhen} ELSE CASE WHEN INSTR(${norm}, 'secret') > 0 THEN ${LEVEL_SECRET} ELSE ${LEVEL_SECURE} END END`,
    knownSql: `CASE ${norm} ${knownWhen} ELSE CASE WHEN INSTR(${norm}, 'secret') > 0 THEN 1 ELSE 0 END END`,
  };
}

const tbl = (e: Record<string, Level>): Readonly<Record<string, Level>> =>
  Object.freeze(Object.assign(Object.create(null) as Record<string, Level>, e));

// 1. Display / Plan 12 step 2 (tier-rules.ts:295-311; contracts.ts:161-163).
export const V1_DISPLAY_LEVEL_MAP = tbl({
  public: LEVEL_PRIVATE,
  personal: LEVEL_PRIVATE,
  private: LEVEL_SECURE,
  secret: LEVEL_SECRET,
  secrets: LEVEL_SECRET,
});
export const V1_LEDGER_TIER_MAP = tbl({
  public: LEVEL_PRIVATE,
  private: LEVEL_PRIVATE,
  secure: LEVEL_SECURE,
  secrets: LEVEL_SECRET,
});
export const V1_TRUST_DOMAIN_MAP = tbl({
  public_safe: LEVEL_PRIVATE,
  internal: LEVEL_PRIVATE,
  secure_local: LEVEL_SECURE,
});
export const V1_TRUST_TIER_MAP = tbl({
  S0: LEVEL_PRIVATE,
  S1: LEVEL_PRIVATE,
  S2: LEVEL_PRIVATE,
  S3: LEVEL_PRIVATE,
  S4: LEVEL_SECURE,
  'S4+': LEVEL_SECURE,
  S5: LEVEL_SECRET,
});
export const V1_SNIFFER_VERDICT_MAP = tbl({ personal: LEVEL_PRIVATE, private: LEVEL_SECURE });
export const V1_WINDOW_VERDICT_MAP = tbl({
  private: LEVEL_PRIVATE,
  secure: LEVEL_SECURE,
  secrets: LEVEL_SECRET,
});
export const V1_MEDIA_JUDGMENT_MAP = tbl({
  ordinary: LEVEL_PRIVATE,
  sensitive: LEVEL_SECURE,
  unjudged: LEVEL_SECURE,
});

export type V1RecordAbout = 'current_body' | 'older_copy' | 'item';
export type V1PlaceDecisionKind = 'manual' | 'owner_rule' | 'secret' | 'automatic';
export type V1PlaceContainer =
  | 'store'
  | 'tier-ledger'
  | 'tier-sniffer'
  | 'secret-locations'
  | 'owner-config'
  | 'source-settings';

export interface V1MappedClaim {
  readonly claim: Level;
  readonly known: boolean;
}
export interface V1ResolvedLevel {
  readonly tier: Level;
  readonly tierSource: TierSource;
  readonly minExpectedLevel: Level;
  readonly secretTombstone: boolean;
  readonly rejudgePending: boolean;
  readonly secretFromOlderCopyOnly: boolean;
  readonly floorAboveOwnerChoice: boolean;
}

const PENDING_MEDIA = new Set(['unjudged']);
const vocabMapper =
  (table: Readonly<Record<string, Level>>, upper = false, pending?: ReadonlySet<string>) =>
  (raw: string | null | undefined): V1MappedClaim => {
    if (typeof raw !== 'string') return { claim: LEVEL_SECURE, known: false };
    const trimmed = raw.trim();
    if (!trimmed) return { claim: LEVEL_SECURE, known: false };
    const key = upper ? trimmed.toUpperCase() : trimmed.toLowerCase();
    if (Object.hasOwn(table, key)) return { claim: table[key]!, known: pending?.has(key) !== true };
    if (key.toLowerCase().includes('secret')) return { claim: LEVEL_SECRET, known: true };
    return { claim: LEVEL_SECURE, known: false };
  };

const mLedger = vocabMapper(V1_LEDGER_TIER_MAP);
const mDomain = vocabMapper(V1_TRUST_DOMAIN_MAP);
const mTrust = vocabMapper(V1_TRUST_TIER_MAP, true);
const mSniff = vocabMapper(V1_SNIFFER_VERDICT_MAP);
const mWin = vocabMapper(V1_WINDOW_VERDICT_MAP);
const mMedia = vocabMapper(V1_MEDIA_JUDGMENT_MAP, false, PENDING_MEDIA);
const mDisp = vocabMapper(V1_DISPLAY_LEVEL_MAP);
const mSecHold = (): V1MappedClaim => ({ claim: LEVEL_SECURE, known: false });
const mSecret = (): V1MappedClaim => ({ claim: LEVEL_SECRET, known: true });

const TL = 'tier-ledger';
// Declarative list of every v1 place that can carry a level or a Secret mark.
const PLACE_ROWS = [
  ['store_domain', 'store', '<store>.sqlite', 'automatic', mDomain],
  ['store_trust_tier', 'store', 'items.trust_tier', 'automatic', mTrust],
  ['tier_copy_domain', TL, 'tier_copies.trust_domain', 'automatic', mDomain],
  ['ledger_metadata_tier', TL, 'tier_items.metadata_tier', 'automatic', mLedger],
  ['ledger_content_tier', TL, 'tier_items.content_tier', 'automatic', mLedger],
  ['ledger_target_metadata_tier', TL, 'tier_items.target_metadata_tier', 'automatic', mLedger],
  ['ledger_target_content_tier', TL, 'tier_items.target_content_tier', 'automatic', mLedger],
  ['ledger_stored_domain', TL, 'tier_items.stored_trust_domain', 'automatic', mDomain],
  ['ledger_stored_trust_tier', TL, 'tier_items.stored_trust_tier', 'automatic', mTrust],
  ['ledger_pending', TL, 'tier_items.{metadata,content}_pending', 'automatic', mSecHold],
  ['ledger_override', TL, 'tier_items[decided_by=override]', 'manual', mLedger],
  ['ledger_owner_rule', TL, 'tier_items[decided_by=owner_rule]', 'owner_rule', mLedger],
  ['tier_override', TL, 'tier_overrides.override_json', 'manual', mLedger],
  ['tier_write_intent', TL, 'tier_write_intents.kind', 'secret', mSecret],
  ['sniffer_verdict', 'tier-sniffer', 'sniffer_verdicts.tier', 'automatic', mSniff],
  ['chunk_window_verdict', 'tier-sniffer', 'chunk_window_verdicts.tier', 'automatic', mWin],
  ['secret_location', 'secret-locations', 'secret_locations', 'secret', mSecret],
  ['media_judgment', 'store', 'media_judgments.verdict', 'automatic', mMedia],
  ['owner_tier_rule', 'owner-config', 'tier-rules.json', 'owner_rule', mLedger],
  ['privacy_profile_rule', 'owner-config', 'privacy.json', 'owner_rule', mSecHold],
  [
    'source_scope_rule',
    'source-settings',
    'source settings / per-chat floors',
    'owner_rule',
    mLedger,
  ],
  ['display_level', 'owner-config', 'display level vocabulary', 'automatic', mDisp],
  ['unreadable_record', TL, 'malformed JSON or missing signal', 'automatic', mSecHold],
] as const;

export type V1LevelPlaceId = (typeof PLACE_ROWS)[number][0];

export interface V1LevelPlaceSpec {
  readonly id: V1LevelPlaceId;
  readonly container: V1PlaceContainer;
  readonly location: string;
  readonly decisionKind: V1PlaceDecisionKind;
  readonly mapRaw: (raw: string | null | undefined) => V1MappedClaim;
}
export interface V1LevelRecord {
  readonly place: V1LevelPlaceId;
  readonly claim: Level;
  readonly about: V1RecordAbout;
  readonly complete: boolean;
}

export const V1_LEVEL_PLACES: readonly V1LevelPlaceSpec[] = Object.freeze(
  PLACE_ROWS.map(([id, container, location, decisionKind, mapRaw]) =>
    Object.freeze({ id, container, location, decisionKind, mapRaw }),
  ),
);
export const V1_LEVEL_PLACE_BY_ID: Readonly<Record<V1LevelPlaceId, V1LevelPlaceSpec>> =
  Object.freeze(
    Object.assign(
      Object.create(null) as Record<V1LevelPlaceId, V1LevelPlaceSpec>,
      Object.fromEntries(V1_LEVEL_PLACES.map((s) => [s.id, s])),
    ),
  );

/** Sole derivation point for a v1 item's 2.0 privacy level (Wall 1 guarantees 1-5). */
export function resolveV1ItemLevel(records: readonly V1LevelRecord[]): V1ResolvedLevel {
  let floor: Level = LEVEL_PRIVATE;
  let anyCurrentOrItemSecret = false;
  let hasOwnerDecision = false;
  let maxOwnerDecision: Level = LEVEL_PRIVATE;

  for (const rec of records) {
    if (rec.claim > floor) floor = rec.claim;
    if (rec.claim === LEVEL_SECRET && rec.about !== 'older_copy') anyCurrentOrItemSecret = true;
    const kind = V1_LEVEL_PLACE_BY_ID[rec.place]?.decisionKind ?? 'automatic';
    if (kind === 'manual' || kind === 'owner_rule') {
      if (!hasOwnerDecision || rec.claim > maxOwnerDecision) maxOwnerDecision = rec.claim;
      hasOwnerDecision = true;
    }
  }

  const mk = (
    tier: Level,
    tierSource: TierSource,
    minExpectedLevel: Level,
    rejudgePending: boolean,
    secretTombstone = false,
    secretFromOlderCopyOnly = false,
  ): V1ResolvedLevel => ({
    tier,
    tierSource,
    minExpectedLevel,
    secretTombstone,
    rejudgePending,
    secretFromOlderCopyOnly,
    floorAboveOwnerChoice: hasOwnerDecision && tier > maxOwnerDecision,
  });

  if (floor === LEVEL_SECRET)
    return mk(LEVEL_SECRET, 'secret_screen', LEVEL_SECRET, false, true, !anyCurrentOrItemSecret);

  let [hasAnyComplete, settledAtFloor, settledManual, settledOwnerRule] = [
    false,
    false,
    false,
    false,
  ];
  for (const rec of records) {
    if (!rec.complete || rec.about === 'older_copy') continue;
    hasAnyComplete = true;
    if (rec.claim === floor) {
      settledAtFloor = true;
      const kind = V1_LEVEL_PLACE_BY_ID[rec.place]?.decisionKind ?? 'automatic';
      if (kind === 'manual') settledManual = true;
      else if (kind === 'owner_rule') settledOwnerRule = true;
    }
  }

  if (!hasAnyComplete) {
    const held: Level = floor > LEVEL_SECURE ? floor : LEVEL_SECURE;
    return mk(held, 'pending', records.length === 0 ? LEVEL_SECURE : floor, true);
  }
  if (!settledAtFloor) return mk(floor, 'pending', floor, true);
  const src: TierSource = settledManual ? 'manual' : settledOwnerRule ? 'owner_rule' : 'judge';
  return mk(floor, src, floor, false);
}
