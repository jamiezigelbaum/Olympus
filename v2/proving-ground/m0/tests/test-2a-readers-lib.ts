/**
 * Shared index layout and scan kernels for Test 2a-readers (main thread and reader workers).
 *
 * Every in-process arm stores its rows in chunks of at most M0_2AR_CHUNK_BYTES (default 1 GiB),
 * as SharedArrayBuffers (one copy for every reader) or plain ArrayBuffers (a private copy per
 * reader). Rows are sized for `capacity` = vector count + freshness headroom, and a reader scans
 * only rows below the shared length counter it is given.
 */
import { openSync, readSync } from 'node:fs';

export const TOP_K = 20;
export const RESCORE_K = 200;

export const INPROC_ARMS = [
  'engine_f32',
  'engine_f32_mmap',
  'engine_int8',
  'engine_binary_rescore',
  'engine_mrl256_rescore',
] as const;
export type InprocArm = (typeof INPROC_ARMS)[number];

// Control words in the shared Int32Array every reader gets.
export const C_LEN = 0; // rows visible to readers
export const C_GEN = 1; // freshness trial generation
export const C_TARGET = 2; // id the current trial appends
export const C_STOP = 3;
export const CTRL_WORDS = 4;

const MAX_CHUNK_BYTES = Math.min(2 ** 30, Number(process.env.M0_2AR_CHUNK_BYTES ?? 2 ** 30));

export function rowWidth(arm: InprocArm, dim: number): number {
  if (arm === 'engine_binary_rescore') return Math.ceil(dim / 8);
  if (arm === 'engine_mrl256_rescore') return Math.min(256, dim);
  return dim;
}

function bytesPerElem(arm: InprocArm): number {
  return arm === 'engine_f32' || arm === 'engine_f32_mmap' ? 4 : 1;
}

function hasScales(arm: InprocArm): boolean {
  return arm === 'engine_int8' || arm === 'engine_mrl256_rescore';
}

/** Bytes of one index copy (rows plus per-row scales); the mmap arm maps the vector file instead. */
export function indexBytes(arm: InprocArm, dim: number, rows: number): number {
  return rows * rowWidth(arm, dim) * bytesPerElem(arm) + (hasScales(arm) ? rows * 4 : 0);
}

/** Plain-data description of an index's buffers, postable to a worker (SABs are shared, not copied). */
export interface IndexBuffers {
  arm: InprocArm;
  dim: number;
  capacity: number;
  rowsPerChunk: number;
  chunks: ArrayBufferLike[];
  scales: ArrayBufferLike | null;
}

export function allocIndex(arm: InprocArm, dim: number, capacity: number, shared: boolean): IndexBuffers {
  const rowBytes = rowWidth(arm, dim) * bytesPerElem(arm);
  const rowsPerChunk = Math.max(1, Math.floor(MAX_CHUNK_BYTES / rowBytes));
  const mk = (n: number): ArrayBufferLike => (shared ? new SharedArrayBuffer(n) : new ArrayBuffer(n));
  const chunks: ArrayBufferLike[] = [];
  for (let start = 0; start < capacity; start += rowsPerChunk) {
    chunks.push(mk(Math.min(rowsPerChunk, capacity - start) * rowBytes));
  }
  return { arm, dim, capacity, rowsPerChunk, chunks, scales: hasScales(arm) ? mk(capacity * 4) : null };
}

/** Typed views over IndexBuffers. */
export class IndexViews {
  readonly arm: InprocArm;
  readonly dim: number;
  readonly width: number;
  readonly rowsPerChunk: number;
  readonly f32: Float32Array[] = [];
  readonly i8: Int8Array[] = [];
  readonly u8: Uint8Array[] = [];
  readonly scales: Float32Array | null;

  constructor(b: IndexBuffers) {
    this.arm = b.arm;
    this.dim = b.dim;
    this.width = rowWidth(b.arm, b.dim);
    this.rowsPerChunk = b.rowsPerChunk;
    for (const c of b.chunks) {
      if (b.arm === 'engine_f32') this.f32.push(new Float32Array(c));
      else if (b.arm === 'engine_binary_rescore') this.u8.push(new Uint8Array(c));
      else this.i8.push(new Int8Array(c));
    }
    this.scales = b.scales ? new Float32Array(b.scales) : null;
  }

  /** Encodes one float32 row (src[off .. off+dim)) into row `id`. */
  encode(id: number, src: Float32Array, off: number): void {
    const dim = this.dim;
    const c = Math.floor(id / this.rowsPerChunk);
    const dst = (id - c * this.rowsPerChunk) * this.width;
    if (this.arm === 'engine_f32') {
      this.f32[c]!.set(src.subarray(off, off + dim), dst);
    } else if (this.arm === 'engine_int8') {
      let maxAbs = 0;
      for (let d = 0; d < dim; d++) {
        const a = Math.abs(src[off + d]!);
        if (a > maxAbs) maxAbs = a;
      }
      this.scales![id] = maxAbs > 0 ? maxAbs / 127 : 1;
      const inv = maxAbs > 0 ? 127 / maxAbs : 0;
      const data = this.i8[c]!;
      for (let d = 0; d < dim; d++) data[dst + d] = Math.round(src[off + d]! * inv);
    } else if (this.arm === 'engine_binary_rescore') {
      const data = this.u8[c]!;
      data.fill(0, dst, dst + this.width);
      for (let d = 0; d < dim; d++) if (src[off + d]! >= 0) data[dst + (d >>> 3)]! |= 1 << (d & 7);
    } else {
      const m = this.width;
      let normSq = 0;
      for (let d = 0; d < m; d++) normSq += src[off + d]! * src[off + d]!;
      const norm = Math.sqrt(normSq) || 1;
      let maxAbs = 0;
      for (let d = 0; d < m; d++) {
        const a = Math.abs(src[off + d]! / norm);
        if (a > maxAbs) maxAbs = a;
      }
      this.scales![id] = maxAbs > 0 ? maxAbs / 127 : 1;
      const inv = maxAbs > 0 ? 127 / (maxAbs * norm) : 0;
      const data = this.i8[c]!;
      for (let d = 0; d < m; d++) data[dst + d] = Math.round(src[off + d]! * inv);
    }
  }

  /** Fills rows [0, count) from the flat float32 vector file. */
  loadFromFile(f32File: string, count: number): void {
    const dim = this.dim;
    const fd = openSync(f32File, 'r');
    const chunkRows = 4096;
    const buf = Buffer.allocUnsafe(chunkRows * dim * 4);
    for (let start = 0; start < count; start += chunkRows) {
      const n = Math.min(chunkRows, count - start);
      readSync(fd, buf, 0, n * dim * 4, start * dim * 4);
      const f32 = new Float32Array(buf.buffer, buf.byteOffset, n * dim);
      for (let i = 0; i < n; i++) this.encode(start + i, f32, i * dim);
    }
  }
}

/** Insert into a fixed-size descending top-K. */
export function pushTopK(ids: Int32Array, scores: Float32Array, lenRef: { len: number }, k: number, id: number, score: number): void {
  const len = lenRef.len;
  if (len === k && score <= scores[k - 1]!) return;
  let pos = len < k ? len : k - 1;
  while (pos > 0 && scores[pos - 1]! < score) {
    if (pos < k) {
      scores[pos] = scores[pos - 1]!;
      ids[pos] = ids[pos - 1]!;
    }
    pos--;
  }
  scores[pos] = score;
  ids[pos] = id;
  if (len < k) lenRef.len = len + 1;
}

const POPCNT = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let x = i;
  let c = 0;
  while (x) {
    c += x & 1;
    x >>>= 1;
  }
  POPCNT[i] = c;
}

export interface TopK {
  ids: Int32Array;
  len: number;
}

/**
 * One reader's search over rows [0, n). Rescore arms read float32 rows from the vector file
 * (one fd per reader), as in Test 2a. The mmap arm scans a Float32Array over Bun.mmap of the file.
 */
export class Searcher {
  private readonly fd: number;
  private readonly scratch: Buffer;
  private readonly qBin: Uint8Array;

  constructor(
    private readonly arm: InprocArm,
    private readonly dim: number,
    private readonly views: IndexViews | null,
    private readonly mapped: Float32Array | null,
    f32File: string,
  ) {
    this.fd = openSync(f32File, 'r');
    this.scratch = Buffer.allocUnsafe(dim * 4);
    this.qBin = new Uint8Array(Math.ceil(dim / 8));
  }

  search(q: Float32Array, n: number): TopK {
    if (this.arm === 'engine_f32_mmap') return this.flatF32(q, n);
    if (this.arm === 'engine_f32') return this.chunkedF32(q, n);
    if (this.arm === 'engine_int8') return this.int8(q, n);
    if (this.arm === 'engine_binary_rescore') return this.binary(q, n);
    return this.mrl(q, n);
  }

  private flatF32(q: Float32Array, n: number): TopK {
    const dim = this.dim;
    const data = this.mapped!;
    const ids = new Int32Array(TOP_K);
    const scores = new Float32Array(TOP_K);
    const lenRef = { len: 0 };
    for (let i = 0; i < n; i++) {
      const base = i * dim;
      let dot = 0;
      for (let d = 0; d < dim; d++) dot += q[d]! * data[base + d]!;
      pushTopK(ids, scores, lenRef, TOP_K, i, dot);
    }
    return { ids, len: lenRef.len };
  }

  private chunkedF32(q: Float32Array, n: number): TopK {
    const v = this.views!;
    const dim = this.dim;
    const ids = new Int32Array(TOP_K);
    const scores = new Float32Array(TOP_K);
    const lenRef = { len: 0 };
    for (let c = 0; c < v.f32.length; c++) {
      const data = v.f32[c]!;
      const startId = c * v.rowsPerChunk;
      const rows = Math.min(data.length / dim, n - startId);
      for (let j = 0; j < rows; j++) {
        const base = j * dim;
        let dot = 0;
        for (let d = 0; d < dim; d++) dot += q[d]! * data[base + d]!;
        pushTopK(ids, scores, lenRef, TOP_K, startId + j, dot);
      }
    }
    return { ids, len: lenRef.len };
  }

  private int8(q: Float32Array, n: number): TopK {
    const v = this.views!;
    const dim = this.dim;
    const scales = v.scales!;
    const ids = new Int32Array(TOP_K);
    const scores = new Float32Array(TOP_K);
    const lenRef = { len: 0 };
    for (let c = 0; c < v.i8.length; c++) {
      const data = v.i8[c]!;
      const startId = c * v.rowsPerChunk;
      const rows = Math.min(data.length / dim, n - startId);
      for (let j = 0; j < rows; j++) {
        const base = j * dim;
        let dot = 0;
        for (let d = 0; d < dim; d++) dot += q[d]! * data[base + d]!;
        pushTopK(ids, scores, lenRef, TOP_K, startId + j, dot * scales[startId + j]!);
      }
    }
    return { ids, len: lenRef.len };
  }

  private binary(q: Float32Array, n: number): TopK {
    const v = this.views!;
    const bpv = v.width;
    const qBin = this.qBin;
    qBin.fill(0);
    for (let d = 0; d < this.dim; d++) if (q[d]! >= 0) qBin[d >>> 3]! |= 1 << (d & 7);
    const cand = new Int32Array(RESCORE_K);
    const candScores = new Float32Array(RESCORE_K);
    const lenRef = { len: 0 };
    for (let c = 0; c < v.u8.length; c++) {
      const data = v.u8[c]!;
      const startId = c * v.rowsPerChunk;
      const rows = Math.min(data.length / bpv, n - startId);
      for (let j = 0; j < rows; j++) {
        const base = j * bpv;
        let ham = 0;
        for (let b = 0; b < bpv; b++) ham += POPCNT[qBin[b]! ^ data[base + b]!]!;
        pushTopK(cand, candScores, lenRef, RESCORE_K, startId + j, this.dim - ham);
      }
    }
    return this.rescore(q, cand, lenRef.len);
  }

  private mrl(q: Float32Array, n: number): TopK {
    const v = this.views!;
    const m = v.width;
    const scales = v.scales!;
    let normSq = 0;
    for (let d = 0; d < m; d++) normSq += q[d]! * q[d]!;
    const inv = normSq > 0 ? 1 / Math.sqrt(normSq) : 1;
    const q256 = new Float32Array(m);
    for (let d = 0; d < m; d++) q256[d] = q[d]! * inv;
    const cand = new Int32Array(RESCORE_K);
    const candScores = new Float32Array(RESCORE_K);
    const lenRef = { len: 0 };
    for (let c = 0; c < v.i8.length; c++) {
      const data = v.i8[c]!;
      const startId = c * v.rowsPerChunk;
      const rows = Math.min(data.length / m, n - startId);
      for (let j = 0; j < rows; j++) {
        const base = j * m;
        let dot = 0;
        for (let d = 0; d < m; d++) dot += q256[d]! * data[base + d]!;
        pushTopK(cand, candScores, lenRef, RESCORE_K, startId + j, dot * scales[startId + j]!);
      }
    }
    return this.rescore(q, cand, lenRef.len);
  }

  private rescore(q: Float32Array, cand: Int32Array, candLen: number): TopK {
    const dim = this.dim;
    const rowBytes = dim * 4;
    const ids = new Int32Array(TOP_K);
    const scores = new Float32Array(TOP_K);
    const lenRef = { len: 0 };
    for (let c = 0; c < candLen; c++) {
      const id = cand[c]!;
      readSync(this.fd, this.scratch, 0, rowBytes, id * rowBytes);
      const vec = new Float32Array(this.scratch.buffer, this.scratch.byteOffset, dim);
      let dot = 0;
      for (let d = 0; d < dim; d++) dot += q[d]! * vec[d]!;
      pushTopK(ids, scores, lenRef, TOP_K, id, dot);
    }
    return { ids, len: lenRef.len };
  }
}

export function containsId(r: TopK | number[], id: number): boolean {
  if (Array.isArray(r)) return r.includes(id);
  for (let i = 0; i < r.len; i++) if (r.ids[i] === id) return true;
  return false;
}

/** Absolute wall time in ms with sub-ms precision, comparable across threads of one process. */
export function wallMs(): number {
  return performance.timeOrigin + performance.now();
}
