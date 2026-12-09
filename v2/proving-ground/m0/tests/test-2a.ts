/**
 * M0 Test 2a: Vector search on stored vectors (1x and 3x).
 *
 * Truth: exact float32 cosine scan over the filtered subset (top-20).
 * Competing arms:
 *   - engine_f32            (exact full-size float32 scan)
 *   - engine_int8           (768-dim 8-bit scalar-quantized 1-pass scan)
 *   - engine_binary_rescore (1-bit Hamming/popcnt first pass + float32 rescore)
 *   - engine_mrl256_rescore (256-dim int8 first pass + float32 rescore)
 *   - sqlite_vec_filtered   (sqlite-vec vec0 metadata-filtered scan via Node)
 *   - pgvector_exact        (Postgres 17 + pgvector exact scan, if M0_PG_URL set)
 *   - pgvector_hnsw         (Postgres 17 + pgvector HNSW index scan, if M0_PG_URL set)
 *   - pgvector_hnsw_iterative (Postgres 17 + pgvector HNSW iterative scan, if supported)
 *
 * Filters: 0.1%, 1%, 10%, 100%. 200 stored vectors as queries.
 * Designed to stream float32 vectors from a temporary flat binary file so
 * 3x real archive (~4.14M vectors = 12.7 GB float32) never OOMs a 15 GB laptop.
 */
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { freemem, tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import {
  detectArch,
  detectDataMode,
  detectPlatform,
  localLog,
  makeError,
  writeValidatedResult,
  type ErrorCode,
  type SafeError,
} from '../lib/result-writer.ts';
import { SeededRng } from '../lib/rng.ts';
import {
  currentRssMb,
  decodeFloat32Vector,
  l2Normalize,
  mean,
  minVal,
  nowMs,
  peakRssMb,
  percentile,
  round,
} from '../lib/stats.ts';
import { discoverAllStoreFiles } from '../lib/v1-discover.ts';
import { openV1ReadOnly, tableExists } from '../lib/v1-sql.ts';

const TOP_K = 20;
const RESCORE_K = Number(process.env.M0_2A_RESCORE_K ?? '200');
const FILTERS = ['0.1pct', '1pct', '10pct', '100pct'] as const;
type FilterName = (typeof FILTERS)[number];

const POPCNT_BYTE = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let x = i;
  let c = 0;
  while (x) {
    c += x & 1;
    x >>>= 1;
  }
  POPCNT_BYTE[i] = c;
}

function matchesFilter(bucket: number, filter: FilterName): boolean {
  if (filter === '0.1pct') return bucket === 0;
  if (filter === '1pct') return bucket < 10;
  if (filter === '10pct') return bucket < 100;
  return true;
}

/** Insert into a fixed-size descending top-K array (K <= 400). */
function pushTopK(
  ids: Int32Array,
  scores: Float32Array,
  lenRef: { len: number },
  k: number,
  id: number,
  score: number,
): void {
  let len = lenRef.len;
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

interface ScaleCorpus {
  scale: '1x' | '3x';
  count: number;
  dim: number;
  f32File: string;
  bucketsFile: string;
  buckets: Uint16Array;
  filterCounts: Record<FilterName, number>;
}

/**
 * Streams real v1 vectors into a flat normalized float32 binary file (1x),
 * and optionally creates a 3x file with 2 made-up perturbed neighbors per real vector.
 */
function buildCorpusFiles(
  dataDir: string,
  workDir: string,
  rng: SeededRng,
  outDir: string,
  errors: SafeError[],
  build3x: boolean,
): { base: ScaleCorpus; scaled3x: ScaleCorpus | null } {
  const f32Path1x = join(workDir, 'vectors-1x.f32');
  const fd1x = openSync(f32Path1x, 'w');
  let dim = 0;
  let count1x = 0;
  const maxBase = Number(process.env.M0_2A_MAX_VECTORS ?? '0'); // 0 = all

  for (const sf of discoverAllStoreFiles(dataDir)) {
    if (maxBase > 0 && count1x >= maxBase) break;
    try {
      const db = openV1ReadOnly(sf.dbPath);
      try {
        if (!tableExists(db, 'chunk_embeddings')) continue;
        const stmt = db.query(`SELECT embedding FROM chunk_embeddings`);
        for (const row of stmt.iterate() as Iterable<{ embedding: Uint8Array }>) {
          if (!row.embedding || row.embedding.byteLength < 16) continue;
          const vec = decodeFloat32Vector(row.embedding);
          if (dim === 0) dim = vec.length;
          if (vec.length !== dim) continue;
          const norm = l2Normalize(vec);
          writeSync(fd1x, Buffer.from(norm.buffer, norm.byteOffset, norm.byteLength));
          count1x++;
          if (maxBase > 0 && count1x >= maxBase) break;
        }
      } finally {
        db.close();
      }
    } catch (err) {
      localLog(outDir, '2a', `vector read error (${sf.source}): ${String(err)}`);
      errors.push(makeError('sqlite_query_failed', 'tests/test-2a.ts', 120));
    }
  }
  closeSync(fd1x);

  if (dim === 0) dim = 768;

  // Deterministic uniform bucket assignment in [0, 999]
  const buckets1x = new Uint16Array(count1x);
  const fc1x: Record<FilterName, number> = { '0.1pct': 0, '1pct': 0, '10pct': 0, '100pct': count1x };
  for (let i = 0; i < count1x; i++) {
    const b = i % 1000;
    buckets1x[i] = b;
    if (b === 0) fc1x['0.1pct']++;
    if (b < 10) fc1x['1pct']++;
    if (b < 100) fc1x['10pct']++;
  }
  const bucketsFile1x = join(workDir, 'buckets-1x.u16');
  writeFileSync(bucketsFile1x, Buffer.from(buckets1x.buffer));

  const base: ScaleCorpus = { scale: '1x', count: count1x, dim, f32File: f32Path1x, bucketsFile: bucketsFile1x, buckets: buckets1x, filterCounts: fc1x };
  if (!build3x) return { base, scaled3x: null };

  // Build 3x file: original + 2 perturbed made-up neighbors per vector
  const f32Path3x = join(workDir, 'vectors-3x.f32');
  const fdRead = openSync(f32Path1x, 'r');
  const fd3x = openSync(f32Path3x, 'w');
  const rowBytes = dim * 4;
  const chunkRows = 2048;
  const inBuf = Buffer.allocUnsafe(chunkRows * rowBytes);
  const outBuf = Buffer.allocUnsafe(chunkRows * 3 * rowBytes);
  const tmpVec = new Float32Array(dim);

  let copied = 0;
  while (copied < count1x) {
    const n = Math.min(chunkRows, count1x - copied);
    readSync(fdRead, inBuf, 0, n * rowBytes, copied * rowBytes);
    const inF32 = new Float32Array(inBuf.buffer, inBuf.byteOffset, n * dim);
    const outF32 = new Float32Array(outBuf.buffer, outBuf.byteOffset, n * 3 * dim);
    for (let i = 0; i < n; i++) {
      const srcOff = i * dim;
      const dstBase = i * 3 * dim;
      // Copy 0: exact real vector
      outF32.set(inF32.subarray(srcOff, srcOff + dim), dstBase);
      // Copies 1 & 2: perturbed neighbors
      for (let copy = 1; copy <= 2; copy++) {
        let normSq = 0;
        for (let d = 0; d < dim; d++) {
          const val = inF32[srcOff + d]! + 0.14 * rng.gaussian();
          tmpVec[d] = val;
          normSq += val * val;
        }
        const inv = normSq > 0 ? 1 / Math.sqrt(normSq) : 1;
        const dst = dstBase + copy * dim;
        for (let d = 0; d < dim; d++) outF32[dst + d] = tmpVec[d]! * inv;
      }
    }
    writeSync(fd3x, outBuf.subarray(0, n * 3 * rowBytes));
    copied += n;
  }
  closeSync(fdRead);
  closeSync(fd3x);

  const count3x = count1x * 3;
  const buckets3x = new Uint16Array(count3x);
  const fc3x: Record<FilterName, number> = { '0.1pct': 0, '1pct': 0, '10pct': 0, '100pct': count3x };
  for (let i = 0; i < count3x; i++) {
    const b = i % 1000;
    buckets3x[i] = b;
    if (b === 0) fc3x['0.1pct']++;
    if (b < 10) fc3x['1pct']++;
    if (b < 100) fc3x['10pct']++;
  }
  const bucketsFile3x = join(workDir, 'buckets-3x.u16');
  writeFileSync(bucketsFile3x, Buffer.from(buckets3x.buffer));

  return {
    base,
    scaled3x: { scale: '3x', count: count3x, dim, f32File: f32Path3x, bucketsFile: bucketsFile3x, buckets: buckets3x, filterCounts: fc3x },
  };
}

function readSingleF32(fd: number, id: number, dim: number, scratch: Buffer): Float32Array {
  const rowBytes = dim * 4;
  readSync(fd, scratch, 0, rowBytes, id * rowBytes);
  return new Float32Array(scratch.buffer, scratch.byteOffset, dim);
}

type ArmName =
  | 'engine_f32'
  | 'engine_int8'
  | 'engine_binary_rescore'
  | 'engine_mrl256_rescore'
  | 'sqlite_vec_filtered'
  | 'pgvector_exact'
  | 'pgvector_hnsw'
  | 'pgvector_hnsw_iterative';

interface ArmMetricRow {
  scale: '1x' | '3x';
  arm: ArmName;
  filter: FilterName;
  status: 'ok' | 'not_available' | 'skipped' | 'failed' | 'does_not_fit';
  reason_code: ErrorCode;
  candidate_count: number;
  query_count: number;
  recall_at_20_mean: number | null;
  recall_at_20_min: number | null;
  p50_ms: number | null;
  p95_ms: number | null;
  p99_ms: number | null;
  rss_mb: number | null;
  index_bytes: number | null;
  needed_gb?: number | null;
}

/** Called with each arm's four filter rows as soon as that arm finishes. */
type Emit = (rows: ArmMetricRow[]) => void;

// ---------------------------------------------------------------------------
// Memory: no typed array may exceed 2^31 elements (JS engine limit), and an arm
// whose estimated need exceeds available RAM minus a margin is recorded as
// does_not_fit instead of being run into swap (which measures the harness).
// ---------------------------------------------------------------------------

// Well under the 2^31 element limit; M0_2A_CHUNK_ELEMS only shrinks it, to prove multi-chunk scans on small data.
const MAX_CHUNK_ELEMS = Math.min(2 ** 30, Number(process.env.M0_2A_CHUNK_ELEMS ?? 2 ** 30));
const GB = 1024 ** 3;
const MEM_MARGIN_BYTES = Number(process.env.M0_2A_MEM_MARGIN_GB ?? '1.5') * GB;

interface Chunked<T> {
  chunks: T[];
  rowsPerChunk: number;
}

function allocChunked<T>(ctor: new (n: number) => T, count: number, width: number): Chunked<T> {
  const rowsPerChunk = Math.max(1, Math.floor(MAX_CHUNK_ELEMS / width));
  const chunks: T[] = [];
  for (let start = 0; start < count; start += rowsPerChunk) {
    chunks.push(new ctor(Math.min(rowsPerChunk, count - start) * width));
  }
  return { chunks, rowsPerChunk };
}

/** Bytes the OS can give this process without swapping (Linux MemAvailable; else free memory). */
function availableBytes(): number {
  try {
    const m = /MemAvailable:\s+(\d+)\s+kB/.exec(readFileSync('/proc/meminfo', 'utf8'));
    if (m) return Number(m[1]) * 1024;
  } catch {}
  return freemem();
}

const PG_CLIENT_BYTES = 1 * GB; // client-side batches + server working memory outside shared buffers
const SQLITE_VEC_BYTES = 0.5 * GB; // node child: page cache, statement buffers, query payload

function armNeedBytes(arm: ArmName, count: number, dim: number): number {
  const chunkBuf = 8192 * dim * 4;
  switch (arm) {
    case 'engine_f32':
      return count * dim * 4 <= 600 * 1024 * 1024 ? count * dim * 4 : chunkBuf;
    case 'engine_int8':
      return count * dim + count * 4 + chunkBuf;
    case 'engine_binary_rescore':
      return count * Math.ceil(dim / 8) + chunkBuf;
    case 'engine_mrl256_rescore':
      return count * Math.min(256, dim) + count * 4 + chunkBuf;
    case 'sqlite_vec_filtered':
      return SQLITE_VEC_BYTES;
    default:
      return PG_CLIENT_BYTES;
  }
}

function rowsFor(
  corpus: ScaleCorpus,
  arm: ArmName,
  status: ArmMetricRow['status'],
  reason: ErrorCode,
  neededGb: number | null = null,
): ArmMetricRow[] {
  return FILTERS.map((filter) => ({
    scale: corpus.scale,
    arm,
    filter,
    status,
    reason_code: reason,
    candidate_count: corpus.filterCounts[filter],
    query_count: 0,
    recall_at_20_mean: null,
    recall_at_20_min: null,
    p50_ms: null,
    p95_ms: null,
    p99_ms: null,
    rss_mb: null,
    index_bytes: null,
    ...(neededGb !== null ? { needed_gb: neededGb } : {}),
  }));
}

/** True if the arm fits; otherwise emits its does_not_fit rows and returns false. */
function fits(corpus: ScaleCorpus, arm: ArmName, emit: Emit, outDir: string): boolean {
  const need = armNeedBytes(arm, corpus.count, corpus.dim);
  const avail = availableBytes();
  if (need <= avail - MEM_MARGIN_BYTES) return true;
  localLog(outDir, '2a', `${corpus.scale} ${arm}: needs ${round(need / GB, 2)} GB, available ${round(avail / GB, 2)} GB, margin ${round(MEM_MARGIN_BYTES / GB, 2)} GB: not run`);
  emit(rowsFor(corpus, arm, 'does_not_fit', 'insufficient_memory', round(need / GB, 2)));
  return false;
}

async function runPgVectorArms(
  corpus: ScaleCorpus,
  queries: Float32Array[],
  truthByFilter: Record<FilterName, Set<number>[]>,
  outDir: string,
  emit: Emit,
): Promise<void> {
  const pgArms = ['pgvector_exact', 'pgvector_hnsw', 'pgvector_hnsw_iterative'] as const;
  const pgUrl = process.env.M0_PG_URL?.trim();
  if (!pgUrl) {
    for (const arm of pgArms) emit(rowsFor(corpus, arm, 'not_available', 'postgres_unavailable'));
    return;
  }
  if (!fits(corpus, 'pgvector_exact', () => {}, outDir)) {
    const need = round(armNeedBytes('pgvector_exact', corpus.count, corpus.dim) / GB, 2);
    for (const arm of pgArms) emit(rowsFor(corpus, arm, 'does_not_fit', 'insufficient_memory', need));
    return;
  }

  const done = new Set<string>();
  const client = new pg.Client({ connectionString: pgUrl });
  const tbl = `m0_vec_${corpus.scale}_${process.pid}`;
  try {
    await client.connect();
    await client.query('CREATE EXTENSION IF NOT EXISTS vector');
    await client.query(`DROP TABLE IF EXISTS ${tbl}`);
    await client.query(`CREATE TABLE ${tbl} (id INTEGER PRIMARY KEY, bucket SMALLINT NOT NULL, embedding vector(${corpus.dim}) NOT NULL)`);

    const fd = openSync(corpus.f32File, 'r');
    const rowBytes = corpus.dim * 4;
    const batchSize = 500;
    const buf = Buffer.allocUnsafe(batchSize * rowBytes);
    for (let start = 0; start < corpus.count; start += batchSize) {
      const n = Math.min(batchSize, corpus.count - start);
      readSync(fd, buf, 0, n * rowBytes, start * rowBytes);
      const f32 = new Float32Array(buf.buffer, buf.byteOffset, n * corpus.dim);
      const values: string[] = [];
      for (let i = 0; i < n; i++) {
        const id = start + i;
        const vecStr = `[${Array.from(f32.subarray(i * corpus.dim, (i + 1) * corpus.dim)).map((x) => x.toFixed(6)).join(',')}]`;
        values.push(`(${id},${corpus.buckets[id]},'${vecStr}')`);
      }
      await client.query(`INSERT INTO ${tbl} (id, bucket, embedding) VALUES ${values.join(',')}`);
    }
    closeSync(fd);
    await client.query(`CREATE INDEX ${tbl}_bucket_idx ON ${tbl}(bucket)`);
    await client.query(`ANALYZE ${tbl}`);

    const filterWhere: Record<FilterName, string> = {
      '0.1pct': 'WHERE bucket = 0',
      '1pct': 'WHERE bucket < 10',
      '10pct': 'WHERE bucket < 100',
      '100pct': '',
    };

    const runQueryPass = async (arm: (typeof pgArms)[number], setupSql: string[]) => {
      for (const sql of setupSql) await client.query(sql);
      const szRes = await client.query(`SELECT pg_total_relation_size('${tbl}') AS sz`);
      const indexBytes = Number(szRes.rows[0]?.sz ?? 0);
      const rows: ArmMetricRow[] = [];
      for (const filter of FILTERS) {
        const times: number[] = [];
        const recalls: number[] = [];
        const sql = `SELECT id FROM ${tbl} ${filterWhere[filter]} ORDER BY embedding <=> $1::vector LIMIT ${TOP_K}`;
        for (let qi = 0; qi < queries.length; qi++) {
          const qStr = `[${Array.from(queries[qi]!).map((x) => x.toFixed(6)).join(',')}]`;
          const t0 = nowMs();
          const res = await client.query(sql, [qStr]);
          times.push(nowMs() - t0);
          const truth = truthByFilter[filter][qi]!;
          const denom = Math.max(1, Math.min(TOP_K, truth.size));
          let hits = 0;
          for (const row of res.rows) if (truth.has(Number(row.id))) hits++;
          recalls.push(hits / denom);
        }
        rows.push({
          scale: corpus.scale,
          arm,
          filter,
          status: 'ok',
          reason_code: 'none',
          candidate_count: corpus.filterCounts[filter],
          query_count: queries.length,
          recall_at_20_mean: mean(recalls),
          recall_at_20_min: minVal(recalls),
          p50_ms: percentile(times, 50),
          p95_ms: percentile(times, 95),
          p99_ms: percentile(times, 99),
          rss_mb: currentRssMb(),
          index_bytes: indexBytes,
        });
      }
      done.add(arm);
      emit(rows);
    };

    // 1. Exact sequential scan
    await runQueryPass('pgvector_exact', ['SET enable_indexscan = off', 'SET enable_bitmapscan = off']);
    // 2. HNSW index (default non-iterative)
    await client.query(`SET enable_indexscan = on; SET enable_bitmapscan = on;`);
    await client.query(`CREATE INDEX ${tbl}_hnsw_idx ON ${tbl} USING hnsw (embedding vector_cosine_ops)`);
    await client.query(`ANALYZE ${tbl}`);
    await runQueryPass('pgvector_hnsw', ['SET hnsw.ef_search = 100']);
    // 3. HNSW with iterative_scan if pgvector >= 0.8
    try {
      await runQueryPass('pgvector_hnsw_iterative', ["SET hnsw.iterative_scan = 'relaxed_order'", 'SET hnsw.ef_search = 100']);
    } catch {
      done.add('pgvector_hnsw_iterative');
      emit(rowsFor(corpus, 'pgvector_hnsw_iterative', 'not_available', 'extension_load_failed'));
    }

    await client.query(`DROP TABLE IF EXISTS ${tbl}`);
    await client.end();
  } catch (err) {
    localLog(outDir, '2a', `pgvector error (${corpus.scale}): ${String(err)}`);
    try { await client.query(`DROP TABLE IF EXISTS ${tbl}`); } catch {}
    try { await client.end(); } catch {}
    for (const arm of pgArms) if (!done.has(arm)) emit(rowsFor(corpus, arm, 'not_available', 'postgres_unavailable'));
  }
}

function recallOf(truth: Set<number>, ids: ArrayLike<number>, len: number): number {
  const denom = Math.max(1, Math.min(TOP_K, truth.size));
  let hits = 0;
  for (let j = 0; j < len; j++) if (truth.has(ids[j]!)) hits++;
  return hits / denom;
}

function okRow(
  corpus: ScaleCorpus,
  arm: ArmName,
  filter: FilterName,
  times: number[],
  recalls: number[],
  rss: number,
  indexBytes: number,
): ArmMetricRow {
  return {
    scale: corpus.scale,
    arm,
    filter,
    status: 'ok',
    reason_code: 'none',
    candidate_count: corpus.filterCounts[filter],
    query_count: times.length,
    recall_at_20_mean: mean(recalls),
    recall_at_20_min: minVal(recalls),
    p50_ms: percentile(times, 50),
    p95_ms: percentile(times, 95),
    p99_ms: percentile(times, 99),
    rss_mb: rss,
    index_bytes: indexBytes,
  };
}

/**
 * Streams the float32 file in row chunks and calls fn(globalId, chunkView, rowOffsetInView)
 * for every row — the encoders for the compact arms.
 */
function forEachRow(fd: number, count: number, dim: number, fn: (id: number, view: Float32Array, off: number) => void): void {
  const chunkRows = 4096;
  const buf = Buffer.allocUnsafe(chunkRows * dim * 4);
  for (let start = 0; start < count; start += chunkRows) {
    const n = Math.min(chunkRows, count - start);
    readSync(fd, buf, 0, n * dim * 4, start * dim * 4);
    const f32 = new Float32Array(buf.buffer, buf.byteOffset, n * dim);
    for (let i = 0; i < n; i++) fn(start + i, f32, i * dim);
  }
}

async function evaluateScale(
  corpus: ScaleCorpus,
  queryIndices: number[],
  outDir: string,
  emit: Emit,
  opts: { inproc: boolean; pg: boolean },
): Promise<void> {
  const { count, dim, f32File, buckets } = corpus;
  if (count === 0) return;

  const fd = openSync(f32File, 'r');
  const rowScratch = Buffer.allocUnsafe(dim * 4);
  const queries: Float32Array[] = queryIndices.map((idx) => new Float32Array(readSingleF32(fd, idx, dim, rowScratch)));
  const qCount = queries.length;

  // --- Arm 1: engine_f32 (exact scan + ground truth). Always computed: every other arm's
  // recall is measured against it. Streams from the file when it does not fit 600 MB.
  const inRamF32 = count * dim * 4 <= 600 * 1024 * 1024;
  let fullF32: Float32Array | null = null;
  if (inRamF32) {
    fullF32 = new Float32Array(count * dim);
    const buf = Buffer.from(fullF32.buffer);
    let off = 0;
    while (off < buf.byteLength) {
      const n = readSync(fd, buf, off, Math.min(64 * 1024 * 1024, buf.byteLength - off), off);
      if (n <= 0) break;
      off += n;
    }
  }

  const truthByFilter: Record<FilterName, Set<number>[]> = { '0.1pct': [], '1pct': [], '10pct': [], '100pct': [] };
  const truthArraysByFilter: Record<FilterName, number[][]> = { '0.1pct': [], '1pct': [], '10pct': [], '100pct': [] };
  const f32Rows: ArmMetricRow[] = [];

  for (const filter of FILTERS) {
    const times: number[] = [];
    const rssBefore = currentRssMb();
    if (fullF32) {
      for (let qi = 0; qi < qCount; qi++) {
        const q = queries[qi]!;
        const topIds = new Int32Array(TOP_K);
        const topScores = new Float32Array(TOP_K);
        const lenRef = { len: 0 };
        const t0 = nowMs();
        for (let i = 0; i < count; i++) {
          if (!matchesFilter(buckets[i]!, filter)) continue;
          const base = i * dim;
          let dot = 0;
          for (let d = 0; d < dim; d++) dot += q[d]! * fullF32[base + d]!;
          pushTopK(topIds, topScores, lenRef, TOP_K, i, dot);
        }
        times.push(nowMs() - t0);
        const arr = Array.from(topIds.subarray(0, lenRef.len));
        truthArraysByFilter[filter].push(arr);
        truthByFilter[filter].push(new Set(arr));
      }
    } else {
      // One streaming pass per filter computing all queries' top-K at once.
      const heaps = Array.from({ length: qCount }, () => ({
        ids: new Int32Array(TOP_K),
        scores: new Float32Array(TOP_K),
        lenRef: { len: 0 },
      }));
      const chunkRows = 8192;
      const buf = Buffer.allocUnsafe(chunkRows * dim * 4);
      const tPass0 = nowMs();
      for (let start = 0; start < count; start += chunkRows) {
        const n = Math.min(chunkRows, count - start);
        readSync(fd, buf, 0, n * dim * 4, start * dim * 4);
        const view = new Float32Array(buf.buffer, buf.byteOffset, n * dim);
        for (let i = 0; i < n; i++) {
          const id = start + i;
          if (!matchesFilter(buckets[id]!, filter)) continue;
          const base = i * dim;
          for (let qi = 0; qi < qCount; qi++) {
            const q = queries[qi]!;
            let dot = 0;
            for (let d = 0; d < dim; d++) dot += q[d]! * view[base + d]!;
            const h = heaps[qi]!;
            pushTopK(h.ids, h.scores, h.lenRef, TOP_K, id, dot);
          }
        }
      }
      const perQueryAvg = (nowMs() - tPass0) / Math.max(1, qCount);
      for (let qi = 0; qi < qCount; qi++) {
        times.push(perQueryAvg);
        const h = heaps[qi]!;
        const arr = Array.from(h.ids.subarray(0, h.lenRef.len));
        truthArraysByFilter[filter].push(arr);
        truthByFilter[filter].push(new Set(arr));
      }
    }
    const ones = times.map(() => 1);
    f32Rows.push(okRow(corpus, 'engine_f32', filter, times, ones, Math.max(rssBefore, currentRssMb()), count * dim * 4));
  }
  fullF32 = null; // free before compact arms
  if (opts.inproc) emit(f32Rows);

  // Exact float32 rescoring of a candidate list, read row by row from the flat file.
  const rescoreScratch = Buffer.allocUnsafe(dim * 4);
  const rescoreTopK = (q: Float32Array, candIds: Int32Array, candLen: number): { ids: Int32Array; len: number } => {
    const topIds = new Int32Array(TOP_K);
    const topScores = new Float32Array(TOP_K);
    const lenRef = { len: 0 };
    for (let c = 0; c < candLen; c++) {
      const id = candIds[c]!;
      const vec = readSingleF32(fd, id, dim, rescoreScratch);
      let dot = 0;
      for (let d = 0; d < dim; d++) dot += q[d]! * vec[d]!;
      pushTopK(topIds, topScores, lenRef, TOP_K, id, dot);
    }
    return { ids: topIds, len: lenRef.len };
  };
  const pass1K = Math.max(TOP_K, RESCORE_K);

  if (opts.inproc) {
    // --- Arm 2: engine_int8 (full-dim 8-bit scalar quantized, 1 pass) ---
    if (fits(corpus, 'engine_int8', emit, outDir)) {
      const int8 = allocChunked(Int8Array, count, dim);
      const scales = new Float32Array(count);
      const rpc = int8.rowsPerChunk;
      forEachRow(fd, count, dim, (id, f32, base) => {
        let maxAbs = 0;
        for (let d = 0; d < dim; d++) {
          const a = Math.abs(f32[base + d]!);
          if (a > maxAbs) maxAbs = a;
        }
        scales[id] = maxAbs > 0 ? maxAbs / 127 : 1;
        const inv = maxAbs > 0 ? 127 / maxAbs : 0;
        const c = Math.floor(id / rpc);
        const dst = (id - c * rpc) * dim;
        const data = int8.chunks[c]!;
        for (let d = 0; d < dim; d++) data[dst + d] = Math.round(f32[base + d]! * inv);
      });
      const indexBytes = count * dim + scales.byteLength;
      const rssNow = currentRssMb();
      const rows: ArmMetricRow[] = [];
      for (const filter of FILTERS) {
        const times: number[] = [];
        const recalls: number[] = [];
        for (let qi = 0; qi < qCount; qi++) {
          const q = queries[qi]!;
          const topIds = new Int32Array(TOP_K);
          const topScores = new Float32Array(TOP_K);
          const lenRef = { len: 0 };
          const t0 = nowMs();
          for (let c = 0; c < int8.chunks.length; c++) {
            const data = int8.chunks[c]!;
            const startId = c * rpc;
            const n = data.length / dim;
            for (let j = 0; j < n; j++) {
              const i = startId + j;
              if (!matchesFilter(buckets[i]!, filter)) continue;
              const base = j * dim;
              let dot = 0;
              for (let d = 0; d < dim; d++) dot += q[d]! * data[base + d]!;
              pushTopK(topIds, topScores, lenRef, TOP_K, i, dot * scales[i]!);
            }
          }
          times.push(nowMs() - t0);
          recalls.push(recallOf(truthByFilter[filter][qi]!, topIds, lenRef.len));
        }
        rows.push(okRow(corpus, 'engine_int8', filter, times, recalls, rssNow, indexBytes));
      }
      emit(rows);
    }

    // --- Arm 3: engine_binary_rescore (1-bit sign Hamming + float32 second pass) ---
    if (fits(corpus, 'engine_binary_rescore', emit, outDir)) {
      const bpv = Math.ceil(dim / 8);
      const bin = allocChunked(Uint8Array, count, bpv);
      const rpc = bin.rowsPerChunk;
      forEachRow(fd, count, dim, (id, f32, src) => {
        const c = Math.floor(id / rpc);
        const dst = (id - c * rpc) * bpv;
        const data = bin.chunks[c]!;
        for (let d = 0; d < dim; d++) if (f32[src + d]! >= 0) data[dst + (d >>> 3)]! |= 1 << (d & 7);
      });
      const indexBytes = count * bpv;
      const rssNow = currentRssMb();
      const qBin = new Uint8Array(bpv);
      const rows: ArmMetricRow[] = [];
      for (const filter of FILTERS) {
        const times: number[] = [];
        const recalls: number[] = [];
        for (let qi = 0; qi < qCount; qi++) {
          const q = queries[qi]!;
          qBin.fill(0);
          for (let d = 0; d < dim; d++) if (q[d]! >= 0) qBin[d >>> 3]! |= 1 << (d & 7);
          const candIds = new Int32Array(pass1K);
          const candScores = new Float32Array(pass1K);
          const lenRef = { len: 0 };
          const t0 = nowMs();
          for (let c = 0; c < bin.chunks.length; c++) {
            const data = bin.chunks[c]!;
            const startId = c * rpc;
            const n = data.length / bpv;
            for (let j = 0; j < n; j++) {
              const i = startId + j;
              if (!matchesFilter(buckets[i]!, filter)) continue;
              const base = j * bpv;
              let hamming = 0;
              for (let b = 0; b < bpv; b++) hamming += POPCNT_BYTE[qBin[b]! ^ data[base + b]!]!;
              pushTopK(candIds, candScores, lenRef, pass1K, i, dim - hamming);
            }
          }
          const fin = rescoreTopK(q, candIds, lenRef.len);
          times.push(nowMs() - t0);
          recalls.push(recallOf(truthByFilter[filter][qi]!, fin.ids, fin.len));
        }
        rows.push(okRow(corpus, 'engine_binary_rescore', filter, times, recalls, rssNow, indexBytes));
      }
      emit(rows);
    }

    // --- Arm 4: engine_mrl256_rescore (256-dim int8 first pass + float32 rescore) ---
    if (fits(corpus, 'engine_mrl256_rescore', emit, outDir)) {
      const mrlDim = Math.min(256, dim);
      const mrl = allocChunked(Int8Array, count, mrlDim);
      const scales = new Float32Array(count);
      const rpc = mrl.rowsPerChunk;
      forEachRow(fd, count, dim, (id, f32, src) => {
        let normSq = 0;
        for (let d = 0; d < mrlDim; d++) normSq += f32[src + d]! * f32[src + d]!;
        const norm = Math.sqrt(normSq) || 1;
        let maxAbs = 0;
        for (let d = 0; d < mrlDim; d++) {
          const a = Math.abs(f32[src + d]! / norm);
          if (a > maxAbs) maxAbs = a;
        }
        scales[id] = maxAbs > 0 ? maxAbs / 127 : 1;
        const inv = maxAbs > 0 ? 127 / (maxAbs * norm) : 0;
        const c = Math.floor(id / rpc);
        const dst = (id - c * rpc) * mrlDim;
        const data = mrl.chunks[c]!;
        for (let d = 0; d < mrlDim; d++) data[dst + d] = Math.round(f32[src + d]! * inv);
      });
      const indexBytes = count * mrlDim + scales.byteLength;
      const rssNow = currentRssMb();
      const rows: ArmMetricRow[] = [];
      for (const filter of FILTERS) {
        const times: number[] = [];
        const recalls: number[] = [];
        for (let qi = 0; qi < qCount; qi++) {
          const q = queries[qi]!;
          const q256 = l2Normalize(q.subarray(0, mrlDim));
          const candIds = new Int32Array(pass1K);
          const candScores = new Float32Array(pass1K);
          const lenRef = { len: 0 };
          const t0 = nowMs();
          for (let c = 0; c < mrl.chunks.length; c++) {
            const data = mrl.chunks[c]!;
            const startId = c * rpc;
            const n = data.length / mrlDim;
            for (let j = 0; j < n; j++) {
              const i = startId + j;
              if (!matchesFilter(buckets[i]!, filter)) continue;
              const base = j * mrlDim;
              let dot = 0;
              for (let d = 0; d < mrlDim; d++) dot += q256[d]! * data[base + d]!;
              pushTopK(candIds, candScores, lenRef, pass1K, i, dot * scales[i]!);
            }
          }
          const fin = rescoreTopK(q, candIds, lenRef.len);
          times.push(nowMs() - t0);
          recalls.push(recallOf(truthByFilter[filter][qi]!, fin.ids, fin.len));
        }
        rows.push(okRow(corpus, 'engine_mrl256_rescore', filter, times, recalls, rssNow, indexBytes));
      }
      emit(rows);
    }

    // --- Arm 5: sqlite_vec_filtered (via Node + better-sqlite3 + sqlite-vec) ---
    if (fits(corpus, 'sqlite_vec_filtered', emit, outDir)) {
      const queriesByFilter: Record<string, Array<{ vecB64: string; truthIds: number[] }>> = {};
      for (const filter of FILTERS) {
        queriesByFilter[filter] = queries.map((q, qi) => ({
          vecB64: Buffer.from(q.buffer, q.byteOffset, q.byteLength).toString('base64'),
          truthIds: truthArraysByFilter[filter][qi]!,
        }));
      }
      const runner = join(import.meta.dir, 'test-2a-sqlitevec-node.mjs');
      const proc = spawnSync('node', [runner], {
        input: JSON.stringify({ f32File, count, dim, bucketsFile: corpus.bucketsFile, filterCounts: corpus.filterCounts, queriesByFilter }),
        encoding: 'utf8',
        maxBuffer: 128 * 1024 * 1024,
      });
      let parsed: { ok?: boolean; reasonCode?: ErrorCode; byFilter?: Record<string, Record<string, number | null>> } = {};
      try {
        parsed = JSON.parse(proc.stdout || '{}');
      } catch {
        parsed = { ok: false, reasonCode: 'extension_load_failed' };
      }
      if (proc.status === 0 && parsed.ok && parsed.byFilter) {
        emit(
          FILTERS.map((filter) => {
            const m = parsed.byFilter![filter]!;
            return {
              scale: corpus.scale,
              arm: 'sqlite_vec_filtered' as const,
              filter,
              status: 'ok' as const,
              reason_code: 'none' as const,
              candidate_count: Number(m.candidateCount ?? corpus.filterCounts[filter]),
              query_count: Number(m.queryCount ?? qCount),
              recall_at_20_mean: m.recallMean ?? null,
              recall_at_20_min: m.recallMin ?? null,
              p50_ms: m.p50Ms ?? null,
              p95_ms: m.p95Ms ?? null,
              p99_ms: m.p99Ms ?? null,
              rss_mb: m.rssMb ?? null,
              index_bytes: m.indexBytes ?? null,
            };
          }),
        );
      } else {
        emit(rowsFor(corpus, 'sqlite_vec_filtered', 'not_available', parsed.reasonCode ?? 'extension_load_failed'));
      }
    }
  }

  closeSync(fd);

  // --- Arms 6-8: Postgres 17 + pgvector (last) ---
  if (opts.pg) await runPgVectorArms(corpus, queries, truthByFilter, outDir, emit);
}

/**
 * Env knobs (workload shape only, never pass marks):
 *   M0_2A_SCALES = 1x | 3x | 1x,3x   (default 1x,3x)
 *   M0_2A_ARMS   = inproc | pg | all  (default all; inproc = engine_* and sqlite_vec)
 * The 3x file is built only when 3x is asked for.
 */
async function main(): Promise<void> {
  const t0 = nowMs();
  const dataDir = process.argv[2];
  const outDir = process.argv[3];
  if (!dataDir || !outDir) {
    console.error('Usage: bun tests/test-2a.ts <data-dir> <out-dir>');
    process.exit(2);
  }
  const seed = Number(process.env.M0_SEED ?? '20261208');
  const rng = new SeededRng(seed);
  const errors: SafeError[] = [];
  const scales = new Set((process.env.M0_2A_SCALES ?? '1x,3x').split(',').map((s) => s.trim()));
  const armsMode = process.env.M0_2A_ARMS ?? 'all';
  const opts = { inproc: armsMode !== 'pg', pg: armsMode !== 'inproc' };
  const workDir = join(tmpdir(), `m0-2a-${process.pid}-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });

  try {
    const { base, scaled3x } = buildCorpusFiles(dataDir, workDir, rng, outDir, errors, scales.has('3x'));
    const maxQueries = Number(process.env.M0_2A_QUERIES ?? '200');
    const qCount1x = Math.min(maxQueries, base.count);
    const allIdx1x = Array.from({ length: base.count }, (_, i) => i);
    const queryIndices1x = rng.sample(allIdx1x, qCount1x);
    // In 3x, index i*3 is the exact same real stored vector.
    const queryIndices3x = queryIndices1x.map((i) => i * 3);

    const results: ArmMetricRow[] = [];
    const write = (status: 'ok' | 'partial' | 'failed') =>
      writeValidatedResult(outDir, '2a', {
        test_id: '2a' as const,
        status,
        data_mode: detectDataMode(dataDir),
        platform: detectPlatform(),
        arch: detectArch(),
        seed,
        elapsed_ms: round(nowMs() - t0, 2),
        errors,
        base_vector_count: base.count,
        scaled_vector_count: scaled3x?.count ?? 0,
        vector_dim: base.dim,
        query_count: qCount1x,
        results,
      });
    // Each finished arm is written at once, so a kill loses only the running arm.
    const emit: Emit = (rows) => {
      results.push(...rows);
      write('partial');
      const r = rows[0]!;
      console.log(`2a ${r.scale} ${r.arm}: ${r.status}`);
    };

    if (scales.has('1x')) await evaluateScale(base, queryIndices1x, outDir, emit, opts);
    if (scaled3x) await evaluateScale(scaled3x, queryIndices3x, outDir, emit, opts);

    write(base.count > 0 ? 'ok' : 'failed');
    console.log(
      `Test 2a complete: base=${base.count}, 3x=${scaled3x?.count ?? 0}, queries=${qCount1x}, rows=${results.length}, peak_rss=${peakRssMb()}MB`,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
