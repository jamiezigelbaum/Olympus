// Wall 1 record collector: turns every v1 row, sidecar entry, and matching rule for an item
// into flat V1LevelRecord entries with zero filtering on level, copy state, or rule direction.

import { LEVEL_SECRET, LEVEL_SECURE, type Level } from '@olympus/memory-core';
import type { MigratedOwnerRule } from './v1-aux.ts';
import {
  V1_EXCERPT_MAX_CHARS,
  V1_LEVEL_PLACE_BY_ID,
  type V1LevelPlaceId,
  type V1LevelRecord,
  type V1RecordAbout,
} from './v1-levels.ts';
import {
  buildV1JoinKey,
  type LedgerRow,
  type OverrideEntry,
  type RawChunk,
  type SecretLocRow,
  type StoreCopy,
  type TierCopyRow,
  type WindowVerdictRow,
} from './v1-sidecars.ts';

const isHighSurrogate = (c: number): boolean => c >= 0xd800 && c <= 0xdbff; // number-ok: UTF-16
const isLowSurrogate = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff; // number-ok: UTF-16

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

export function parseJsonArr(raw: string | null): {
  readonly values: string[];
  readonly bad: boolean;
} {
  if (!raw) return { values: [], bad: false };
  try {
    const p = JSON.parse(raw);
    const list = Array.isArray(p)
      ? p
      : p && typeof p === 'object' && Array.isArray((p as { labels?: unknown }).labels)
        ? (p as { labels: unknown[] }).labels
        : null;
    return list
      ? { values: list.filter((x): x is string => typeof x === 'string'), bad: false }
      : { values: [], bad: true };
  } catch {
    return { values: [], bad: true };
  }
}

function areCurrentWindowsComplete(
  rawBody: string,
  chunks: readonly RawChunk[],
  subj: string | null,
  windowsByCopy: ReadonlyMap<string, Map<number, string[]>>,
): boolean {
  if (!subj || chunks.length === 0) return false;
  let covered = 0;
  let total = 0;
  for (const ch of chunks) {
    covered += ch.bounded_text.length;
    const n = countV1ExcerptWindows(ch.bounded_text);
    total += n;
    const key = buildV1JoinKey({
      account: '',
      source: 'window',
      providerItemId: subj,
      copy: ch.content_hash,
    });
    const byWin = windowsByCopy.get(key);
    if (!byWin) return false;
    for (let w = 0; w < n; w += 1) {
      if (!byWin.get(w)?.length) return false;
    }
  }
  return total > 0 && covered >= rawBody.length;
}

export interface CollectLevelInput {
  readonly allCopies: readonly StoreCopy[];
  readonly tierCopyRows: readonly TierCopyRow[];
  readonly ledgerRows: readonly LedgerRow[];
  readonly overrideEntries: readonly OverrideEntry[];
  readonly intentKinds: readonly string[];
  readonly secRows: readonly SecretLocRow[];
  readonly snifferVerdicts: readonly string[];
  readonly windowRows: readonly WindowVerdictRow[];
  readonly chosenChunks: readonly RawChunk[];
  readonly primarySubj: string | null;
  readonly rawBody: string;
  readonly windowsByCopy: ReadonlyMap<string, Map<number, string[]>>;
  readonly matchedRules: readonly MigratedOwnerRule[];
  readonly onRecordRead?: (place: V1LevelPlaceId) => void;
}

export function collectItemLevelRecords(p: CollectLevelInput): V1LevelRecord[] {
  const recs: V1LevelRecord[] = [];
  const add = (place: V1LevelPlaceId, claim: Level, about: V1RecordAbout, complete: boolean) => {
    p.onRecordRead?.(place);
    recs.push({ place, claim, about, complete });
  };
  const mapAdd = (
    place: V1LevelPlaceId,
    raw: string | null | undefined,
    about: V1RecordAbout,
    ok: boolean,
  ) => {
    const m = V1_LEVEL_PLACE_BY_ID[place].mapRaw(raw);
    add(place, m.claim, about, ok && m.known);
  };

  for (const c of p.allCopies) {
    const about: V1RecordAbout = c.active ? 'current_body' : 'older_copy';
    mapAdd('store_domain', c.domain, about, false);
    mapAdd('store_trust_tier', c.row.trust_tier, about, false);
  }
  for (const tc of p.tierCopyRows) {
    mapAdd(
      'tier_copy_domain',
      tc.trust_domain,
      tc.copy_state === 'current' ? 'current_body' : 'older_copy',
      false,
    );
  }
  for (const l of p.ledgerRows) {
    const reasons = parseJsonArr(l.reasons_json);
    const pending =
      l.metadata_pending === 1 ||
      l.content_pending === 1 ||
      reasons.bad ||
      reasons.values.includes('content:owner_override_secret_review');
    const isOv = l.decided_by === 'override';
    const isRule =
      l.decided_by === 'owner_rule' ||
      reasons.values.some((r) => r.startsWith('metadata:owner_rule:'));
    for (const [f, raw] of [
      ['ledger_metadata_tier', l.metadata_tier],
      ['ledger_content_tier', l.content_tier],
    ] as const) {
      const place: V1LevelPlaceId = isOv ? 'ledger_override' : isRule ? 'ledger_owner_rule' : f;
      const m = V1_LEVEL_PLACE_BY_ID[place].mapRaw(raw);
      const covers =
        isOv || isRule || m.claim >= LEVEL_SECURE || p.rawBody.length <= V1_EXCERPT_MAX_CHARS;
      add(place, m.claim, isOv || isRule ? 'item' : 'current_body', !pending && m.known && covers);
    }
    if (l.target_metadata_tier != null)
      mapAdd('ledger_target_metadata_tier', l.target_metadata_tier, 'current_body', false);
    if (l.target_content_tier != null)
      mapAdd('ledger_target_content_tier', l.target_content_tier, 'current_body', false);
    if (l.stored_trust_domain != null)
      mapAdd('ledger_stored_domain', l.stored_trust_domain, 'current_body', false);
    if (l.stored_trust_tier != null)
      mapAdd('ledger_stored_trust_tier', l.stored_trust_tier, 'current_body', false);
    if (pending) add('ledger_pending', LEVEL_SECURE, 'current_body', false);
  }
  for (const ov of p.overrideEntries) {
    if (ov.unreadable) add('unreadable_record', LEVEL_SECURE, 'item', false);
    else mapAdd('tier_override', ov.tierRaw, 'item', true);
  }
  for (const k of p.intentKinds)
    if (k === 'secret') add('tier_write_intent', LEVEL_SECRET, 'item', true);
  for (let i = 0; i < p.secRows.length; i += 1) add('secret_location', LEVEL_SECRET, 'item', true);
  for (const v of p.snifferVerdicts) mapAdd('sniffer_verdict', v, 'current_body', false);

  const curHashes = new Set(p.chosenChunks.map((c) => c.content_hash));
  const winOk = areCurrentWindowsComplete(
    p.rawBody,
    p.chosenChunks,
    p.primarySubj,
    p.windowsByCopy,
  );
  for (const w of p.windowRows) {
    const isCur =
      p.primarySubj !== null && w.subject_key === p.primarySubj && curHashes.has(w.content_hash);
    mapAdd('chunk_window_verdict', w.tier, isCur ? 'current_body' : 'older_copy', isCur && winOk);
  }
  for (const c of p.allCopies) {
    const about: V1RecordAbout = c.active ? 'current_body' : 'older_copy';
    for (const ch of c.chunks) {
      if (!ch.media_sha256) continue;
      if (ch.media_verdicts.length === 0) {
        add('media_judgment', LEVEL_SECURE, about, false);
        continue;
      }
      for (const verdict of ch.media_verdicts) {
        const m = V1_LEVEL_PLACE_BY_ID.media_judgment.mapRaw(verdict);
        add('media_judgment', m.claim, about, c.active && m.known && m.claim >= LEVEL_SECURE);
      }
    }
  }
  for (const rule of p.matchedRules) {
    add(rule.place, rule.ruleInput.tier ?? LEVEL_SECURE, 'item', true);
  }
  return recs;
}
