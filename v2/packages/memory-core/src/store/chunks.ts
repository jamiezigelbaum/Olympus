// Wall 1 & Wall 4 single home for derived chunk writes, explicit member validation,
// Secret promotion, and purges (Plan 3.2, P10, R8, Amendments 9 & 32, rulings-1213 §3).
// No other module inserts into `chunks` or `chunk_members`.

import { randomUUID } from 'node:crypto';
import { mediaCachePath } from '../account-files.ts';
import type { ChunkMemberInput, ChunkWriteRefusal, UpsertChunkInput } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import {
  LEVEL_SECRET,
  LEVEL_SECURE,
  type ItemStatus,
  type Level,
  type TierSource,
} from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import { assertWithinLimit, validateChunkOffsets } from './helpers.ts';
import { rebuildVecBlock, syncChunkVecBinary, VEC_BLOCK_SIZE } from './vector-blocks.ts';

/**
 * Single kept-column list for ended (`Secret` or `deleted`) item rows (L0 Amendment 42).
 * Checked against `PRAGMA table_info(items)` at store open so no schema column escapes blanking.
 */
export const KEPT_ITEM_COLUMNS: ReadonlySet<string> = new Set([
  'id',
  'account_id',
  'source',
  'part',
  'external_id',
  'parent_item_id',
  'conversation_id',
  'sender_identity_id',
  'superseded_by',
  'media_kind',
  'message_kind',
  'authored_at',
  'saved_at',
  'saved_at_estimated',
  'updated_at',
  'deleted_at',
  'status',
  'tier',
  'tier_source',
]);

/** Sole UPDATE statement in the store that sets an item to Secret or removed (L0 Amendment 42). */
const END_ITEM_SQL = `UPDATE items SET
  status = ?, deleted_at = ?, tier = ?, tier_source = ?, updated_at = ?,
  title = NULL, is_from_me = 0, forwarded_from = NULL, quoted_author = NULL,
  canonical_url = NULL, body_text = NULL, body_hash = NULL, body_chars = 0,
  tier_model = NULL, judge_version = NULL, judged_hash = NULL, judged_at = NULL,
  screened_hash = NULL, extract_status = 'pending', extract_partial = 0,
  extract_model = NULL, extract_error = NULL, metadata_json = '{}', original = NULL
WHERE id = ?`;

const BLANKED_ITEM_ENTRIES: readonly (readonly [string, string])[] = [
  ...END_ITEM_SQL.matchAll(/\b([a-z_]+)\s*=\s*(NULL|0|'[^']*')/g),
].map((m) => [m[1]!, m[2]!] as const);

const BLANKED_ITEM_COLUMNS: ReadonlySet<string> = new Set(BLANKED_ITEM_ENTRIES.map(([col]) => col));

export const ENDED_ROW_HOLDS_TEXT_SQL = BLANKED_ITEM_ENTRIES.map(
  ([col, blank]) => `i.${col} IS NOT ${blank}`,
).join(' OR ');

/** Checks every column in `items` against `KEPT_ITEM_COLUMNS` and `END_ITEM_SQL` blanking. */
export function assertItemSchemaPolicy(db: SqliteDatabase): void {
  const maxCols = KEPT_ITEM_COLUMNS.size + BLANKED_ITEM_COLUMNS.size + 1;
  const cols = db
    .prepare('PRAGMA table_info(items)', 'schema_items_info')
    .all<{ name: string }>(maxCols);
  for (const { name } of cols) {
    const kept = KEPT_ITEM_COLUMNS.has(name);
    const blanked = BLANKED_ITEM_COLUMNS.has(name);
    if (kept === blanked) {
      throw new Error(`items.${name} must be in exactly one of KEPT_ITEM_COLUMNS or END_ITEM_SQL`);
    }
  }
}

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
      if (!row || row.status !== 'live' || Number(row.tier) === LEVEL_SECRET) {
        return { ok: false, reason: 'member_not_eligible' };
      }
      if (row.body_hash === null || row.body_hash !== member.body_hash) {
        return {
          ok: false,
          reason: member.item_id === anchor.id ? 'stale_body' : 'stale_member',
        };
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

  const effectiveLastItemIds = chunks.map((chunk, idx) => {
    if (chunk.last_item_id != null) return chunk.last_item_id;
    const members = validation.memberLists[idx]!;
    return members.length > 1 ? (members.find((id) => id !== anchor.id) ?? null) : null;
  });

  if (chunks.length > 0) {
    const probeLimit = chunks.length + 1;
    const existing = db
      .prepare(
        `SELECT rowid AS _rowid, id, last_item_id, chunk_index, start_char, end_char, heading, text, text_hash,
           media_path, media_sha256
         FROM chunks WHERE item_id = ? ORDER BY chunk_index ASC LIMIT ?`,
        'ch_existing_anchor',
      )
      .all<{
        _rowid: number | bigint;
        id: string;
        last_item_id: string | null;
        chunk_index: number;
        start_char: number;
        end_char: number;
        heading: string | null;
        text: string;
        text_hash: string;
        media_path: string | null;
        media_sha256: string | null;
      }>(probeLimit, anchor.id, probeLimit);

    const canUpdateInPlace =
      existing.length === chunks.length &&
      chunks.every((chunk, idx) => {
        const ex = existing[idx]!;
        return (
          (chunk.id === undefined || chunk.id === ex.id) &&
          Number(ex.chunk_index) === chunk.chunk_index &&
          Number(ex.start_char) === chunk.start_char &&
          Number(ex.end_char) === chunk.end_char &&
          (ex.last_item_id ?? null) === effectiveLastItemIds[idx]! &&
          (ex.heading ?? null) === (chunk.heading ?? null) &&
          ex.text_hash === chunk.text_hash &&
          ex.text === chunk.text &&
          (ex.media_path ?? null) === (mediaPaths[idx] ?? null) &&
          (ex.media_sha256 ?? null) === (chunk.media_sha256 ?? null)
        );
      });

    if (canUpdateInPlace) {
      const updChunk = db.prepare(
        `UPDATE chunks
         SET embedding = ?, embedding_model = ?, embedding_dim = ?, index_version = ?, created_at = ?
         WHERE id = ?`,
        'ch_upd_embed',
      );
      const delMembers = db.prepare(
        'DELETE FROM chunk_members WHERE chunk_id = ?',
        'ch_del_members',
      );
      const insMember = db.prepare(
        'INSERT INTO chunk_members(chunk_id, item_id) VALUES (?, ?)',
        'ch_ins_member',
      );
      for (let idx = 0; idx < chunks.length; idx += 1) {
        const chunk = chunks[idx]!;
        const cid = existing[idx]!.id;
        updChunk.run(
          chunk.embedding ?? null,
          chunk.embedding_model ?? null,
          chunk.embedding_dim ?? null,
          chunk.index_version,
          now,
          cid,
        );
        if (chunk.embedding) {
          syncChunkVecBinary(
            db,
            Number(existing[idx]!._rowid),
            chunk.index_version,
            chunk.embedding,
          );
        }
        delMembers.run(cid);
        for (const memberId of validation.memberLists[idx]!) {
          insMember.run(cid, memberId);
        }
      }
      db.prepare('DELETE FROM embed_rechunk_owed WHERE item_id = ?', 'ch_clr_rechunk').run(
        anchor.id,
      );
      return { applied: true, hadChunks: true };
    }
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
      const inserted = insChunk.run(
        cid,
        anchor.id,
        effectiveLastItemIds[idx]!,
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
      if (chunk.embedding) {
        syncChunkVecBinary(
          db,
          Number(inserted.lastInsertRowid),
          chunk.index_version,
          chunk.embedding,
        );
      }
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
  const affectedBlocks = db
    .prepare(
      `SELECT DISTINCT (rowid >> 8) AS block_id, index_version, embedding_dim
       FROM chunks
       WHERE (item_id = ? OR last_item_id = ? OR id IN (SELECT chunk_id FROM chunk_members WHERE item_id = ?))
         AND embedding IS NOT NULL AND embedding_dim IS NOT NULL
       LIMIT ?`,
      'ch_del_blocks',
    )
    .all<{ block_id: number; index_version: string; embedding_dim: number }>(
      VEC_BLOCK_SIZE,
      itemId,
      itemId,
      itemId,
      VEC_BLOCK_SIZE,
    );
  const del = db
    .prepare(
      `DELETE FROM chunks
       WHERE item_id = ?
          OR last_item_id = ?
          OR id IN (SELECT chunk_id FROM chunk_members WHERE item_id = ?)`,
      'ch_del_for_item',
    )
    .run(itemId, itemId, itemId);
  for (const blk of affectedBlocks) {
    rebuildVecBlock(db, Number(blk.block_id), blk.index_version, Number(blk.embedding_dim));
  }
  return del.changes > 0;
}

/**
 * Wall 4 single purge helper: removes every chunk (anchored or stretch member), work failures,
 * work owed, judge verdicts, re-chunk debt, and local original for a Secret or non-live item.
 */
export function purgeDerivedForItem(db: SqliteDatabase, itemId: string): boolean {
  const hadChunks = deleteChunksForItem(db, itemId);
  db.prepare('DELETE FROM chunk_members WHERE item_id = ?', 'purge_del_cm').run(itemId);
  db.prepare('DELETE FROM work_failures WHERE item_id = ?', 'purge_del_wf').run(itemId);
  db.prepare('DELETE FROM work_owed WHERE item_id = ?', 'purge_del_wo').run(itemId);
  db.prepare('DELETE FROM item_judge_verdicts WHERE item_id = ?', 'purge_del_jv').run(itemId);
  db.prepare('DELETE FROM embed_rechunk_owed WHERE item_id = ?', 'purge_del_rechunk').run(itemId);
  db.prepare(
    'UPDATE items SET original = NULL WHERE id = ? AND original IS NOT NULL',
    'purge_clr_orig',
  ).run(itemId);
  return hadChunks;
}

export type EndItemParams =
  | {
      readonly kind: 'secret';
      readonly itemId: string;
      readonly tierSource: TierSource;
      readonly status?: 'live' | 'superseded';
      readonly now: number;
    }
  | {
      readonly kind: 'deleted';
      readonly itemId: string;
      readonly deletedAt: number;
      readonly now: number;
    };

/** Guard shared by every non-ending item write: refuses Secret or deleted state before SQL runs. */
export function runLiveItemStatement<T>(
  state: { readonly tier: Level; readonly status: ItemStatus },
  run: () => T,
): T {
  if (state.tier === LEVEL_SECRET || state.status === 'deleted') {
    throw new Error(
      `Regular item write refused for ended state (tier=${state.tier}, status=${state.status})`,
    );
  }
  return run();
}

/**
 * Wall 4 single item-ending helper (L0 Amendment 42): the sole call site that sets an item to
 * Secret or removed, blanking every non-kept column and purging all derived data.
 */
export function endItem(db: SqliteDatabase, params: EndItemParams): boolean {
  const isSecret = params.kind === 'secret';
  db.prepare(END_ITEM_SQL, 'item_end').run(
    isSecret ? (params.status ?? 'live') : 'deleted',
    isSecret ? null : params.deletedAt,
    isSecret ? LEVEL_SECRET : LEVEL_SECURE,
    isSecret ? params.tierSource : 'pending',
    params.now,
    params.itemId,
  );
  return purgeDerivedForItem(db, params.itemId);
}
