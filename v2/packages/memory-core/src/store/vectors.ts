// Paged exact float32 vector scan over SQLite `chunks` (M0 test 2a, Amendments 28 & 31).
// No vectors are cached in memory or held outside SQLite. Each page statement walks at most
// one `STORE_PAGE_ROWS` slice of `idx_chunks_vec_ver`, applies live/non-Secret eligibility
// across all chunk members and ItemFilter in SQL before projecting embeddings, and yields
// between pages until the index ends.

import type { Limits } from '../limits.ts';
import { LEVEL_SECRET, type ItemFilter } from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import { buildItemFilterSql } from './filters.ts';
import { toUint8Array } from './helpers.ts';
import { hasBinaryVectorBlocks, prefilterBinaryBlocks } from './vector-blocks.ts';

const placeholders = (n: number): string => Array.from({ length: n }, () => '?').join(',');

export interface RankedVectorHit {
  readonly chunk_id: string;
  readonly item_id: string;
  readonly score: number;
}

interface VectorPageRow {
  readonly _rowid: number | bigint;
  readonly max_rowid: number | bigint;
  readonly page_count: number;
  readonly chunk_id: string | null;
  readonly item_id: string | null;
  readonly embedding: unknown;
}

function l2Norm(v: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < v.length; i += 1) {
    const x = v[i]!;
    sum += x * x;
  }
  return Math.sqrt(sum);
}

function toFloat32View(bytes: Uint8Array): Float32Array {
  const count = Math.floor(bytes.byteLength / Float32Array.BYTES_PER_ELEMENT);
  if (bytes.byteOffset % Float32Array.BYTES_PER_ELEMENT === 0) {
    return new Float32Array(bytes.buffer, bytes.byteOffset, count);
  }
  const aligned = bytes.slice(0, count * Float32Array.BYTES_PER_ELEMENT);
  return new Float32Array(aligned.buffer);
}

function cosineScore(q: Float32Array, qNorm: number, vec: Float32Array): number {
  if (qNorm === 0) return 0;
  let dotSum = 0;
  let vecSq = 0;
  const n = Math.min(q.length, vec.length);
  for (let i = 0; i < n; i += 1) {
    const x = q[i]!;
    const y = vec[i]!;
    dotSum += x * y;
    vecSq += y * y;
  }
  for (let i = n; i < vec.length; i += 1) {
    const y = vec[i]!;
    vecSq += y * y;
  }
  const denom = qNorm * Math.sqrt(vecSq);
  return denom > 0 ? dotSum / denom : 0;
}

function isBetterHit(a: RankedVectorHit, b: RankedVectorHit): boolean {
  return a.score !== b.score ? a.score > b.score : a.chunk_id.localeCompare(b.chunk_id) < 0;
}

// Min-heap of at most `limit` hits where index 0 holds the worst hit in the retained top-K.
function pushTopK(heap: RankedVectorHit[], limit: number, candidate: RankedVectorHit): void {
  if (heap.length < limit) {
    heap.push(candidate);
    let idx = heap.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (!isBetterHit(heap[parent]!, heap[idx]!)) break;
      const tmp = heap[parent]!;
      heap[parent] = heap[idx]!;
      heap[idx] = tmp;
      idx = parent;
    }
    return;
  }
  if (!isBetterHit(candidate, heap[0]!)) return;
  heap[0] = candidate;
  let idx = 0;
  const len = heap.length;
  for (;;) {
    const left = idx * 2 + 1;
    const right = left + 1;
    let worst = idx;
    if (left < len && isBetterHit(heap[worst]!, heap[left]!)) worst = left;
    if (right < len && isBetterHit(heap[worst]!, heap[right]!)) worst = right;
    if (worst === idx) break;
    const tmp = heap[idx]!;
    heap[idx] = heap[worst]!;
    heap[worst] = tmp;
    idx = worst;
  }
}

const yieldTurn = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

interface FilteredVectorPageRow {
  readonly _i_rowid: number | bigint;
  readonly _c_idx: number;
  readonly _c_rowid: number | bigint;
  readonly chunk_id: string;
  readonly item_id: string;
  readonly embedding: unknown;
}

export interface VectorScanOutcome {
  readonly hits: readonly RankedVectorHit[];
  readonly truncated: boolean;
}

const RERANK_BATCH_SIZE = 500; // number-ok: bounded SQLite IN() chunk size well under STORE_PAGE_ROWS
const BROAD_SOURCE_EXACT_SCAN_MAX_ITEMS = 10_000; // number-ok: exact filtered scan stays <100ms up to 10k items, avoiding global binary-prefilter starvation on selective sources
const FILTERED_ROWID_WINDOW = 25_000; // number-ok: cap each filtered vector SQL call to 25k item rowids (~20-50ms) so event loop yields and maxDurationMs is enforced promptly

function isBroadSourceOnlyFilter(filter: ItemFilter | undefined): boolean {
  if (!filter || filter.source === undefined) return false;
  return (
    filter.account_id === undefined &&
    filter.conversation_id === undefined &&
    filter.conversation_query === undefined &&
    filter.folder === undefined &&
    filter.person === undefined &&
    filter.author === undefined &&
    filter.from_me === undefined &&
    filter.parent_item_id === undefined &&
    filter.has_attachment === undefined &&
    filter.media_kind === undefined &&
    filter.after === undefined &&
    filter.before === undefined
  );
}

function isLargeSourceSelection(
  db: SqliteDatabase,
  built: ReturnType<typeof buildItemFilterSql>,
): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS hit FROM items i
       WHERE i.status = 'live' AND i.tier != ? AND ${built.clauses.join(' AND ')}
       LIMIT 1 OFFSET ?`,
      'read_vec_source_size',
    )
    .get<{ hit: number }>(LEVEL_SECRET, ...built.params, BROAD_SOURCE_EXACT_SCAN_MAX_ITEMS);
  return row !== undefined && row !== null;
}

export async function scanVectorsPaged(
  db: SqliteDatabase,
  limits: Limits,
  params: {
    readonly vector: Float32Array;
    readonly limit: number;
    readonly activeVersion: string;
    readonly filter?: ItemFilter;
    readonly signal?: AbortSignal;
    readonly maxDurationMs?: number;
  },
): Promise<VectorScanOutcome> {
  if (params.limit <= 0) return { hits: [], truncated: false };
  const pageLimit = Math.max(1, limits.STORE_PAGE_ROWS);
  const built = buildItemFilterSql(params.filter, 'i');
  const qNorm = l2Norm(params.vector);
  const heap: RankedVectorHit[] = [];
  const deadline =
    params.maxDurationMs !== undefined ? Date.now() + Math.max(0, params.maxDurationMs) : null;
  let truncated = false;
  const shouldStop = (): boolean => {
    if (params.signal?.aborted) {
      truncated = true;
      return true;
    }
    if (deadline !== null && Date.now() >= deadline) {
      truncated = true;
      return true;
    }
    return false;
  };

  const scoreAndPush = (chunkId: string, itemId: string, embedding: unknown): void => {
    const bytes = toUint8Array(embedding);
    if (!bytes || bytes.byteLength < Float32Array.BYTES_PER_ELEMENT) return;
    const score = cosineScore(params.vector, qNorm, toFloat32View(bytes));
    pushTopK(heap, params.limit, { chunk_id: chunkId, item_id: itemId, score });
  };

  // Two-stage binary-block prefilter + exact float32 rerank for interactive broad scans
  // over large corpora when packed 1-bit blocks are present in SQLite.
  if (
    params.maxDurationMs !== undefined &&
    (built.clauses.length === 0 ||
      (isBroadSourceOnlyFilter(params.filter) && isLargeSourceSelection(db, built))) &&
    hasBinaryVectorBlocks(db, params.activeVersion, params.vector.length)
  ) {
    const candidateCap =
      built.clauses.length === 0
        ? Math.min(pageLimit, Math.max(params.limit * 8, 1_600))
        : pageLimit;
    const pre = await prefilterBinaryBlocks(db, {
      vector: params.vector,
      indexVersion: params.activeVersion,
      candidateCap,
      signal: params.signal,
    });
    const extraWhere = built.clauses.length > 0 ? ` AND ${built.clauses.join(' AND ')}` : '';
    for (let i = 0; i < pre.rowids.length; i += RERANK_BATCH_SIZE) {
      if (params.signal?.aborted) break;
      const slice = pre.rowids.slice(i, i + RERANK_BATCH_SIZE);
      const rows = db
        .prepare(
          `SELECT c.id AS chunk_id, c.item_id, c.embedding
           FROM chunks c
           JOIN items i ON i.id = c.item_id
           WHERE c.rowid IN (${placeholders(slice.length)})
             AND c.index_version = ? AND c.embedding IS NOT NULL
             AND i.status = 'live' AND i.tier != ?${extraWhere}
             AND (
               c.last_item_id IS NULL
               OR NOT EXISTS (
                 SELECT 1 FROM chunk_members cm
                 JOIN items m ON m.id = cm.item_id
                 WHERE cm.chunk_id = c.id AND cm.item_id != c.item_id
                   AND (m.status != 'live' OR m.tier = ?)
               )
             )`,
          'read_vec_rerank',
        )
        .all<{ chunk_id: string; item_id: string; embedding: unknown }>(
          slice.length,
          ...slice,
          params.activeVersion,
          LEVEL_SECRET,
          ...built.params,
          LEVEL_SECRET,
        );
      for (const row of rows) {
        scoreAndPush(row.chunk_id, row.item_id, row.embedding);
      }
    }
    heap.sort((a, b) =>
      b.score !== a.score ? b.score - a.score : a.chunk_id.localeCompare(b.chunk_id),
    );
    return { hits: heap, truncated: pre.aborted };
  }

  if (built.clauses.length > 0) {
    // Filtered scan: drive in bounded descending `i.rowid` windows so no single SQLite call
    // can scan 1M+ items without yielding to HTTP/MCP or honoring `maxDurationMs` / `signal`,
    // and recent items are scored first if a time budget truncates a broad filter.
    const maxItemRowid = Number(
      db
        .prepare('SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM items', 'read_vec_max_rowid')
        .get<{ max_rowid: number }>()?.max_rowid ?? 0,
    );
    if (maxItemRowid <= 0) return { hits: [], truncated: false };
    const isNarrowEntity =
      params.filter?.conversation_id !== undefined || params.filter?.parent_item_id !== undefined;
    const filterWhere = built.clauses.join(' AND ');
    const filtStmt = db.prepare(
      `SELECT i.rowid AS _i_rowid, c.chunk_index AS _c_idx, c.rowid AS _c_rowid,
         c.id AS chunk_id, c.item_id, c.embedding
       FROM items i
       CROSS JOIN chunks c INDEXED BY idx_chunks_item_id ON c.item_id = i.id
       WHERE i.status = 'live' AND i.tier != ? AND ${filterWhere}
         AND i.rowid <= ? AND i.rowid >= ?
         AND c.index_version = ? AND c.embedding IS NOT NULL
         AND (i.rowid < ? OR (c.chunk_index < ? OR (c.chunk_index = ? AND c.rowid < ?)))
         AND (
           c.last_item_id IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM chunk_members cm
             JOIN items m ON m.id = cm.item_id
             WHERE cm.chunk_id = c.id AND cm.item_id != c.item_id
               AND (m.status != 'live' OR m.tier = ?)
           )
         )
       ORDER BY i.rowid DESC, c.chunk_index DESC, c.rowid DESC
       LIMIT ?`,
      'read_vec_filt_page',
    );
    let upperRowid = maxItemRowid;
    let cursorItemRowid = maxItemRowid + 1;
    let cursorChunkIdx = 0;
    let cursorChunkRowid = 0;
    for (;;) {
      if (shouldStop()) break;
      const windowStart = isNarrowEntity ? 1 : Math.max(1, upperRowid - FILTERED_ROWID_WINDOW + 1);
      const rows = filtStmt.all<FilteredVectorPageRow>(
        pageLimit,
        LEVEL_SECRET,
        ...built.params,
        upperRowid,
        windowStart,
        params.activeVersion,
        cursorItemRowid,
        cursorChunkIdx,
        cursorChunkIdx,
        cursorChunkRowid,
        LEVEL_SECRET,
        pageLimit,
      );
      for (const row of rows) {
        scoreAndPush(row.chunk_id, row.item_id, row.embedding);
      }
      if (rows.length === pageLimit) {
        const last = rows[rows.length - 1]!;
        cursorItemRowid = Number(last._i_rowid);
        cursorChunkIdx = Number(last._c_idx);
        cursorChunkRowid = Number(last._c_rowid);
        upperRowid = cursorItemRowid;
      } else {
        if (windowStart <= 1) break;
        upperRowid = windowStart - 1;
        cursorItemRowid = windowStart;
        cursorChunkIdx = 0;
        cursorChunkRowid = 0;
      }
      await yieldTurn();
    }
    heap.sort((a, b) =>
      b.score !== a.score ? b.score - a.score : a.chunk_id.localeCompare(b.chunk_id),
    );
    return { hits: heap, truncated };
  }

  const eligible = [
    'i.id IS NOT NULL',
    "i.status = 'live'",
    'i.tier != ?',
    `(p.last_item_id IS NULL OR NOT EXISTS (
       SELECT 1 FROM chunk_members cm
       JOIN items m ON m.id = cm.item_id
       WHERE cm.chunk_id = p.chunk_id AND cm.item_id != p.item_id
         AND (m.status != 'live' OR m.tier = ?)
     ))`,
  ].join(' AND ');
  const stmt = db.prepare(
    `WITH page AS MATERIALIZED (
       SELECT c.rowid AS _rowid, c.id AS chunk_id, c.item_id, c.last_item_id
       FROM chunks c INDEXED BY idx_chunks_vec_ver
       WHERE c.index_version = ? AND c.embedding IS NOT NULL AND c.rowid > ?
       ORDER BY c.rowid ASC
       LIMIT ?
     ),
     bounds AS (
       SELECT MAX(_rowid) AS max_rowid, COUNT(*) AS page_count FROM page
     ),
     checked AS MATERIALIZED (
       SELECT p._rowid, p.chunk_id, p.item_id, (${eligible}) AS ok
       FROM page p
       LEFT JOIN items i ON i.id = p.item_id
     )
     SELECT ch._rowid, b.max_rowid, b.page_count,
       CASE WHEN ch.ok THEN ch.chunk_id ELSE NULL END AS chunk_id,
       CASE WHEN ch.ok THEN ch.item_id ELSE NULL END AS item_id,
       CASE WHEN ch.ok THEN c.embedding ELSE NULL END AS embedding
     FROM checked ch
     CROSS JOIN bounds b
     JOIN chunks c ON c.rowid = ch._rowid
     WHERE ch.ok OR ch._rowid = b.max_rowid
     ORDER BY ch._rowid ASC`,
    'read_vec_page',
  );

  let lastRowid = 0;

  for (;;) {
    if (shouldStop()) break;
    const rows = stmt.all<VectorPageRow>(
      pageLimit,
      params.activeVersion,
      lastRowid,
      pageLimit,
      LEVEL_SECRET,
      LEVEL_SECRET,
    );
    if (rows.length === 0) break;
    for (const row of rows) {
      if (row.chunk_id === null || row.item_id === null) continue;
      scoreAndPush(row.chunk_id, row.item_id, row.embedding);
    }
    const pageCount = Number(rows[0]!.page_count);
    if (pageCount < pageLimit) break;
    lastRowid = Number(rows[0]!.max_rowid);
    await yieldTurn();
  }

  heap.sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.chunk_id.localeCompare(b.chunk_id),
  );
  return { hits: heap, truncated };
}
