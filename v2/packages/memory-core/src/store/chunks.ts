// Wall 1 single home for derived chunk writes, explicit member validation, and purges
// (Plan 3.2, P10, R8, Amendment 9). No other module inserts into `chunks` or `chunk_members`.

import { randomUUID } from 'node:crypto';
import type { ChunkMemberInput, ChunkWriteRefusal, UpsertChunkInput } from '../contracts/store.ts';
import { LEVEL_SECRET, type ItemStatus, type Level } from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import { hasOriginalsTable, validateChunkOffsets } from './helpers.ts';
import type { VectorOps } from './vectors.ts';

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

function hasChunkMembersTable(db: SqliteDatabase): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'chunk_members'",
      'ch_has_members',
    )
    .get<{ ok: number }>();
  return row !== undefined;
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
  anchor: ChunkAnchor,
  chunks: readonly UpsertChunkInput[],
  now: number,
  vectorOps: VectorOps,
): ChunkWriteOutcome {
  validateChunkOffsets(chunks, anchor.body_text);
  const validation = validateAllChunkMembers(db, anchor, chunks);
  if (!validation.ok) {
    return { applied: false, reason: validation.reason, hadChunks: false, released: [] };
  }

  const prev = db
    .prepare('SELECT id, media_sha256 FROM chunks WHERE item_id = ?', 'ch_prev')
    .all<{ id: string; media_sha256: string | null }>(anchor.id);
  const shas = new Set<string>();
  for (const row of prev) {
    if (row.media_sha256) shas.add(row.media_sha256);
    vectorOps.deletedChunkIds.push(row.id);
  }
  const del = db.prepare('DELETE FROM chunks WHERE item_id = ?', 'ch_del_anchor').run(anchor.id);
  if (del.changes > 0 || chunks.length > 0) {
    vectorOps.deletedItemIds.push(anchor.id);
  }

  if (chunks.length > 0) {
    const insChunk = db.prepare(
      `INSERT INTO chunks(
         id, item_id, last_item_id, chunk_index, start_char, end_char, heading, text, text_hash,
         media_path, media_sha256, embedding, embedding_model, embedding_dim, index_version,
         created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      'ch_insert',
    );
    const insMember = hasChunkMembersTable(db)
      ? db.prepare('INSERT INTO chunk_members(chunk_id, item_id) VALUES (?, ?)', 'ch_ins_member')
      : null;

    for (let idx = 0; idx < chunks.length; idx += 1) {
      const chunk = chunks[idx]!;
      const cid = chunk.id ?? randomUUID();
      const emb = chunk.embedding ?? null;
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
        emb,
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
      if (emb && emb.byteLength >= Float32Array.BYTES_PER_ELEMENT) {
        vectorOps.upserted.push({
          chunk_id: cid,
          item_id: anchor.id,
          vector: new Float32Array(
            emb.buffer.slice(emb.byteOffset, emb.byteOffset + emb.byteLength),
          ),
          index_version: chunk.index_version,
        });
      }
    }
  }

  return {
    applied: true,
    hadChunks: del.changes > 0,
    released: releaseUnreferencedMedia(db, shas),
  };
}

/** Deletes every chunk anchored at or naming any item in `itemIds` (via `chunk_members`). */
export function deleteChunksForMembers(
  db: SqliteDatabase,
  itemIds: readonly string[],
  vectorOps: VectorOps,
): PurgeResult {
  if (itemIds.length === 0) return { hadChunks: false, released: [] };
  const byAnchor = db.prepare('SELECT id, media_sha256 FROM chunks WHERE item_id = ?', 'ch_by_anc');
  const byMember = hasChunkMembersTable(db)
    ? db.prepare(
        `SELECT c.id, c.media_sha256
         FROM chunk_members cm
         JOIN chunks c ON c.id = cm.chunk_id
         WHERE cm.item_id = ?`,
        'ch_by_mem',
      )
    : null;

  const chunkIds = new Set<string>();
  const shas = new Set<string>();
  for (const id of itemIds) {
    for (const row of byAnchor.all<{ id: string; media_sha256: string | null }>(id)) {
      chunkIds.add(row.id);
      if (row.media_sha256) shas.add(row.media_sha256);
    }
    if (byMember) {
      for (const row of byMember.all<{ id: string; media_sha256: string | null }>(id)) {
        chunkIds.add(row.id);
        if (row.media_sha256) shas.add(row.media_sha256);
      }
    }
  }

  const delChunk = db.prepare('DELETE FROM chunks WHERE id = ?', 'ch_del_one');
  for (const cid of chunkIds) {
    delChunk.run(cid);
    vectorOps.deletedChunkIds.push(cid);
  }
  return {
    hadChunks: chunkIds.size > 0,
    released: releaseUnreferencedMedia(db, shas),
  };
}

/**
 * Purges every chunk (anchored or stretch member) and work_failures row for Secret/non-live items.
 */
export function purgeDerivedForItems(
  db: SqliteDatabase,
  itemIds: readonly string[],
  vectorOps: VectorOps,
): PurgeResult {
  if (itemIds.length === 0) return { hadChunks: false, released: [] };
  const purged = deleteChunksForMembers(db, itemIds, vectorOps);
  const delWf = db.prepare('DELETE FROM work_failures WHERE item_id = ?', 'purge_del_wf');
  const hasJv =
    db
      .prepare(
        "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'item_judge_verdicts'",
        'purge_has_jv',
      )
      .get<{ ok: number }>() !== undefined;
  const delJv = hasJv
    ? db.prepare('DELETE FROM item_judge_verdicts WHERE item_id = ?', 'purge_del_jv')
    : null;
  const clrOrig = hasOriginalsTable(db)
    ? db.prepare(
        'UPDATE items SET original = NULL WHERE id = ? AND original IS NOT NULL',
        'purge_clr_orig',
      )
    : null;
  for (const id of itemIds) {
    delWf.run(id);
    delJv?.run(id);
    clrOrig?.run(id);
    vectorOps.deletedItemIds.push(id);
  }
  return purged;
}
