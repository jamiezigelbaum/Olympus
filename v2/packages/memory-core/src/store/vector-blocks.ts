// 1-bit binary quantization & 256-vector packed SQLite blocks for sub-250ms full-corpus
// semantic prefiltering (Stage 1), always followed by exact float32 rerank + SQL eligibility (Stage 2).

import type { SqliteDatabase } from './driver.ts';
import { toUint8Array } from './helpers.ts';

export const VEC_BLOCK_SHIFT = 8; // number-ok: 256 vectors per packed SQLite block
export const VEC_BLOCK_SIZE = 1 << VEC_BLOCK_SHIFT;
export const MIN_BINARY_VECTOR_DIM = 32; // number-ok: 1-bit quantization requires >= 1 uint32 word

const BLOCK_PAGE_LIMIT = 512; // number-ok: <= STORE_PAGE_ROWS (2048); 512 blocks = 131,072 vectors/page

export interface BinaryBlockCandidate {
  readonly rowid: number;
  readonly dist: number;
}

export function isBinaryQuantizableDim(dim: number): boolean {
  return dim >= MIN_BINARY_VECTOR_DIM && dim % 32 === 0;
}

/** Packs float32 embedding sign bits (> 0) into little-endian uint32 words (768 dims -> 96 bytes). */
export function quantizeFloat32ToBinary(vec: Float32Array): Uint32Array {
  const words = vec.length >>> 5;
  const out = new Uint32Array(words);
  for (let w = 0, base = 0; w < words; w += 1, base += 32) {
    let bits = 0;
    for (let b = 0; b < 32; b += 1) {
      if (vec[base + b]! > 0) bits |= 1 << b;
    }
    out[w] = bits >>> 0;
  }
  return out;
}

function toFloat32View(bytes: Uint8Array): Float32Array {
  const count = Math.floor(bytes.byteLength / Float32Array.BYTES_PER_ELEMENT);
  if (bytes.byteOffset % Float32Array.BYTES_PER_ELEMENT === 0) {
    return new Float32Array(bytes.buffer, bytes.byteOffset, count);
  }
  const aligned = bytes.slice(0, count * Float32Array.BYTES_PER_ELEMENT);
  return new Float32Array(aligned.buffer);
}

export function rebuildVecBlock(
  db: SqliteDatabase,
  blockId: number,
  indexVersion: string,
  dim: number,
): void {
  const lo = blockId * VEC_BLOCK_SIZE;
  const hi = lo + VEC_BLOCK_SIZE - 1;
  const rows = db
    .prepare(
      `SELECT chunk_rowid, bin FROM chunk_vec_bin
       WHERE chunk_rowid >= ? AND chunk_rowid <= ? AND index_version = ? AND dim = ?
       ORDER BY chunk_rowid ASC LIMIT ?`,
      'vec_blk_rows',
    )
    .all<{ chunk_rowid: number | bigint; bin: unknown }>(
      VEC_BLOCK_SIZE,
      lo,
      hi,
      indexVersion,
      dim,
      VEC_BLOCK_SIZE,
    );
  if (rows.length === 0) {
    db.prepare('DELETE FROM chunk_vec_blocks WHERE block_id = ?', 'vec_blk_del').run(blockId);
    return;
  }
  const wordBytes = (dim >>> 5) * 4;
  const rowids = new Float64Array(rows.length);
  const bins = new Uint8Array(rows.length * wordBytes);
  let valid = 0;
  for (const r of rows) {
    const b = toUint8Array(r.bin);
    if (!b || b.byteLength !== wordBytes) continue;
    rowids[valid] = Number(r.chunk_rowid);
    bins.set(b, valid * wordBytes);
    valid += 1;
  }
  if (valid === 0) {
    db.prepare('DELETE FROM chunk_vec_blocks WHERE block_id = ?', 'vec_blk_del').run(blockId);
    return;
  }
  const rowidBuf = new Uint8Array(rowids.buffer, 0, valid * Float64Array.BYTES_PER_ELEMENT);
  const binBuf = valid === rows.length ? bins : bins.subarray(0, valid * wordBytes);
  db.prepare(
    `INSERT OR REPLACE INTO chunk_vec_blocks(block_id, index_version, dim, rowids, bins)
     VALUES (?, ?, ?, ?, ?)`,
    'vec_blk_put',
  ).run(blockId, indexVersion, dim, rowidBuf, binBuf);
}

/** Updates chunk_vec_bin and its packed 256-vector block for one embedded chunk inside the write tx. */
export function syncChunkVecBinary(
  db: SqliteDatabase,
  chunkRowid: number,
  indexVersion: string,
  embedding: Uint8Array | null | undefined,
): void {
  if (!embedding || embedding.byteLength < MIN_BINARY_VECTOR_DIM * 4) return;
  const vec = toFloat32View(embedding);
  if (!isBinaryQuantizableDim(vec.length)) return;
  const words = quantizeFloat32ToBinary(vec);
  const binBytes = new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
  db.prepare(
    `INSERT OR REPLACE INTO chunk_vec_bin(chunk_rowid, index_version, dim, bin)
     VALUES (?, ?, ?, ?)`,
    'vec_bin_put',
  ).run(chunkRowid, indexVersion, vec.length, binBytes);
  rebuildVecBlock(db, Math.floor(chunkRowid / VEC_BLOCK_SIZE), indexVersion, vec.length);
}

export function hasBinaryVectorBlocks(
  db: SqliteDatabase,
  indexVersion: string,
  dim: number,
): boolean {
  if (!isBinaryQuantizableDim(dim)) return false;
  const row = db
    .prepare(
      'SELECT 1 AS ok FROM chunk_vec_blocks WHERE index_version = ? AND dim = ? LIMIT 1',
      'vec_blk_has',
    )
    .get<{ ok: number }>(indexVersion, dim);
  return row?.ok === 1;
}

function popcnt32(x: number): number {
  const a = x - ((x >>> 1) & 0x55555555);
  const b = (a & 0x33333333) + ((a >>> 2) & 0x33333333);
  return Math.imul((b + (b >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

// Max-heap by Hamming distance (index 0 holds the largest/worst distance in the top-K).
function pushBestDist(
  heap: BinaryBlockCandidate[],
  cap: number,
  rowid: number,
  dist: number,
): void {
  if (heap.length < cap) {
    heap.push({ rowid, dist });
    let idx = heap.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (heap[parent]!.dist >= heap[idx]!.dist) break;
      const tmp = heap[parent]!;
      heap[parent] = heap[idx]!;
      heap[idx] = tmp;
      idx = parent;
    }
    return;
  }
  if (dist >= heap[0]!.dist) return;
  heap[0] = { rowid, dist };
  let idx = 0;
  const len = heap.length;
  for (;;) {
    const left = idx * 2 + 1;
    const right = left + 1;
    let worst = idx;
    if (left < len && heap[left]!.dist > heap[worst]!.dist) worst = left;
    if (right < len && heap[right]!.dist > heap[worst]!.dist) worst = right;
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

export async function prefilterBinaryBlocks(
  db: SqliteDatabase,
  params: {
    readonly vector: Float32Array;
    readonly indexVersion: string;
    readonly candidateCap: number;
    readonly signal?: AbortSignal;
  },
): Promise<{ readonly rowids: readonly number[]; readonly aborted: boolean }> {
  const dim = params.vector.length;
  const words = dim >>> 5;
  const q = quantizeFloat32ToBinary(params.vector);
  const heap: BinaryBlockCandidate[] = [];
  const cap = Math.max(1, params.candidateCap);

  const stmt = db.prepare(
    `SELECT block_id, rowids, bins FROM chunk_vec_blocks
     WHERE index_version = ? AND dim = ? AND block_id > ?
     ORDER BY block_id ASC LIMIT ?`,
    'read_vec_blk_page',
  );

  let lastBlockId = -1;
  let aborted = false;

  const is768 = words === 24;
  const q0 = q[0] ?? 0,
    q1 = q[1] ?? 0,
    q2 = q[2] ?? 0,
    q3 = q[3] ?? 0,
    q4 = q[4] ?? 0,
    q5 = q[5] ?? 0,
    q6 = q[6] ?? 0,
    q7 = q[7] ?? 0,
    q8 = q[8] ?? 0,
    q9 = q[9] ?? 0,
    q10 = q[10] ?? 0,
    q11 = q[11] ?? 0,
    q12 = q[12] ?? 0,
    q13 = q[13] ?? 0,
    q14 = q[14] ?? 0,
    q15 = q[15] ?? 0,
    q16 = q[16] ?? 0,
    q17 = q[17] ?? 0,
    q18 = q[18] ?? 0,
    q19 = q[19] ?? 0,
    q20 = q[20] ?? 0,
    q21 = q[21] ?? 0,
    q22 = q[22] ?? 0,
    q23 = q[23] ?? 0;

  for (;;) {
    if (params.signal?.aborted) {
      aborted = true;
      break;
    }
    const rows = stmt.all<{ block_id: number; rowids: unknown; bins: unknown }>(
      BLOCK_PAGE_LIMIT,
      params.indexVersion,
      dim,
      lastBlockId,
      BLOCK_PAGE_LIMIT,
    );
    if (rows.length === 0) break;

    for (const row of rows) {
      const rBytes = toUint8Array(row.rowids);
      const bBytes = toUint8Array(row.bins);
      if (!rBytes || !bBytes) continue;
      const rAligned = rBytes.byteOffset % 8 === 0 ? rBytes : rBytes.slice();
      const bAligned = bBytes.byteOffset % 4 === 0 ? bBytes : bBytes.slice();
      const rowids = new Float64Array(
        rAligned.buffer,
        rAligned.byteOffset,
        rAligned.byteLength >> 3,
      );
      const bins = new Uint32Array(bAligned.buffer, bAligned.byteOffset, bAligned.byteLength >> 2);
      const n = Math.min(rowids.length, Math.floor(bins.length / words));

      if (is768) {
        for (let i = 0, off = 0; i < n; i += 1, off += 24) {
          const d =
            popcnt32(bins[off]! ^ q0) +
            popcnt32(bins[off + 1]! ^ q1) +
            popcnt32(bins[off + 2]! ^ q2) +
            popcnt32(bins[off + 3]! ^ q3) +
            popcnt32(bins[off + 4]! ^ q4) +
            popcnt32(bins[off + 5]! ^ q5) +
            popcnt32(bins[off + 6]! ^ q6) +
            popcnt32(bins[off + 7]! ^ q7) +
            popcnt32(bins[off + 8]! ^ q8) +
            popcnt32(bins[off + 9]! ^ q9) +
            popcnt32(bins[off + 10]! ^ q10) +
            popcnt32(bins[off + 11]! ^ q11) +
            popcnt32(bins[off + 12]! ^ q12) +
            popcnt32(bins[off + 13]! ^ q13) +
            popcnt32(bins[off + 14]! ^ q14) +
            popcnt32(bins[off + 15]! ^ q15) +
            popcnt32(bins[off + 16]! ^ q16) +
            popcnt32(bins[off + 17]! ^ q17) +
            popcnt32(bins[off + 18]! ^ q18) +
            popcnt32(bins[off + 19]! ^ q19) +
            popcnt32(bins[off + 20]! ^ q20) +
            popcnt32(bins[off + 21]! ^ q21) +
            popcnt32(bins[off + 22]! ^ q22) +
            popcnt32(bins[off + 23]! ^ q23);
          if (heap.length < cap || d < heap[0]!.dist) {
            pushBestDist(heap, cap, rowids[i]!, d);
          }
        }
      } else {
        for (let i = 0, off = 0; i < n; i += 1, off += words) {
          let d = 0;
          for (let w = 0; w < words; w += 1) d += popcnt32(bins[off + w]! ^ q[w]!);
          if (heap.length < cap || d < heap[0]!.dist) {
            pushBestDist(heap, cap, rowids[i]!, d);
          }
        }
      }
      lastBlockId = Number(row.block_id);
    }

    if (rows.length < BLOCK_PAGE_LIMIT) break;
    await yieldTurn();
  }

  heap.sort((a, b) => a.dist - b.dist || a.rowid - b.rowid);
  return { rowids: heap.map((h) => h.rowid), aborted };
}
