// Wall 1 record collector: turns every v1 row, sidecar entry, and matching rule for an item
// into flat V1LevelRecord entries with zero filtering on level, copy state, or rule direction.

import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import {
  LEVEL_SECRET,
  LEVEL_SECURE,
  type ConversationKind,
  type IdentityKind,
  type Level,
  type NormalizedSenderFact,
} from '@olympus/memory-core';
import {
  V1_EXCERPT_MAX_CHARS,
  V1_LEVEL_PLACE_BY_ID,
  type V1LevelPlaceId,
  type V1LevelRecord,
  type V1RecordAbout,
} from './v1-levels.ts';
import type { MigratedOwnerRule } from './v1-settings.ts';
import type { V1TrustDomainName } from './v1-sources.ts';

export interface Keyed {
  provider: string;
  account_scope: string;
  conversation_key?: string;
  conv?: string;
  provider_item_id: string;
}
export interface RawRow extends Keyed {
  item_pk: number;
  family: string | null;
  conv: string;
  title: string | null;
  locator_uri: string | null;
  mime_type: string | null;
  authored_at: string | null;
  fetched_at: string | null;
  indexed_at: string | null;
  content_hash: string | null;
  trust_tier: string | null;
  tombstoned: number;
  sync_run_id: string | null;
  sender_id: string | null;
  sender_label: string | null;
  sender_is_owner: number | null;
  folder_keys_json: string | null;
  labels_json: string | null;
  bytes_available: number | null;
  size_bytes: number | null;
  source_version: string | null;
  parent_local_item_id: string | null;
  deferred_locator: string | null;
}
export interface RawChunk {
  chunk_index: number;
  bounded_text: string;
  content_hash: string;
  media_path: string | null;
  media_sha256: string | null;
  media_verdicts: readonly string[];
  embedding: Uint8Array | null;
  embedding_model: string | null;
  embedding_provider: string | null;
  embedding_backend: string | null;
  embedding_dim: number | null;
  embedding_epoch: string | null;
  embedding_current: boolean;
  embedding_stored_numbers: number;
}
export interface LedgerFact {
  readonly autoMetaClaim: Level | null;
  readonly autoMetaOkClaim: Level | null;
  readonly autoContClaim: Level | null;
  readonly autoContOkClaim: Level | null;
  readonly ovMetaClaim: Level | null;
  readonly ovMetaOkClaim: Level | null;
  readonly ovContClaim: Level | null;
  readonly ovContOkClaim: Level | null;
  readonly ruleMetaClaim: Level | null;
  readonly ruleMetaOkClaim: Level | null;
  readonly ruleContClaim: Level | null;
  readonly ruleContOkClaim: Level | null;
  readonly targetMetaClaim: Level | null;
  readonly targetContClaim: Level | null;
  readonly storedDomainClaim: Level | null;
  readonly storedTrustClaim: Level | null;
  readonly anyPending: boolean;
  readonly anyRouted: boolean;
  readonly anyUnread: boolean;
  readonly convKeys: readonly string[];
}
export interface TierCopyFact {
  readonly curBodyClaim: Level | null;
  readonly oldBodyClaim: Level | null;
  readonly curMetaClaim: Level | null;
  readonly oldMetaClaim: Level | null;
  readonly convKeys: readonly string[];
}
export interface OverrideFact {
  readonly maxClaim: Level | null;
  readonly maxKnownClaim: Level | null;
  readonly hasUnreadable: boolean;
}
export type IntentFact = { readonly hasSecret: boolean; readonly hasDeletion: boolean };
export type SnifferFact = { readonly curMax: Level | null; readonly oldMax: Level | null };
export type WindowFact = SnifferFact & { readonly curKnown: boolean };
export interface SecretLocRow extends Keyed {
  locator: string | null;
  detected_at: string;
}
export interface StoreCopy {
  readonly domain: V1TrustDomainName;
  readonly row: RawRow;
  readonly maxTrustClaim: Level;
  readonly anyTombstoned: boolean;
  readonly chunks: readonly RawChunk[];
  readonly connectorId: string | null;
  readonly active: boolean;
}

export const v1SubjectKey = (p: string, a: string, c: string, id: string): string =>
  createHash('sha256')
    .update(JSON.stringify([p, a, c, id]))
    .digest('hex');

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
  readonly embedding_provider: string | null;
  readonly embedding_backend: string | null;
  readonly embedding_dim: number | null;
  readonly embedding_epoch: string | null;
  readonly embedding_current: boolean;
  readonly embedding_stored_numbers: number;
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
export const buildSecretItem = (p: {
  externalId: string;
  part: string;
  authoredAt: number | null;
  savedAt: number;
}): MigratedSecretItem => ({
  external_id: p.externalId,
  part: p.part,
  authored_at: p.authoredAt,
  saved_at: p.savedAt,
});

export function buildSenderFact(
  senderId: string | null,
  senderLabel: string | null,
  isOwner: number | null,
): NormalizedSenderFact | null {
  if (!senderId && !senderLabel && isOwner === null) return null;
  const raw = senderId?.trim() || senderLabel?.trim() || '';
  if (!raw) return { identities: [], is_from_me: isOwner === 1 };
  let [kind, value]: [IdentityKind, string] = ['provider_id', raw];
  if (raw.endsWith('@lid')) kind = 'whatsapp_lid';
  else if (raw.endsWith('@s.whatsapp.net'))
    [kind, value] = ['phone', `+${raw.slice(0, -'@s.whatsapp.net'.length)}`];
  else if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) [kind, value] = ['email', raw.toLowerCase()];
  else if (raw.startsWith('@')) [kind, value] = ['handle', raw.slice(1).toLowerCase()];
  return {
    identities: [
      {
        kind,
        value_norm: value,
        display_name: senderLabel ?? null,
        name_source: senderLabel ? 'profile' : 'raw',
      },
    ],
    is_from_me: isOwner === 1,
  };
}

export function buildMigratedChunks(chunks: readonly RawChunk[]): MigratedChunk[] {
  let off = 0;
  return chunks.map((c) => {
    const start = off;
    off += c.bounded_text.length;
    const mediaPath = c.media_sha256
      ? `${c.media_sha256.toLowerCase()}.jpg`
      : c.media_path
        ? basename(c.media_path)
        : null;
    return {
      chunk_index: c.chunk_index,
      start_char: start,
      end_char: off,
      text: c.bounded_text,
      text_hash: c.content_hash,
      media_path: mediaPath,
      media_sha256: c.media_sha256,
      embedding: c.embedding,
      embedding_model: c.embedding_model,
      embedding_provider: c.embedding_provider,
      embedding_backend: c.embedding_backend,
      embedding_dim: c.embedding_dim,
      embedding_epoch: c.embedding_epoch,
      embedding_current: c.embedding_current,
      embedding_stored_numbers: c.embedding_stored_numbers,
    };
  });
}

export const inferConvKind = (id: string, fallback: ConversationKind): ConversationKind =>
  id.endsWith('@g.us') ? 'group' : id.includes('topic') ? 'topic' : fallback;

export function collectSubjectKeys(
  key: {
    readonly provider: string;
    readonly account_scope: string;
    readonly provider_item_id: string;
  },
  copies: readonly StoreCopy[],
  ledgerFacts: readonly LedgerFact[],
  tierCopyFacts: readonly TierCopyFact[],
  secRows: readonly SecretLocRow[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (p: string, a: string, c: string, id: string) => {
    const k = `${p}\0${a}\0${c}\0${id}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(v1SubjectKey(p, a, c, id));
  };
  for (const c of copies)
    add(c.row.provider, c.row.account_scope, c.row.conv, c.row.provider_item_id);
  for (const f of [...ledgerFacts, ...tierCopyFacts])
    for (const ck of f.convKeys) add(key.provider, key.account_scope, ck, key.provider_item_id);
  for (const r of secRows)
    add(r.provider, r.account_scope, r.conversation_key ?? '', r.provider_item_id);
  return out;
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

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff; // number-ok: UTF-16
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff; // number-ok: UTF-16

/** Surrogate-safe 1,200-char raw window count matching v1 chunk-release.ts:158-165. */
export function countV1ExcerptWindows(text: string): number {
  let count = 0;
  for (let off = 0; off < text.length; count += 1) {
    let end = Math.min(text.length, off + V1_EXCERPT_MAX_CHARS);
    if (
      end < text.length &&
      isHighSurrogate(text.charCodeAt(end - 1)) &&
      isLowSurrogate(text.charCodeAt(end))
    )
      end = Math.max(off + 1, end - 1);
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
  hasWindowVerdict: (subj: string, contentHash: string, windowIndex: number) => boolean,
): boolean {
  if (!subj || !chunks.length) return false;
  let [covered, total] = [0, 0];
  for (const ch of chunks) {
    covered += ch.bounded_text.length;
    const n = countV1ExcerptWindows(ch.bounded_text);
    total += n;
    for (let w = 0; w < n; w += 1) if (!hasWindowVerdict(subj, ch.content_hash, w)) return false;
  }
  return total > 0 && covered >= rawBody.length;
}

export interface CollectLevelInput {
  readonly allCopies: readonly StoreCopy[];
  readonly tierCopyFacts: readonly TierCopyFact[];
  readonly ledgerFacts: readonly LedgerFact[];
  readonly overrideFacts: readonly OverrideFact[];
  readonly intentFact: IntentFact;
  readonly secRows: readonly SecretLocRow[];
  readonly snifferFacts: readonly SnifferFact[];
  readonly windowFacts: readonly WindowFact[];
  readonly chosenChunks: readonly RawChunk[];
  readonly primarySubj: string | null;
  readonly rawBody: string;
  readonly hasWindowVerdict: (subj: string, contentHash: string, windowIndex: number) => boolean;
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
    add('store_trust_tier', c.maxTrustClaim, about, false);
  }
  for (const tc of p.tierCopyFacts) {
    if (tc.curBodyClaim !== null) add('tier_copy_domain', tc.curBodyClaim, 'current_body', false);
    if (tc.oldBodyClaim !== null) add('tier_copy_domain', tc.oldBodyClaim, 'older_copy', false);
    if (tc.curMetaClaim !== null) add('tier_copy_domain', tc.curMetaClaim, 'current_body', false);
    if (tc.oldMetaClaim !== null) add('tier_copy_domain', tc.oldMetaClaim, 'older_copy', false);
  }
  const shortBody = p.rawBody.length <= V1_EXCERPT_MAX_CHARS;
  const addLdg = (
    place: V1LevelPlaceId,
    claim: Level | null,
    okClaim: Level | null,
    about: V1RecordAbout,
    alwaysCovers: boolean,
  ) => {
    if (claim === null) return;
    const covers = alwaysCovers || claim >= LEVEL_SECURE || shortBody;
    add(place, claim, about, okClaim === claim && covers);
  };
  for (const l of p.ledgerFacts) {
    addLdg('ledger_metadata_tier', l.autoMetaClaim, l.autoMetaOkClaim, 'current_body', false);
    addLdg('ledger_content_tier', l.autoContClaim, l.autoContOkClaim, 'current_body', false);
    addLdg('ledger_override', l.ovMetaClaim, l.ovMetaOkClaim, 'item', true);
    addLdg('ledger_override', l.ovContClaim, l.ovContOkClaim, 'item', true);
    addLdg('ledger_owner_rule', l.ruleMetaClaim, l.ruleMetaOkClaim, 'item', true);
    addLdg('ledger_owner_rule', l.ruleContClaim, l.ruleContOkClaim, 'item', true);
    if (l.targetMetaClaim !== null)
      add('ledger_target_metadata_tier', l.targetMetaClaim, 'current_body', false);
    if (l.targetContClaim !== null)
      add('ledger_target_content_tier', l.targetContClaim, 'current_body', false);
    if (l.storedDomainClaim !== null)
      add('ledger_stored_domain', l.storedDomainClaim, 'current_body', false);
    if (l.storedTrustClaim !== null)
      add('ledger_stored_trust_tier', l.storedTrustClaim, 'current_body', false);
    if (l.anyPending) add('ledger_pending', LEVEL_SECURE, 'current_body', false);
  }
  for (const ov of p.overrideFacts) {
    if (ov.maxClaim !== null)
      add('tier_override', ov.maxClaim, 'item', ov.maxKnownClaim === ov.maxClaim);
    if (ov.hasUnreadable) add('unreadable_record', LEVEL_SECURE, 'item', false);
  }
  if (p.intentFact.hasSecret) add('tier_write_intent', LEVEL_SECRET, 'item', true);
  for (let i = 0; i < p.secRows.length; i += 1) add('secret_location', LEVEL_SECRET, 'item', true);
  for (const f of p.snifferFacts) {
    if (f.curMax !== null) add('sniffer_verdict', f.curMax, 'current_body', false);
    if (f.oldMax !== null) add('sniffer_verdict', f.oldMax, 'older_copy', false);
  }
  const hasCurWin = p.windowFacts.some((f) => f.curMax !== null);
  const winOk =
    hasCurWin &&
    areCurrentWindowsComplete(p.rawBody, p.chosenChunks, p.primarySubj, p.hasWindowVerdict);
  for (const f of p.windowFacts) {
    if (f.curMax !== null)
      add('chunk_window_verdict', f.curMax, 'current_body', winOk && f.curKnown);
    if (f.oldMax !== null) add('chunk_window_verdict', f.oldMax, 'older_copy', false);
  }
  for (const c of p.allCopies) {
    const about: V1RecordAbout = c.active ? 'current_body' : 'older_copy';
    for (const ch of c.chunks) {
      if (!ch.media_sha256) continue;
      if (!ch.media_verdicts.length) {
        add('media_judgment', LEVEL_SECURE, about, false);
        continue;
      }
      for (const verdict of ch.media_verdicts) {
        const m = V1_LEVEL_PLACE_BY_ID.media_judgment.mapRaw(verdict);
        add('media_judgment', m.claim, about, c.active && m.known && m.claim >= LEVEL_SECURE);
      }
    }
  }
  for (const rule of p.matchedRules)
    add(rule.place, rule.ruleInput.tier ?? LEVEL_SECURE, 'item', true);
  return recs;
}
