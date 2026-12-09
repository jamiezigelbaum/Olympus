// Wall 1 record collector: turns every v1 row, sidecar entry, and matching rule for an item
// into flat V1LevelRecord entries with zero filtering on level, copy state, or rule direction.

import { basename } from 'node:path';
import {
  LEVEL_SECRET,
  LEVEL_SECURE,
  type ConversationKind,
  type IdentityKind,
  type Level,
  type NormalizedSenderFact,
} from '@olympus/memory-core';
import type { MigratedOwnerRule } from './v1-settings.ts';
import {
  V1_EXCERPT_MAX_CHARS,
  V1_LEVEL_PLACE_BY_ID,
  type V1LevelPlaceId,
  type V1LevelRecord,
  type V1RecordAbout,
} from './v1-levels.ts';
import {
  buildV1JoinKey,
  v1SubjectKey,
  type LedgerRow,
  type OverrideEntry,
  type RawChunk,
  type SecretLocRow,
  type SnifferVerdictRow,
  type StoreCopy,
  type TierCopyRow,
  type WindowVerdictRow,
} from './v1-sidecars.ts';
import type { V1TrustDomainName } from './v1-sources.ts';

export interface MigratedChunk {
  readonly chunk_index: number;
  readonly start_char: number;
  readonly end_char: number;
  readonly text: string;
  readonly text_hash: string;
  readonly media_path: string | null;
  readonly media_sha256: string | null;
  readonly embedding: Uint8Array | null;
  readonly embedding_model: string | null;
  readonly embedding_dim: number | null;
}

export interface MigratedSecretItem {
  readonly external_id: string;
  readonly part: string;
  readonly authored_at: number | null;
  readonly saved_at: number;
}

const DOMAIN_RANK: Readonly<Record<V1TrustDomainName, number>> = {
  public_safe: 0,
  internal: 1,
  secure_local: 2,
};

export const parseMs = (iso: string | null): number | null => {
  if (!iso) return null;
  const n = Date.parse(iso);
  return Number.isFinite(n) ? n : null;
};

/** Sole constructor for a Secret item: names only the four fields allowed to cross (Wall 1). */
export function buildSecretItem(params: {
  readonly externalId: string;
  readonly part: string;
  readonly authoredAt: number | null;
  readonly savedAt: number;
}): MigratedSecretItem {
  return {
    external_id: params.externalId,
    part: params.part,
    authored_at: params.authoredAt,
    saved_at: params.savedAt,
  };
}

export function buildSenderFact(
  senderId: string | null,
  senderLabel: string | null,
  isOwner: number | null,
): NormalizedSenderFact | null {
  if (!senderId && !senderLabel && isOwner === null) return null;
  const raw = senderId?.trim() || senderLabel?.trim() || '';
  if (!raw) return { identities: [], is_from_me: isOwner === 1 };
  let kind: IdentityKind = 'provider_id';
  let value = raw;
  if (raw.endsWith('@lid')) kind = 'whatsapp_lid';
  else if (raw.endsWith('@s.whatsapp.net')) {
    kind = 'phone';
    value = `+${raw.slice(0, -'@s.whatsapp.net'.length)}`;
  } else if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
    kind = 'email';
    value = raw.toLowerCase();
  } else if (raw.startsWith('@')) {
    kind = 'handle';
    value = raw.slice(1).toLowerCase();
  }
  const identity = {
    kind,
    value_norm: value,
    display_name: senderLabel ?? null,
    name_source: senderLabel ? ('profile' as const) : ('raw' as const),
  };
  return { identities: [identity], is_from_me: isOwner === 1 };
}

export function buildMigratedChunks(chunks: readonly RawChunk[]): MigratedChunk[] {
  const out: MigratedChunk[] = [];
  let off = 0;
  for (const c of chunks) {
    const mediaPath = c.media_sha256
      ? `${c.media_sha256.toLowerCase()}.jpg`
      : c.media_path
        ? basename(c.media_path)
        : null;
    out.push({
      chunk_index: c.chunk_index,
      start_char: off,
      end_char: off + c.bounded_text.length,
      text: c.bounded_text,
      text_hash: c.content_hash,
      media_path: mediaPath,
      media_sha256: c.media_sha256,
      embedding: c.embedding,
      embedding_model: c.embedding_model,
      embedding_dim: c.embedding_dim,
    });
    off += c.bounded_text.length;
  }
  return out;
}

export const inferConvKind = (id: string, fallback: ConversationKind): ConversationKind =>
  id.endsWith('@g.us') ? 'group' : id.includes('topic') ? 'topic' : fallback;

export function collectSubjectKeys(
  copies: readonly StoreCopy[],
  ledgerRows: readonly LedgerRow[],
  tierCopyRows: readonly TierCopyRow[],
  secRows: readonly SecretLocRow[],
): string[] {
  const seen = new Set<string>();
  const add = (p: string, a: string, c: string, id: string) => seen.add(v1SubjectKey(p, a, c, id));
  for (const c of copies)
    add(c.row.provider, c.row.account_scope, c.row.conv, c.row.provider_item_id);
  for (const r of [...ledgerRows, ...tierCopyRows, ...secRows]) {
    add(r.provider, r.account_scope, r.conversation_key ?? '', r.provider_item_id);
  }
  return [...seen];
}

export function choosePrimaryCopy(copies: readonly StoreCopy[]): StoreCopy {
  let best = copies[0]!;
  for (let i = 1; i < copies.length; i += 1) {
    const cand = copies[i]!;
    const diff = DOMAIN_RANK[cand.domain] - DOMAIN_RANK[best.domain];
    if (diff > 0 || (diff === 0 && best.chunks.length === 0 && cand.chunks.length > 0)) best = cand;
  }
  return best;
}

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
  readonly snifferVerdicts: readonly SnifferVerdictRow[];
  readonly windowRows: readonly WindowVerdictRow[];
  readonly chosenChunks: readonly RawChunk[];
  readonly primarySubj: string | null;
  readonly primaryContentHash: string | null;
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

  const curHashes = new Set(p.chosenChunks.map((c) => c.content_hash));
  if (p.primaryContentHash) curHashes.add(p.primaryContentHash);
  for (const v of p.snifferVerdicts) {
    const isCur =
      p.primarySubj !== null &&
      v.model_subject === p.primarySubj &&
      (v.content_hash === null || curHashes.has(v.content_hash));
    mapAdd('sniffer_verdict', v.tier, isCur ? 'current_body' : 'older_copy', false);
  }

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
