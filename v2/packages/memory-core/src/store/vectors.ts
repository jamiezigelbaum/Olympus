// Paged exact float32 vector scan over SQLite `chunks` (M0 test 2a, Amendment 28).
// No vectors are cached in memory or held outside SQLite. Every page statement enforces
// active index version, live/non-Secret eligibility across all chunk members, and ItemFilter
// in SQL, bounded by `VECTOR_SCAN_PAGE_ROWS`, and yields between pages.

import type { Limits } from '../limits.ts';
import { LEVEL_SECRET, type ItemFilter } from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import { buildItemFilterSql } from './filters.ts';
import { toUint8Array } from './helpers.ts';

export interface RankedVectorHit {
  readonly chunk_id: string;
  readonly item_id: string;
  readonly score: number;
}

interface VectorPageRow {
  readonly _rowid: number | bigint;
  readonly chunk_id: string;
  readonly item_id: string;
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
    setImmediate(resolve);
  });

export async function scanVectorsPaged(
  db: SqliteDatabase,
  limits: Limits,
  params: {
    readonly vector: Float32Array;
    readonly limit: number;
    readonly activeVersion: string;
    readonly filter?: ItemFilter;
  },
): Promise<readonly RankedVectorHit[]> {
  if (params.limit <= 0) return [];
  const pageLimit = Math.max(1, limits.VECTOR_SCAN_PAGE_ROWS);
  const built = buildItemFilterSql(params.filter, 'i');
  const clauses = [
    'c.index_version = ?',
    'c.embedding IS NOT NULL',
    'c.rowid > ?',
    "i.status = 'live'",
    'i.tier != ?',
    `NOT EXISTS (
       SELECT 1 FROM chunk_members cm
       JOIN items m ON m.id = cm.item_id
       WHERE cm.chunk_id = c.id AND cm.item_id != c.item_id
         AND (m.status != 'live' OR m.tier = ?)
     )`,
    ...built.clauses,
  ];
  const stmt = db.prepare(
    `SELECT c.rowid AS _rowid, c.id AS chunk_id, c.item_id, c.embedding
     FROM chunks c INDEXED BY idx_chunks_vec_ver
     CROSS JOIN items i ON i.id = c.item_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY c.rowid ASC
     LIMIT ?`,
    'read_vec_page',
  );

  const qNorm = l2Norm(params.vector);
  const heap: RankedVectorHit[] = [];
  let lastRowid = 0;

  for (;;) {
    const rows = stmt.all<VectorPageRow>(
      params.activeVersion,
      lastRowid,
      LEVEL_SECRET,
      LEVEL_SECRET,
      ...built.params,
      pageLimit,
    );
    for (const row of rows) {
      const bytes = toUint8Array(row.embedding);
      if (!bytes || bytes.byteLength < Float32Array.BYTES_PER_ELEMENT) continue;
      const score = cosineScore(params.vector, qNorm, toFloat32View(bytes));
      pushTopK(heap, params.limit, {
        chunk_id: row.chunk_id,
        item_id: row.item_id,
        score,
      });
    }
    if (rows.length < pageLimit) break;
    lastRowid = Number(rows[rows.length - 1]!._rowid);
    await yieldTurn();
  }

  heap.sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.chunk_id.localeCompare(b.chunk_id),
  );
  return heap;
}
