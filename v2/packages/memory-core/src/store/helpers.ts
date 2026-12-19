// Deterministic hashing, cursor encoding, row projection helpers, sender resolution, and offset validation.

import { createHash } from 'node:crypto';
import type { ItemOriginal, ScopedItem, UpsertChunkInput } from '../contracts/store.ts';
import type { LimitName, Limits } from '../limits.ts';
import {
  IDENTITY_NAME_SOURCE_ORDER,
  LEVEL_PRIVATE,
  secureUnitKey,
  type Chunk,
  type Identity,
  type IdentityNameSource,
  type Level,
  type Person,
  type ReadScope,
  type ResolvedSender,
  type TotalMatching,
  type WorkFailure,
} from '../types.ts';

export const MS_PER_SECOND = 1_000;

/** Single SQL expression ranking `identities.name_source` from `IDENTITY_NAME_SOURCE_ORDER` (A39). */
export const IDENTITY_NAME_SOURCE_RANK_SQL = `CASE name_source ${IDENTITY_NAME_SOURCE_ORDER.map((s, i) => `WHEN '${s}' THEN ${i}`).join(' ')} ELSE -1 END`;

export function assertClosedCode(
  value: unknown,
  codes: Readonly<Record<string, string>>,
  label: string,
): void {
  if (typeof value !== 'string' || !Object.hasOwn(codes, value)) {
    throw new RangeError(`Invalid ${label}`);
  }
}

export function assertWithinLimit(
  value: number,
  limitName: LimitName,
  limits: Limits,
  capGlobal = false,
): void {
  const max = limits[limitName];
  if (value > max) throw new RangeError(`Requested ${value} exceeds ${limitName} (${max})`);
  if (capGlobal && value > limits.TOTAL_MATCHING_CAP) {
    throw new RangeError(
      `Requested ${value} exceeds TOTAL_MATCHING_CAP (${limits.TOTAL_MATCHING_CAP})`,
    );
  }
}

export const hashItemId = (accountId: string, externalId: string): string =>
  createHash('sha256').update(accountId).update('\0').update(externalId).digest('hex');

export const sha256Text = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

export function parseJsonObject(raw: string | undefined): Record<string, unknown> {
  if (!raw || raw === '{}') return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export const encodeCursor = (payload: Record<string, unknown>): string =>
  Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');

export function decodeCursor<T extends Record<string, unknown>>(cursor: string): T {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Cursor is not an object');
    }
    return parsed as T;
  } catch {
    throw new Error('Invalid pagination cursor');
  }
}

export const formatTotalMatching = (count: number, cap: number): TotalMatching =>
  count > cap ? (`${cap}+` as TotalMatching) : count;

export const toUint8Array = (v: unknown): Uint8Array | null => {
  if (v instanceof Uint8Array) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  return null;
};

export function validateChunkOffsets(
  chunks: readonly UpsertChunkInput[],
  bodyText: string | null,
): void {
  const maxLen = bodyText === null ? 0 : bodyText.length;
  for (const c of chunks) {
    if (
      !Number.isInteger(c.start_char) ||
      !Number.isInteger(c.end_char) ||
      c.start_char < 0 ||
      c.end_char < c.start_char
    ) {
      throw new RangeError(`Invalid chunk character range [${c.start_char}, ${c.end_char})`);
    }
    const isStretch = (c.members !== undefined && c.members.length > 1) || c.last_item_id != null;
    if (!isStretch && c.end_char > maxLen) {
      throw new RangeError(
        `Chunk end_char ${c.end_char} exceeds body_text UTF-16 length ${maxLen}`,
      );
    }
  }
}

function parseStringArrayJson(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.length === 0 || raw === '[]') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export function serializeItemOriginal(original: ItemOriginal): string {
  return JSON.stringify(original);
}

export function parseItemOriginal(raw: unknown): ItemOriginal | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (parsed.kind === 'local' && typeof parsed.mime_type === 'string') {
      return {
        kind: 'local',
        mime_type: parsed.mime_type,
        ...(typeof parsed.filename === 'string' ? { filename: parsed.filename } : {}),
        ...(typeof parsed.size_bytes === 'number' ? { size_bytes: parsed.size_bytes } : {}),
      };
    }
    if (
      parsed.kind === 'remote' &&
      typeof parsed.url === 'string' &&
      typeof parsed.mime_type === 'string'
    ) {
      return {
        kind: 'remote',
        url: parsed.url,
        mime_type: parsed.mime_type,
        ...(typeof parsed.filename === 'string' ? { filename: parsed.filename } : {}),
        ...(typeof parsed.size_bytes === 'number' ? { size_bytes: parsed.size_bytes } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function originalKindFromRaw(raw: unknown): 'local' | 'remote' | null {
  return parseItemOriginal(raw)?.kind ?? null;
}

export const mapPerson = (r: Record<string, unknown>): Person => ({
  ...(r as unknown as Person),
  is_owner: Number(r.is_owner) === 1,
  is_exchanged: Number(r.is_exchanged) === 1,
});

export const mapIdentity = (r: Record<string, unknown>): Identity => ({
  ...(r as unknown as Identity),
  is_shared: Number(r.is_shared) === 1,
});

export const mapChunk = (r: Record<string, unknown>): Chunk => ({
  ...(r as unknown as Chunk),
  embedding: toUint8Array(r.embedding),
});

export const mapWorkFailure = (r: Record<string, unknown>): WorkFailure => ({
  ...(r as unknown as WorkFailure),
  parked: Number(r.parked) === 1,
});

export function buildResolvedSender(r: Record<string, unknown>): ResolvedSender | null {
  const identityId = r.sender_identity_id == null ? null : String(r.sender_identity_id);
  const personId = r.sender_person_id == null ? null : String(r.sender_person_id);
  const forwarded = r.forwarded_from == null ? null : String(r.forwarded_from);
  const quoted = r.quoted_author == null ? null : String(r.quoted_author);
  if (Number(r.is_from_me) === 1) {
    return {
      person_id: personId,
      identity_id: identityId,
      is_from_me: true,
      display_name: 'You',
      name_source: 'owner',
      forwarded_from: forwarded,
      quoted_author: quoted,
    };
  }
  if (!identityId) return null;
  const idSrc = (r.sender_name_source as IdentityNameSource | null) ?? 'raw';
  const idName = r.sender_identity_name == null ? null : String(r.sender_identity_name);
  const perName = r.sender_person_name == null ? null : String(r.sender_person_name);
  const valNorm = r.sender_value_norm == null ? null : String(r.sender_value_norm);
  let displayName: string;
  let nameSource: ResolvedSender['name_source'];
  if (idSrc === 'contact' && idName) {
    displayName = idName;
    nameSource = 'contact';
  } else if (perName) {
    displayName = perName;
    nameSource = idSrc === 'contact' ? 'contact' : 'profile';
  } else if (idName) {
    displayName = idName;
    nameSource = idSrc;
  } else if (valNorm) {
    displayName = valNorm;
    nameSource = 'raw';
  } else {
    displayName = 'Unknown';
    nameSource = 'fallback';
  }
  return {
    person_id: personId,
    identity_id: identityId,
    is_from_me: false,
    display_name: displayName,
    name_source: nameSource,
    forwarded_from: forwarded,
    quoted_author: quoted,
  };
}

export interface ScopedUnitRow {
  readonly id: string;
  readonly conversation_id: string | null;
}

export interface VerifiedReadAccess {
  readonly maxLevel: Level;
  readonly metadataOnly?: boolean;
  readonly secureUnits?: ReadScope['secureUnits'];
}

/**
 * Single withholding predicate for every scoped read (L0 Amendment 24, part A; Job C).
 * A row or chunk above Private is returned with its content only if `scope.maxLevel >= tier`
 * and, when `scope.secureUnits` is present, every protected member passes
 * `scope.secureUnits.has(secureUnitKey(row))`.
 */
export function isContentWithheld(
  scope: VerifiedReadAccess,
  tier: Level,
  rows: ScopedUnitRow | readonly ScopedUnitRow[],
): boolean {
  if (scope.metadataOnly) return true;
  if (tier <= LEVEL_PRIVATE) return false;
  if (tier > scope.maxLevel) return true;
  if (scope.secureUnits === undefined) return false;
  const list = Array.isArray(rows) ? rows : [rows];
  if (list.length === 0) return true;
  for (const row of list) {
    if (!scope.secureUnits.has(secureUnitKey(row))) return true;
  }
  return false;
}

export function parseProtectedMembers(raw: unknown): readonly ScopedUnitRow[] {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: ScopedUnitRow[] = [];
    for (const entry of parsed) {
      if (
        entry &&
        typeof entry === 'object' &&
        typeof (entry as { id?: unknown }).id === 'string'
      ) {
        const rec = entry as { id: string; conversation_id?: unknown };
        out.push({
          id: rec.id,
          conversation_id: rec.conversation_id == null ? null : String(rec.conversation_id),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function sqlMaxLevelForScope(scope: VerifiedReadAccess): Level {
  return scope.secureUnits !== undefined && scope.secureUnits.size === 0
    ? LEVEL_PRIVATE
    : scope.maxLevel;
}

export function mapScopedItem(
  r: Record<string, unknown>,
  namesOnly: boolean,
  scope: VerifiedReadAccess,
): ScopedItem {
  const {
    sender_person_id: _1,
    sender_identity_name: _2,
    sender_name_source: _3,
    sender_value_norm: _4,
    sender_person_name: _5,
    _folder_names_json: rawFolders,
    ...base
  } = r;
  const tier = Number(r.tier) as Level;
  const conversationId = r.conversation_id == null ? null : String(r.conversation_id);
  const withheld = isContentWithheld(scope, tier, {
    id: String(r.id),
    conversation_id: conversationId,
  });
  return {
    ...(base as unknown as ScopedItem),
    body_text: withheld || r.body_text == null ? null : String(r.body_text),
    body_chars: Number(r.body_chars ?? 0),
    is_from_me: Number(r.is_from_me) === 1,
    saved_at_estimated: Number(r.saved_at_estimated) === 1,
    extract_partial: Number(r.extract_partial) === 1,
    content_withheld: withheld,
    resolved_sender: buildResolvedSender(r),
    conversation_title: r.conversation_title == null ? null : String(r.conversation_title),
    folder_names: parseStringArrayJson(rawFolders),
    names_only: namesOnly,
  };
}
