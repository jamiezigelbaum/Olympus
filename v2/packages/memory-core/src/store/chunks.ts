// Wall 1 single home for derived chunk writes, explicit member validation, and purges
// (Plan 3.2, P10, R8, Amendment 9). No other module inserts into `chunks` or `chunk_members`.

import { randomUUID } from 'node:crypto';
import type { ChunkMemberInput, ChunkWriteRefusal, UpsertChunkInput } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import { LEVEL_SECRET, type ItemStatus, type Level } from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import { assertWithinLimit, validateChunkOffsets } from './helpers.ts';
import { hasTable } from './migrate.ts';

export interface ChunkAnchor {
  readonly id: string;
  readonly account_id: string;
  readonly conversation_id: string | null;
  readonly status: ItemStatus;
  readonly tier: Level;
  readonly body_hash: string | null;
  readonly body_text: string | null;
}

export interface ChunkWriteOutcome {
  readonly applied: boolean;
  readonly reason?: ChunkWriteRefusal;
  readonly hadChunks: boolean;
  readonly released: string[];
}

export interface PurgeResult {
  readonly hadChunks: boolean;
  readonly released: string[];
}

interface MemberRow {
  readonly id: string;
  readonly account_id: string;
  readonly conversation_id: string | null;
  readonly status: ItemStatus;
  readonly tier: Level;
  readonly body_hash: string | null;
}

function releaseUnreferencedMedia(db: SqliteDatabase, shas: ReadonlySet<string>): string[] {
  if (shas.size === 0) return [];
  const ref = db.prepare('SELECT 1 FROM chunks WHERE media_sha256 = ? LIMIT 1', 'ch_media_ref');
  return [...shas].filter((sha) => !ref.get(sha));
}

function normalizeMembers(
  anchor: ChunkAnchor,
  chunk: UpsertChunkInput,
): { readonly members: readonly ChunkMemberInput[]; readonly error?: ChunkWriteRefusal } {
  if (chunk.members === undefined) {
    if (anchor.body_hash === null) {
      return { members: [], error: 'stale_body' };
    }
    return { members: [{ item_id: anchor.id, body_hash: anchor.body_hash }] };
  }
  if (chunk.members.length === 0) {
    return { members: [], error: 'member_not_eligible' };
  }
  const byId = new Map<string, string>();
  for (const m of chunk.members) {
    const prev = byId.get(m.item_id);
    if (prev !== undefined && prev !== m.body_hash) {
      return { members: [], error: 'stale_member' };
    }
    byId.set(m.item_id, m.body_hash);
  }
  if (!byId.has(anchor.id)) {
    return { members: [], error: 'member_not_eligible' };
  }
  return {
    members: [...byId.entries()].map(([item_id, body_hash]) => ({ item_id, body_hash })),
  };
}

function validateAllChunkMembers(
  db: SqliteDatabase,
  anchor: ChunkAnchor,
  chunks: readonly UpsertChunkInput[],
):
  | { readonly ok: true; readonly memberLists: readonly (readonly string[])[] }
  | { readonly ok: false; readonly reason: ChunkWriteRefusal } {
  if (anchor.status !== 'live' || anchor.tier === LEVEL_SECRET) {
    return { ok: false, reason: 'member_not_eligible' };
  }
  const memberStmt = db.prepare(
    'SELECT id, account_id, conversation_id, status, tier, body_hash FROM items WHERE id = ?',
    'ch_check_member',
  );
  const memberCache = new Map<string, MemberRow | null>();
  const getMember = (id: string): MemberRow | null => {
    if (memberCache.has(id)) return memberCache.get(id)!;
    const row = memberStmt.get<MemberRow>(id) ?? null;
    memberCache.set(id, row);
    return row;
  };

  const memberLists: string[][] = [];
  for (const chunk of chunks) {
    const normalized = normalizeMembers(anchor, chunk);
    if (normalized.error) return { ok: false, reason: normalized.error };

    const ids: string[] = [];
    for (const member of normalized.members) {
      const row = getMember(member.item_id);
      if (!row || row.status !== 'live') {
        return { ok: false, reason: 'member_not_eligible' };
      }
      if (row.body_hash === null || row.body_hash !== member.body_hash) {
        return {
          ok: false,
          reason: member.item_id === anchor.id ? 'stale_body' : 'stale_member',
        };
      }
      if (Number(row.tier) === LEVEL_SECRET) {
        return { ok: false, reason: 'member_not_eligible' };
      }
      if (row.account_id !== anchor.account_id) {
        return { ok: false, reason: 'member_outside_conversation' };
      }
      if (
        row.id !== anchor.id &&
        (anchor.conversation_id === null || row.conversation_id !== anchor.conversation_id)
      ) {
        return { ok: false, reason: 'member_outside_conversation' };
      }
      ids.push(row.id);
    }
    memberLists.push(ids);
  }
  return { ok: true, memberLists };
}

/**
 * Sole chunk writer in the store (Wall 1, Amendment 9).
 * Validates offsets and every named member before modifying any chunk, FTS row, or vector.
 */
export function writeChunksForItem(
  db: SqliteDatabase,
  limits: Limits,
  anchor: ChunkAnchor,
  chunks: readonly UpsertChunkInput[],
  now: number,
): ChunkWriteOutcome {
  for (const chunk of chunks) {
    if (chunk.members !== undefined) {
      assertWithinLimit(chunk.members.length, 'CHAT_STRETCH_MAX_MESSAGES', limits);
    }
  }
  validateChunkOffsets(chunks, anchor.body_text);
  const validation = validateAllChunkMembers(db, anchor, chunks);
  if (!validation.ok) {
    return { applied: false, reason: validation.reason, hadChunks: false, released: [] };
  }

  const prevShas = db
    .prepare(
      'SELECT DISTINCT media_sha256 FROM chunks WHERE item_id = ? AND media_sha256 IS NOT NULL',
      'ch_prev_sha',
    )
    .all<{ media_sha256: string }>(limits.TOTAL_MATCHING_CAP, anchor.id);
  const shas = new Set(prevShas.map((r) => r.media_sha256));
  const del = db.prepare('DELETE FROM chunks WHERE item_id = ?', 'ch_del_anchor').run(anchor.id);

  if (chunks.length > 0) {
    const insChunk = db.prepare(
      `INSERT INTO chunks(
         id, item_id, last_item_id, chunk_index, start_char, end_char, heading, text, text_hash,
         media_path, media_sha256, embedding, embedding_model, embedding_dim, index_version,
         created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      'ch_insert',
    );
    const insMember = hasTable(db, 'chunk_members')
      ? db.prepare('INSERT INTO chunk_members(chunk_id, item_id) VALUES (?, ?)', 'ch_ins_member')
      : null;

    for (let idx = 0; idx < chunks.length; idx += 1) {
      const chunk = chunks[idx]!;
      const cid = chunk.id ?? randomUUID();
      insChunk.run(
        cid,
        anchor.id,
        chunk.last_item_id ?? null,
        chunk.chunk_index,
        chunk.start_char,
        chunk.end_char,
        chunk.heading ?? null,
        chunk.text,
        chunk.text_hash,
        chunk.media_path ?? null,
        chunk.media_sha256 ?? null,
        chunk.embedding ?? null,
        chunk.embedding_model ?? null,
        chunk.embedding_dim ?? null,
        chunk.index_version,
        now,
      );
      if (insMember) {
        for (const memberId of validation.memberLists[idx]!) {
          insMember.run(cid, memberId);
        }
      }
    }
  }

  if (hasTable(db, 'embed_rechunk_owed')) {
    db.prepare('DELETE FROM embed_rechunk_owed WHERE item_id = ?', 'ch_clr_rechunk').run(anchor.id);
  }

  return {
    applied: true,
    hadChunks: del.changes > 0,
    released: releaseUnreferencedMedia(db, shas),
  };
}

/** Deletes every chunk anchored at or naming `itemId` (via `chunk_members`) in one set statement. */
export function deleteChunksForItem(
  db: SqliteDatabase,
  limits: Limits,
  itemId: string,
  collectReleased = true,
): PurgeResult {
  const withMembers = hasTable(db, 'chunk_members');
  const where = withMembers
    ? 'item_id = ? OR id IN (SELECT chunk_id FROM chunk_members WHERE item_id = ?)'
    : 'item_id = ?';
  const params = withMembers ? [itemId, itemId] : [itemId];
  const shas = collectReleased
    ? new Set(
        db
          .prepare(
            `SELECT DISTINCT media_sha256 FROM chunks WHERE media_sha256 IS NOT NULL AND (${where})`,
            'ch_del_shas',
          )
          .all<{ media_sha256: string }>(limits.TOTAL_MATCHING_CAP, ...params)
          .map((r) => r.media_sha256),
      )
    : null;
  const del = db.prepare(`DELETE FROM chunks WHERE ${where}`, 'ch_del_for_item').run(...params);
  return {
    hadChunks: del.changes > 0,
    released: shas ? releaseUnreferencedMedia(db, shas) : [],
  };
}

/**
 * Purges every chunk (anchored or stretch member), work_failures, judge verdicts, and original
 * for a Secret or non-live item.
 */
export function purgeDerivedForItem(
  db: SqliteDatabase,
  limits: Limits,
  itemId: string,
  collectReleased = true,
): PurgeResult {
  const purged = deleteChunksForItem(db, limits, itemId, collectReleased);
  db.prepare('DELETE FROM work_failures WHERE item_id = ?', 'purge_del_wf').run(itemId);
  if (hasTable(db, 'item_judge_verdicts')) {
    db.prepare('DELETE FROM item_judge_verdicts WHERE item_id = ?', 'purge_del_jv').run(itemId);
  }
  if (hasTable(db, 'originals_owed')) {
    db.prepare(
      'UPDATE items SET original = NULL WHERE id = ? AND original IS NOT NULL',
      'purge_clr_orig',
    ).run(itemId);
  }
  return purged;
}
