// Wall 1 & Wall 4 single home for derived chunk writes, explicit member validation,
// Secret promotion, and purges (Plan 3.2, P10, R8, Amendments 9 & 32, rulings-1213 §3).
// No other module inserts into `chunks` or `chunk_members`.

import { randomUUID } from 'node:crypto';
import { mediaCachePath } from '../account-files.ts';
import type { ChunkMemberInput, ChunkWriteRefusal, UpsertChunkInput } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import { LEVEL_SECRET, type ItemStatus, type Level, type TierSource } from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import { assertWithinLimit, validateChunkOffsets } from './helpers.ts';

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
}

interface MemberRow {
  readonly id: string;
  readonly account_id: string;
  readonly conversation_id: string | null;
  readonly status: ItemStatus;
  readonly tier: Level;
  readonly body_hash: string | null;
}

/** Validates every chunk's `media_sha256` and maps it through `mediaCachePath` before any write. */
export function resolveChunkMediaPaths(
  dataDir: string,
  chunks: readonly UpsertChunkInput[] | undefined,
): readonly (string | null)[] {
  if (!chunks) return [];
  return chunks.map((chunk) =>
    chunk.media_sha256 != null ? mediaCachePath(dataDir, chunk.media_sha256) : null,
  );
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
 * Sole chunk writer in the store (Wall 1, Amendments 9 & 32).
 * Validates `media_sha256`, offsets, and every named member before modifying any chunk, FTS row,
 * or vector. Database triggers record and cancel media-cache disk debt automatically.
 */
export function writeChunksForItem(
  db: SqliteDatabase,
  dataDir: string,
  limits: Limits,
  anchor: ChunkAnchor,
  chunks: readonly UpsertChunkInput[],
  now: number,
): ChunkWriteOutcome {
  const mediaPaths = resolveChunkMediaPaths(dataDir, chunks);
  for (const chunk of chunks) {
    if (chunk.members !== undefined) {
      assertWithinLimit(chunk.members.length, 'CHAT_STRETCH_MAX_MESSAGES', limits);
    }
  }
  validateChunkOffsets(chunks, anchor.body_text);
  const validation = validateAllChunkMembers(db, anchor, chunks);
  if (!validation.ok) {
    return { applied: false, reason: validation.reason, hadChunks: false };
  }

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
    const insMember = db.prepare(
      'INSERT INTO chunk_members(chunk_id, item_id) VALUES (?, ?)',
      'ch_ins_member',
    );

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
        mediaPaths[idx] ?? null,
        chunk.media_sha256 ?? null,
        chunk.embedding ?? null,
        chunk.embedding_model ?? null,
        chunk.embedding_dim ?? null,
        chunk.index_version,
        now,
      );
      for (const memberId of validation.memberLists[idx]!) {
        insMember.run(cid, memberId);
      }
    }
  }

  db.prepare('DELETE FROM embed_rechunk_owed WHERE item_id = ?', 'ch_clr_rechunk').run(anchor.id);

  return {
    applied: true,
    hadChunks: del.changes > 0,
  };
}

/** Deletes every chunk anchored at or naming `itemId` (via `chunk_members`) in one set statement. */
export function deleteChunksForItem(db: SqliteDatabase, itemId: string): boolean {
  const del = db
    .prepare(
      `DELETE FROM chunks
       WHERE item_id = ?
          OR id IN (SELECT chunk_id FROM chunk_members WHERE item_id = ?)`,
      'ch_del_for_item',
    )
    .run(itemId, itemId);
  return del.changes > 0;
}

/**
 * Wall 4 single purge helper: removes every chunk (anchored or stretch member), work failures,
 * judge verdicts, re-chunk debt, and local original for a Secret or deleted item.
 * Set statements and primary-key updates only; returns boolean only; no schema probes.
 */
export function purgeDerivedForItem(db: SqliteDatabase, itemId: string): boolean {
  const hadChunks = deleteChunksForItem(db, itemId);
  db.prepare('DELETE FROM work_failures WHERE item_id = ?', 'purge_del_wf').run(itemId);
  db.prepare('DELETE FROM item_judge_verdicts WHERE item_id = ?', 'purge_del_jv').run(itemId);
  db.prepare('DELETE FROM embed_rechunk_owed WHERE item_id = ?', 'purge_del_rechunk').run(itemId);
  db.prepare(
    'UPDATE items SET original = NULL WHERE id = ? AND original IS NOT NULL',
    'purge_clr_orig',
  ).run(itemId);
  return hadChunks;
}

/**
 * Wall 4 single Secret-promotion helper: scrubs an existing item row to Secret and purges all
 * derived data by primary key and set statements. Returns whether any chunks were removed.
 */
export function makeItemSecret(
  db: SqliteDatabase,
  params: {
    readonly itemId: string;
    readonly tierSource: TierSource;
    readonly title: string | null;
    readonly metaJson: string;
    readonly screenedHash: string | null;
    readonly now: number;
  },
): boolean {
  db.prepare(
    `UPDATE items SET
       tier = ${LEVEL_SECRET}, tier_source = ?,
       body_text = NULL, body_chars = 0, title = ?, metadata_json = ?,
       tier_model = NULL, judge_version = NULL, judged_hash = NULL, judged_at = NULL,
       screened_hash = COALESCE(?, screened_hash), updated_at = ?, original = NULL
     WHERE id = ?`,
    'item_make_secret',
  ).run(
    params.tierSource,
    params.title,
    params.metaJson,
    params.screenedHash,
    params.now,
    params.itemId,
  );
  return purgeDerivedForItem(db, params.itemId);
}
