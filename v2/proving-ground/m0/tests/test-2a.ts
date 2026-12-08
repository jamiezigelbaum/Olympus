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
  readSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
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
): { base: ScaleCorpus; scaled3x: ScaleCorpus } {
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
    base: { scale: '1x', count: count1x, dim, f32File: f32Path1x, bucketsFile: bucketsFile1x, buckets: buckets1x, filterCounts: fc1x },
    scaled3x: { scale: '3x', count: count3x, dim, f32File: f32Path3x, bucketsFile: bucketsFile3x, buckets: buckets3x, filterCounts: fc3x },
  };
}

function readSingleF32(fd: number, id: number, dim: number, scratch: Buffer): Float32Array {
  const rowBytes = dim * 4;
  readSync(fd, scratch, 0, rowBytes, id * rowBytes);
  return new Float32Array(scratch.buffer, scratch.byteOffset, dim);
}

interface ArmMetricRow {
  scale: '1x' | '3x';
  arm:
    | 'engine_f32'
    | 'engine_int8'
    | 'engine_binary_rescore'
    | 'engine_mrl256_rescore'
    | 'sqlite_vec_filtered'
    | 'pgvector_exact'
    | 'pgvector_hnsw'
    | 'pgvector_hnsw_iterative';
  filter: FilterName;
  status: 'ok' | 'not_available' | 'skipped' | 'failed';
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
}

async function runPgVectorArms(
  corpus: ScaleCorpus,
  queries: Float32Array[],
  truthByFilter: Record<FilterName, Set<number>[]>,
  outDir: string,
): Promise<ArmMetricRow[]> {
  const pgUrl = process.env.M0_PG_URL?.trim();
  const makeUnavailable = (
    arm: 'pgvector_exact' | 'pgvector_hnsw' | 'pgvector_hnsw_iterative',
    reason: ErrorCode,
  ): ArmMetricRow[] =>
    FILTERS.map((filter) => ({
      scale: corpus.scale,
      arm,
      filter,
      status: 'not_available',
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
    }));

  if (!pgUrl) {
    return [
      ...makeUnavailable('pgvector_exact', 'postgres_unavailable'),
      ...makeUnavailable('pgvector_hnsw', 'postgres_unavailable'),
      ...makeUnavailable('pgvector_hnsw_iterative', 'postgres_unavailable'),
    ];
  }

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

    const out: ArmMetricRow[] = [];
    const filterWhere: Record<FilterName, string> = {
      '0.1pct': 'WHERE bucket = 0',
      '1pct': 'WHERE bucket < 10',
      '10pct': 'WHERE bucket < 100',
      '100pct': '',
    };

    const runQueryPass = async (arm: 'pgvector_exact' | 'pgvector_hnsw' | 'pgvector_hnsw_iterative', setupSql: string[]) => {
      for (const sql of setupSql) await client.query(sql);
      const szRes = await client.query(`SELECT pg_total_relation_size('${tbl}') AS sz`);
      const indexBytes = Number(szRes.rows[0]?.sz ?? 0);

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
        out.push({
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
      out.push(...makeUnavailable('pgvector_hnsw_iterative', 'extension_load_failed'));
    }

    await client.query(`DROP TABLE IF EXISTS ${tbl}`);
    await client.end();
    return out;
  } catch (err) {
    localLog(outDir, '2a', `pgvector error (${corpus.scale}): ${String(err)}`);
    try { await client.query(`DROP TABLE IF EXISTS ${tbl}`); } catch {}
    try { await client.end(); } catch {}
    return [
      ...makeUnavailable('pgvector_exact', 'postgres_unavailable'),
      ...makeUnavailable('pgvector_hnsw', 'postgres_unavailable'),
      ...makeUnavailable('pgvector_hnsw_iterative', 'postgres_unavailable'),
    ];
  }
}

async function evaluateScale(
  corpus: ScaleCorpus,
  queryIndices: number[],
  outDir: string,
): Promise<ArmMetricRow[]> {
  const { count, dim, f32File, buckets, filterCounts } = corpus;
  const results: ArmMetricRow[] = [];
  if (count === 0) return results;

  const fd = openSync(f32File, 'r');
  const rowScratch = Buffer.allocUnsafe(dim * 4);
  const queries: Float32Array[] = queryIndices.map((idx) => new Float32Array(readSingleF32(fd, idx, dim, rowScratch)));
  const qCount = queries.length;

  // --- Arm 1: engine_f32 (exact scan + ground truth) ---
  // Stream corpus in chunks; measure per-query scan latency accurately for each filter.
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

  const truthByFilter: Record<FilterName, Set<number>[]> = {
    '0.1pct': [],
    '1pct': [],
    '10pct': [],
    '100pct': [],
  };
  const truthArraysByFilter: Record<FilterName, number[][]> = {
    '0.1pct': [],
    '1pct': [],
    '10pct': [],
    '100pct': [],
  };

  // Compute exact ground truth (and measure engine_f32 latency)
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
      // Streaming truth computation across all queries in one pass for large 1x/3x archives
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
    results.push({
      scale: corpus.scale,
      arm: 'engine_f32',
      filter,
      status: 'ok',
      reason_code: 'none',
      candidate_count: filterCounts[filter],
      query_count: qCount,
      recall_at_20_mean: 1,
      recall_at_20_min: 1,
      p50_ms: percentile(times, 50),
      p95_ms: percentile(times, 95),
      p99_ms: percentile(times, 99),
      rss_mb: Math.max(rssBefore, currentRssMb()),
      index_bytes: count * dim * 4,
    });
  }
  fullF32 = null; // free before compact arms

  // Helper to fetch exact float32 vector from flat file for second-pass rescoring
  const rescoreScratch = Buffer.allocUnsafe(dim * 4);
  const rescoreTopK = (q: Float32Array, candIds: Int32Array, candLen: number): number[] => {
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
    return Array.from(topIds.subarray(0, lenRef.len));
  };

  // --- Arm 2: engine_int8 (full 768-dim 8-bit scalar quantized, 1 pass) ---
  {
    const int8Data = new Int8Array(count * dim);
    const int8Scales = new Float32Array(count);
    const chunkRows = 4096;
    const buf = Buffer.allocUnsafe(chunkRows * dim * 4);
    for (let start = 0; start < count; start += chunkRows) {
      const n = Math.min(chunkRows, count - start);
      readSync(fd, buf, 0, n * dim * 4, start * dim * 4);
      const f32 = new Float32Array(buf.buffer, buf.byteOffset, n * dim);
      for (let i = 0; i < n; i++) {
        const id = start + i;
        const base = i * dim;
        let maxAbs = 0;
        for (let d = 0; d < dim; d++) {
          const a = Math.abs(f32[base + d]!);
          if (a > maxAbs) maxAbs = a;
        }
        const scale = maxAbs > 0 ? maxAbs / 127 : 1;
        int8Scales[id] = scale;
        const inv = maxAbs > 0 ? 127 / maxAbs : 0;
        const dst = id * dim;
        for (let d = 0; d < dim; d++) int8Data[dst + d] = Math.round(f32[base + d]! * inv);
      }
    }
    const indexBytes = int8Data.byteLength + int8Scales.byteLength;
    const rssNow = currentRssMb();

    for (const filter of FILTERS) {
      const times: number[] = [];
      const recalls: number[] = [];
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
          for (let d = 0; d < dim; d++) dot += q[d]! * int8Data[base + d]!;
          pushTopK(topIds, topScores, lenRef, TOP_K, i, dot * int8Scales[i]!);
        }
        times.push(nowMs() - t0);
        const truth = truthByFilter[filter][qi]!;
        const denom = Math.max(1, Math.min(TOP_K, truth.size));
        let hits = 0;
        for (let j = 0; j < lenRef.len; j++) if (truth.has(topIds[j]!)) hits++;
        recalls.push(hits / denom);
      }
      results.push({
        scale: corpus.scale,
        arm: 'engine_int8',
        filter,
        status: 'ok',
        reason_code: 'none',
        candidate_count: filterCounts[filter],
        query_count: qCount,
        recall_at_20_mean: mean(recalls),
        recall_at_20_min: minVal(recalls),
        p50_ms: percentile(times, 50),
        p95_ms: percentile(times, 95),
        p99_ms: percentile(times, 99),
        rss_mb: rssNow,
        index_bytes: indexBytes,
      });
    }
  }

  // --- Arm 3: engine_binary_rescore (1-bit sign Hamming + float32 second pass) ---
  {
    const bytesPerVec = Math.ceil(dim / 8);
    const binData = new Uint8Array(count * bytesPerVec);
    const chunkRows = 4096;
    const buf = Buffer.allocUnsafe(chunkRows * dim * 4);
    for (let start = 0; start < count; start += chunkRows) {
      const n = Math.min(chunkRows, count - start);
      readSync(fd, buf, 0, n * dim * 4, start * dim * 4);
      const f32 = new Float32Array(buf.buffer, buf.byteOffset, n * dim);
      for (let i = 0; i < n; i++) {
        const id = start + i;
        const src = i * dim;
        const dst = id * bytesPerVec;
        for (let d = 0; d < dim; d++) {
          if (f32[src + d]! >= 0) binData[dst + (d >>> 3)]! |= 1 << (d & 7);
        }
      }
    }
    const indexBytes = binData.byteLength;
    const rssNow = currentRssMb();
    const qBin = new Uint8Array(bytesPerVec);

    for (const filter of FILTERS) {
      const times: number[] = [];
      const recalls: number[] = [];
      const pass1K = Math.max(TOP_K, RESCORE_K);
      for (let qi = 0; qi < qCount; qi++) {
        const q = queries[qi]!;
        qBin.fill(0);
        for (let d = 0; d < dim; d++) if (q[d]! >= 0) qBin[d >>> 3]! |= 1 << (d & 7);
        const candIds = new Int32Array(pass1K);
        const candScores = new Float32Array(pass1K);
        const lenRef = { len: 0 };

        const t0 = nowMs();
        for (let i = 0; i < count; i++) {
          if (!matchesFilter(buckets[i]!, filter)) continue;
          const base = i * bytesPerVec;
          let hamming = 0;
          for (let b = 0; b < bytesPerVec; b++) {
            hamming += POPCNT_BYTE[qBin[b]! ^ binData[base + b]!]!;
          }
          // Higher score = smaller Hamming distance
          pushTopK(candIds, candScores, lenRef, pass1K, i, dim - hamming);
        }
        const finalIds = rescoreTopK(q, candIds, lenRef.len);
        times.push(nowMs() - t0);

        const truth = truthByFilter[filter][qi]!;
        const denom = Math.max(1, Math.min(TOP_K, truth.size));
        let hits = 0;
        for (const id of finalIds) if (truth.has(id)) hits++;
        recalls.push(hits / denom);
      }
      results.push({
        scale: corpus.scale,
        arm: 'engine_binary_rescore',
        filter,
        status: 'ok',
        reason_code: 'none',
        candidate_count: filterCounts[filter],
        query_count: qCount,
        recall_at_20_mean: mean(recalls),
        recall_at_20_min: minVal(recalls),
        p50_ms: percentile(times, 50),
        p95_ms: percentile(times, 95),
        p99_ms: percentile(times, 99),
        rss_mb: rssNow,
        index_bytes: indexBytes,
      });
    }
  }

  // --- Arm 4: engine_mrl256_rescore (256-dim int8 first pass + float32 rescore) ---
  {
    const mrlDim = Math.min(256, dim);
    const mrlData = new Int8Array(count * mrlDim);
    const mrlScales = new Float32Array(count);
    const chunkRows = 4096;
    const buf = Buffer.allocUnsafe(chunkRows * dim * 4);
    for (let start = 0; start < count; start += chunkRows) {
      const n = Math.min(chunkRows, count - start);
      readSync(fd, buf, 0, n * dim * 4, start * dim * 4);
      const f32 = new Float32Array(buf.buffer, buf.byteOffset, n * dim);
      for (let i = 0; i < n; i++) {
        const id = start + i;
        const src = i * dim;
        let normSq = 0;
        for (let d = 0; d < mrlDim; d++) normSq += f32[src + d]! * f32[src + d]!;
        const norm = Math.sqrt(normSq) || 1;
        let maxAbs = 0;
        for (let d = 0; d < mrlDim; d++) {
          const a = Math.abs(f32[src + d]! / norm);
          if (a > maxAbs) maxAbs = a;
        }
        mrlScales[id] = maxAbs > 0 ? maxAbs / 127 : 1;
        const inv = maxAbs > 0 ? 127 / (maxAbs * norm) : 0;
        const dst = id * mrlDim;
        for (let d = 0; d < mrlDim; d++) mrlData[dst + d] = Math.round(f32[src + d]! * inv);
      }
    }
    const indexBytes = mrlData.byteLength + mrlScales.byteLength;
    const rssNow = currentRssMb();

    for (const filter of FILTERS) {
      const times: number[] = [];
      const recalls: number[] = [];
      const pass1K = Math.max(TOP_K, RESCORE_K);
      for (let qi = 0; qi < qCount; qi++) {
        const q = queries[qi]!;
        const q256 = l2Normalize(q.subarray(0, mrlDim));
        const candIds = new Int32Array(pass1K);
        const candScores = new Float32Array(pass1K);
        const lenRef = { len: 0 };

        const t0 = nowMs();
        for (let i = 0; i < count; i++) {
          if (!matchesFilter(buckets[i]!, filter)) continue;
          const base = i * mrlDim;
          let dot = 0;
          for (let d = 0; d < mrlDim; d++) dot += q256[d]! * mrlData[base + d]!;
          pushTopK(candIds, candScores, lenRef, pass1K, i, dot * mrlScales[i]!);
        }
        const finalIds = rescoreTopK(q, candIds, lenRef.len);
        times.push(nowMs() - t0);

        const truth = truthByFilter[filter][qi]!;
        const denom = Math.max(1, Math.min(TOP_K, truth.size));
        let hits = 0;
        for (const id of finalIds) if (truth.has(id)) hits++;
        recalls.push(hits / denom);
      }
      results.push({
        scale: corpus.scale,
        arm: 'engine_mrl256_rescore',
        filter,
        status: 'ok',
        reason_code: 'none',
        candidate_count: filterCounts[filter],
        query_count: qCount,
        recall_at_20_mean: mean(recalls),
        recall_at_20_min: minVal(recalls),
        p50_ms: percentile(times, 50),
        p95_ms: percentile(times, 95),
        p99_ms: percentile(times, 99),
        rss_mb: rssNow,
        index_bytes: indexBytes,
      });
    }
  }

  // --- Arm 5: sqlite_vec_filtered (via Node + better-sqlite3 + sqlite-vec) ---
  {
    const queriesByFilter: Record<string, Array<{ vecB64: string; truthIds: number[] }>> = {};
    for (const filter of FILTERS) {
      queriesByFilter[filter] = queries.map((q, qi) => ({
        vecB64: Buffer.from(q.buffer, q.byteOffset, q.byteLength).toString('base64'),
        truthIds: truthArraysByFilter[filter][qi]!,
      }));
    }
    const runner = join(import.meta.dir, 'test-2a-sqlitevec-node.mjs');
    const proc = spawnSync('node', [runner], {
      input: JSON.stringify({
        f32File,
        count,
        dim,
        bucketsFile: corpus.bucketsFile,
        filterCounts,
        queriesByFilter,
      }),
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
      for (const filter of FILTERS) {
        const m = parsed.byFilter[filter]!;
        results.push({
          scale: corpus.scale,
          arm: 'sqlite_vec_filtered',
          filter,
          status: 'ok',
          reason_code: 'none',
          candidate_count: Number(m.candidateCount ?? filterCounts[filter]),
          query_count: Number(m.queryCount ?? qCount),
          recall_at_20_mean: m.recallMean ?? null,
          recall_at_20_min: m.recallMin ?? null,
          p50_ms: m.p50Ms ?? null,
          p95_ms: m.p95Ms ?? null,
          p99_ms: m.p99Ms ?? null,
          rss_mb: m.rssMb ?? null,
          index_bytes: m.indexBytes ?? null,
        });
      }
    } else {
      for (const filter of FILTERS) {
        results.push({
          scale: corpus.scale,
          arm: 'sqlite_vec_filtered',
          filter,
          status: 'not_available',
          reason_code: parsed.reasonCode ?? 'extension_load_failed',
          candidate_count: filterCounts[filter],
          query_count: 0,
          recall_at_20_mean: null,
          recall_at_20_min: null,
          p50_ms: null,
          p95_ms: null,
          p99_ms: null,
          rss_mb: null,
          index_bytes: null,
        });
      }
    }
  }

  closeSync(fd);

  // --- Arms 6-8: Postgres 17 + pgvector ---
  const pgRows = await runPgVectorArms(corpus, queries, truthByFilter, outDir);
  results.push(...pgRows);

  return results;
}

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
  const workDir = join(tmpdir(), `m0-2a-${process.pid}-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });

  try {
    const { base, scaled3x } = buildCorpusFiles(dataDir, workDir, rng, outDir, errors);
    const maxQueries = Number(process.env.M0_2A_QUERIES ?? '200');
    const qCount1x = Math.min(maxQueries, base.count);
    const allIdx1x = Array.from({ length: base.count }, (_, i) => i);
    const queryIndices1x = rng.sample(allIdx1x, qCount1x);
    // In 3x, index i*3 is the exact same real stored vector!
    const queryIndices3x = queryIndices1x.map((i) => i * 3);

    const res1x = await evaluateScale(base, queryIndices1x, outDir);
    const res3x = await evaluateScale(scaled3x, queryIndices3x, outDir);

    const payload = {
      test_id: '2a' as const,
      status: base.count > 0 ? ('ok' as const) : ('failed' as const),
      data_mode: detectDataMode(dataDir),
      platform: detectPlatform(),
      arch: detectArch(),
      seed,
      elapsed_ms: round(nowMs() - t0, 2),
      errors,
      base_vector_count: base.count,
      scaled_vector_count: scaled3x.count,
      vector_dim: base.dim,
      query_count: qCount1x,
      results: [...res1x, ...res3x],
    };

    writeValidatedResult(outDir, '2a', payload);
    console.log(
      `Test 2a complete: base=${base.count}, 3x=${scaled3x.count}, queries=${qCount1x}, rows=${payload.results.length}, peak_rss=${peakRssMb()}MB`,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
