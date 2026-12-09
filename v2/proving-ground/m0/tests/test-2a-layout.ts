/**
 * M0 Test 2a-layout: the chosen vector store (exact scan of full-size vectors kept in the
 * store's SQLite database) timed in its candidate layouts, on his vectors (1x) and on three
 * times his size with made-up neighbours (3x). Not a gate: it informs plan 3.4 (lead, 9 Dec).
 *
 * Arms (one child process each, so memory is the arm's own; each child runs under a
 * 750 MB cgroup memory cap when `systemd-run --user --scope` works, recorded as `capped`):
 *   - flat_file     exact scan of a flat float32 file, read 4,096 vectors at a time
 *   - rows_4k       one vector a row in a plain table, read in pages of 2,048 rows a
 *                   statement, database page size 4 KB
 *   - rows_16k      the same at 16 KB pages
 *   - two_pass_4k   a narrow table of 256-number short forms scanned first (paged as above),
 *                   then the full-size rows read for the best M0_2AL_SHORTLIST (300) ids
 *   - two_pass_16k  the same at 16 KB pages
 * The filter is inside each page's statement (a `grp` column with an index on (grp, id));
 * no list of ids is ever built first. "all" pages by rowid with no predicate.
 *
 * Per scale, arm and filter: cold (page cache of the arm's files dropped with
 * posix_fadvise DONTNEED before each of M0_2AL_COLD_TRIALS questions) and warm (one warm-up,
 * then every question), p50 / p95 / max; found-rate in the top 20 against the flat file's
 * exact result. Also, from the copy: the largest count of chunks held by one item and the
 * largest text of one item in bytes (numbers only).
 *
 * Run: bun tests/test-2a-layout.ts <data-dir> <out-dir>   (as user proving, no network)
 */
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { detectArch, detectDataMode, detectPlatform, localLog, makeError, writeValidatedResult, type SafeError } from '../lib/result-writer.ts';
import { SeededRng } from '../lib/rng.ts';
import { decodeFloat32Vector, l2Normalize, maxVal, mean, minVal, nowMs, peakRssMb, percentile, round } from '../lib/stats.ts';
import { discoverAllStoreFiles } from '../lib/v1-discover.ts';
import { openV1ReadOnly, tableExists } from '../lib/v1-sql.ts';
import type { ARM_2AL, FILTER_2A, SCALE_2A } from '../lib/schemas.ts';

type Arm = (typeof ARM_2AL)[number];
type Filter = (typeof FILTER_2A)[number];
type Scale = (typeof SCALE_2A)[number];

const TOP_K = 20;
const PAGE_ROWS = 2048;
const SHORT_DIM = 256;
const FILTERS: Filter[] = ['0.1pct', '1pct', '10pct', '100pct'];
const GRP_MAX: Record<Filter, number> = { '0.1pct': 1, '1pct': 10, '10pct': 100, '100pct': 1000 };
const ARMS: Arm[] = ['flat_file', 'rows_4k', 'rows_16k', 'two_pass_4k', 'two_pass_16k'];
const SHORTLIST = Number(process.env.M0_2AL_SHORTLIST ?? '300');
const COLD_TRIALS = Number(process.env.M0_2AL_COLD_TRIALS ?? '5');
const MEM_CAP = process.env.M0_2AL_MEM_CAP ?? '750M';

// ---------- shared scan helpers ----------

class TopK {
  ids: number[] = [];
  scores: number[] = [];
  constructor(readonly k: number) {}
  offer(id: number, s: number): void {
    const n = this.ids.length;
    if (n < this.k) {
      let i = n;
      this.ids.push(id);
      this.scores.push(s);
      while (i > 0 && this.scores[i - 1]! < s) {
        this.ids[i] = this.ids[i - 1]!;
        this.scores[i] = this.scores[i - 1]!;
        i--;
      }
      this.ids[i] = id;
      this.scores[i] = s;
      return;
    }
    if (s <= this.scores[n - 1]!) return;
    let i = n - 1;
    while (i > 0 && this.scores[i - 1]! < s) {
      this.ids[i] = this.ids[i - 1]!;
      this.scores[i] = this.scores[i - 1]!;
      i--;
    }
    this.ids[i] = id;
    this.scores[i] = s;
  }
}

function dot(a: Float32Array, off: number, q: Float32Array, dim: number): number {
  let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
  for (let i = 0; i < dim; i += 4) {
    s0 += a[off + i]! * q[i]!;
    s1 += a[off + i + 1]! * q[i + 1]!;
    s2 += a[off + i + 2]! * q[i + 2]!;
    s3 += a[off + i + 3]! * q[i + 3]!;
  }
  return s0 + s1 + s2 + s3;
}

function shortForm(v: Float32Array, off = 0): Float32Array {
  const s = new Float32Array(SHORT_DIM);
  let n = 0;
  for (let i = 0; i < SHORT_DIM; i++) {
    const x = v[off + i]!;
    s[i] = x;
    n += x * x;
  }
  const inv = n > 0 ? 1 / Math.sqrt(n) : 1;
  for (let i = 0; i < SHORT_DIM; i++) s[i] = s[i]! * inv;
  return s;
}

// ---------- build (parent) ----------

interface ScaleFiles { scale: Scale; count: number; dim: number; flat: string; db4k: string; db16k: string }

function buildFlat1x(dataDir: string, workDir: string, outDir: string, errors: SafeError[]): { path: string; count: number; dim: number } {
  const path = join(workDir, 'flat-1x.f32');
  const fd = openSync(path, 'w');
  let dim = 0, count = 0;
  const maxBase = Number(process.env.M0_2AL_MAX_VECTORS ?? '0');
  for (const sf of discoverAllStoreFiles(dataDir)) {
    if (maxBase > 0 && count >= maxBase) break;
    try {
      const db = openV1ReadOnly(sf.dbPath);
      try {
        if (!tableExists(db, 'chunk_embeddings')) continue;
        for (const row of db.query('SELECT embedding FROM chunk_embeddings').iterate() as Iterable<{ embedding: Uint8Array }>) {
          if (!row.embedding || row.embedding.byteLength < 16) continue;
          const v = decodeFloat32Vector(row.embedding);
          if (dim === 0) dim = v.length;
          if (v.length !== dim) continue;
          const n = l2Normalize(v);
          writeSync(fd, Buffer.from(n.buffer, n.byteOffset, n.byteLength));
          count++;
          if (maxBase > 0 && count >= maxBase) break;
        }
      } finally {
        db.close();
      }
    } catch (err) {
      localLog(outDir, '2a-layout', `vector read error: ${String(err)}`);
      errors.push(makeError('sqlite_query_failed', 'tests/test-2a-layout.ts', 120));
    }
  }
  closeSync(fd);
  return { path, count, dim: dim || 768 };
}

function buildFlat3x(src: string, count: number, dim: number, workDir: string, rng: SeededRng): string {
  // Same construction as test 2a: each real vector, then two perturbed made-up neighbours.
  const path = join(workDir, 'flat-3x.f32');
  const fdIn = openSync(src, 'r');
  const fdOut = openSync(path, 'w');
  const rowBytes = dim * 4, chunk = 2048;
  const inBuf = Buffer.allocUnsafe(chunk * rowBytes), outBuf = Buffer.allocUnsafe(chunk * 3 * rowBytes);
  const tmp = new Float32Array(dim);
  for (let done = 0; done < count; ) {
    const n = Math.min(chunk, count - done);
    readSync(fdIn, inBuf, 0, n * rowBytes, done * rowBytes);
    const a = new Float32Array(inBuf.buffer, inBuf.byteOffset, n * dim);
    const o = new Float32Array(outBuf.buffer, outBuf.byteOffset, n * 3 * dim);
    for (let i = 0; i < n; i++) {
      o.set(a.subarray(i * dim, (i + 1) * dim), i * 3 * dim);
      for (let c = 1; c <= 2; c++) {
        let ns = 0;
        for (let d = 0; d < dim; d++) {
          const x = a[i * dim + d]! + 0.14 * rng.gaussian();
          tmp[d] = x;
          ns += x * x;
        }
        const inv = ns > 0 ? 1 / Math.sqrt(ns) : 1;
        const base = (i * 3 + c) * dim;
        for (let d = 0; d < dim; d++) o[base + d] = tmp[d]! * inv;
      }
    }
    writeSync(fdOut, outBuf.subarray(0, n * 3 * rowBytes));
    done += n;
  }
  closeSync(fdIn);
  closeSync(fdOut);
  return path;
}

function buildDb(flat: string, count: number, dim: number, path: string, pageSize: number): void {
  if (existsSync(path)) rmSync(path);
  const db = new Database(path, { create: true });
  db.exec(`PRAGMA page_size=${pageSize}; PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;`);
  db.exec('CREATE TABLE vec(id INTEGER PRIMARY KEY, grp INTEGER NOT NULL, v BLOB NOT NULL)');
  db.exec('CREATE TABLE short(id INTEGER PRIMARY KEY, grp INTEGER NOT NULL, v BLOB NOT NULL)');
  const iv = db.prepare('INSERT INTO vec(id, grp, v) VALUES (?, ?, ?)');
  const is = db.prepare('INSERT INTO short(id, grp, v) VALUES (?, ?, ?)');
  const fd = openSync(flat, 'r');
  const rowBytes = dim * 4, chunk = 4096;
  const buf = Buffer.allocUnsafe(chunk * rowBytes);
  for (let done = 0; done < count; ) {
    const n = Math.min(chunk, count - done);
    readSync(fd, buf, 0, n * rowBytes, done * rowBytes);
    const f = new Float32Array(buf.buffer, buf.byteOffset, n * dim);
    db.exec('BEGIN');
    for (let i = 0; i < n; i++) {
      const id = done + i; // ids are 0-based, as in the flat file
      const grp = id % 1000;
      iv.run(id, grp, new Uint8Array(buf.buffer, buf.byteOffset + i * rowBytes, rowBytes));
      const s = shortForm(f, i * dim);
      is.run(id, grp, new Uint8Array(s.buffer));
    }
    db.exec('COMMIT');
    done += n;
  }
  closeSync(fd);
  db.exec('CREATE INDEX vec_grp ON vec(grp, id); CREATE INDEX short_grp ON short(grp, id);');
  db.close();
}

function storeMaxima(dataDir: string): { maxChunks: number | null; maxBytes: number | null } {
  let maxChunks: number | null = null, maxBytes: number | null = null;
  for (const sf of discoverAllStoreFiles(dataDir)) {
    try {
      const db = openV1ReadOnly(sf.dbPath);
      try {
        if (!tableExists(db, 'chunks')) continue;
        const r = db
          .query('SELECT max(c) AS mc, max(b) AS mb FROM (SELECT count(*) AS c, sum(length(CAST(bounded_text AS BLOB))) AS b FROM chunks GROUP BY item_pk)')
          .get() as { mc: number | null; mb: number | null } | null;
        if (r?.mc != null) maxChunks = Math.max(maxChunks ?? 0, r.mc);
        if (r?.mb != null) maxBytes = Math.max(maxBytes ?? 0, r.mb);
      } finally {
        db.close();
      }
    } catch {
      // counted as missing; the numbers stay null when nothing could be read
    }
  }
  return { maxChunks, maxBytes };
}

// ---------- child: one arm on one scale ----------

interface ChildResult {
  arm: Arm;
  rows: Array<{
    filter: Filter;
    candidate_count: number;
    cold_ok: boolean;
    cold: number[];
    warm: number[];
    recall: number[];
  }>;
  rss_mb: number;
}

function evict(files: string[]): boolean {
  const r = spawnSync('python3', ['-I', '-c', 'import os,sys\nfor p in sys.argv[1:]:\n  fd=os.open(p,os.O_RDONLY); os.posix_fadvise(fd,0,0,os.POSIX_FADV_DONTNEED); os.close(fd)', ...files], { stdio: 'ignore' });
  return r.status === 0;
}

function child(argv: string[]): void {
  const [arm, flat, db4k, db16k, countS, dimS, questionsFile, truthFile] = argv as [Arm, string, string, string, string, string, string, string];
  const count = Number(countS), dim = Number(dimS);
  const qids = JSON.parse(readFileSync(questionsFile, 'utf8')) as number[];
  const truth: Record<string, number[][]> | null = arm === 'flat_file' ? null : JSON.parse(readFileSync(truthFile, 'utf8'));
  const rowBytes = dim * 4;

  // questions are read from the flat file (they are stored vectors)
  const qfd = openSync(flat, 'r');
  const qbuf = Buffer.allocUnsafe(rowBytes);
  const questions = qids.map((id) => {
    readSync(qfd, qbuf, 0, rowBytes, id * rowBytes);
    return new Float32Array(new Float32Array(qbuf.buffer, qbuf.byteOffset, dim));
  });
  closeSync(qfd);

  const dbPath = arm.endsWith('4k') ? db4k : db16k;
  let scan: (q: Float32Array, f: Filter) => number[];
  let files: string[];
  if (arm === 'flat_file') {
    files = [flat];
    const CH = 4096;
    const buf = Buffer.allocUnsafe(CH * rowBytes);
    const f32 = new Float32Array(buf.buffer, buf.byteOffset, CH * dim);
    const fd = openSync(flat, 'r');
    scan = (q, f) => {
      const top = new TopK(TOP_K);
      const gmax = GRP_MAX[f];
      for (let base = 0; base < count; base += CH) {
        const n = Math.min(CH, count - base);
        readSync(fd, buf, 0, n * rowBytes, base * rowBytes);
        for (let i = 0; i < n; i++) {
          const id = base + i;
          if (id % 1000 >= gmax) continue;
          top.offer(id, dot(f32, i * dim, q, dim));
        }
      }
      return top.ids.slice();
    };
  } else {
    files = [dbPath];
    const db = new Database(dbPath, { readonly: true });
    db.exec('PRAGMA cache_size=-16384'); // 16 MB of SQLite's own cache; the rest is the OS's
    const pageAll = (t: string) => db.prepare(`SELECT id, v FROM ${t} WHERE id > ?1 ORDER BY id LIMIT ${PAGE_ROWS}`);
    const pageFilt = (t: string) =>
      db.prepare(`SELECT id, v FROM ${t} WHERE grp < ?1 AND (grp, id) > (?2, ?3) ORDER BY grp, id LIMIT ${PAGE_ROWS}`);
    const scratch = new Float32Array(dim), s8 = new Uint8Array(scratch.buffer);
    const walk = (t: string, f: Filter, width: number, onRow: (id: number, v: Float32Array) => void) => {
      const view = width === dim ? scratch : scratch.subarray(0, width);
      const bytes = width * 4;
      if (f === '100pct') {
        const st = pageAll(t);
        let last = -1;
        for (;;) {
          const rows = st.values(last) as [number, Uint8Array][];
          if (rows.length === 0) break;
          for (const r of rows) {
            s8.set(r[1].subarray(0, bytes));
            onRow(r[0], view);
          }
          last = rows[rows.length - 1]![0];
        }
      } else {
        const st = pageFilt(t);
        const gmax = GRP_MAX[f];
        let lg = -1, li = -1;
        for (;;) {
          const rows = st.values(gmax, lg, li) as [number, Uint8Array][];
          if (rows.length === 0) break;
          for (const r of rows) {
            s8.set(r[1].subarray(0, bytes));
            onRow(r[0], view);
          }
          li = rows[rows.length - 1]![0];
          lg = li % 1000;
        }
      }
    };
    if (arm === 'rows_4k' || arm === 'rows_16k') {
      scan = (q, f) => {
        const top = new TopK(TOP_K);
        walk('vec', f, dim, (id, v) => top.offer(id, dot(v, 0, q, dim)));
        return top.ids.slice();
      };
    } else {
      const one = db.prepare('SELECT v FROM vec WHERE id = ?1');
      scan = (q, f) => {
        const qs = shortForm(q);
        const short = new TopK(SHORTLIST);
        walk('short', f, SHORT_DIM, (id, v) => short.offer(id, dot(v, 0, qs, SHORT_DIM)));
        const top = new TopK(TOP_K);
        for (const id of short.ids) {
          const r = one.values(id)[0] as [Uint8Array] | undefined;
          if (!r) continue;
          s8.set(r[0]);
          top.offer(id, dot(scratch, 0, q, dim));
        }
        return top.ids.slice();
      };
    }
  }

  const out: ChildResult = { arm, rows: [], rss_mb: 0 };
  const truthOut: Record<string, number[][]> = {};
  for (const f of FILTERS) {
    const gmax = GRP_MAX[f];
    let candidates = 0;
    for (let id = 0; id < count; id++) if (id % 1000 < gmax) candidates++;
    // cold
    const cold: number[] = [];
    let coldOk = true;
    for (let t = 0; t < Math.min(COLD_TRIALS, questions.length); t++) {
      if (!evict(files)) {
        coldOk = false;
        break;
      }
      const t0 = nowMs();
      scan(questions[t]!, f);
      cold.push(nowMs() - t0);
    }
    // warm
    scan(questions[0]!, f);
    const warm: number[] = [];
    const recall: number[] = [];
    const results: number[][] = [];
    for (let i = 0; i < questions.length; i++) {
      const t0 = nowMs();
      const ids = scan(questions[i]!, f);
      warm.push(nowMs() - t0);
      results.push(ids);
      if (truth) {
        const want = new Set(truth[f]![i]!);
        let hit = 0;
        for (const id of ids) if (want.has(id)) hit++;
        recall.push(want.size === 0 ? 1 : hit / want.size);
      } else recall.push(1);
    }
    if (!truth) truthOut[f] = results;
    out.rows.push({ filter: f, candidate_count: candidates, cold_ok: coldOk, cold, warm, recall });
  }
  if (arm === 'flat_file') writeFileSync(truthFile, JSON.stringify(truthOut));
  out.rss_mb = peakRssMb();
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

// ---------- parent ----------

function capWorks(): boolean {
  const r = spawnSync('systemd-run', ['--user', '--scope', '-q', '-p', `MemoryMax=${MEM_CAP}`, 'true'], { stdio: 'ignore' });
  return r.status === 0;
}

async function main(): Promise<void> {
  if (process.argv[2] === '--child') {
    child(process.argv.slice(3));
    return;
  }
  const dataDir = process.argv[2]!, outDir = process.argv[3]!;
  const t0 = nowMs();
  const errors: SafeError[] = [];
  const seed = Number(process.env.M0_SEED ?? '20261208');
  const rng = new SeededRng(seed);
  const workDir = process.env.M0_2AL_WORK ?? join(outDir, 'work-2a-layout');
  mkdirSync(workDir, { recursive: true });
  const scales = new Set((process.env.M0_2AL_SCALES ?? '1x,3x').split(',').map((s) => s.trim()));
  const nQ = Number(process.env.M0_2AL_QUERIES ?? '200');
  const capped = capWorks();

  const maxima = storeMaxima(dataDir);
  const b0 = nowMs();
  const f1 = buildFlat1x(dataDir, workDir, outDir, errors);
  const files: ScaleFiles[] = [];
  const db1 = (p: number) => join(workDir, `db-1x-${p}.sqlite`);
  buildDb(f1.path, f1.count, f1.dim, db1(4096), 4096);
  buildDb(f1.path, f1.count, f1.dim, db1(16384), 16384);
  files.push({ scale: '1x', count: f1.count, dim: f1.dim, flat: f1.path, db4k: db1(4096), db16k: db1(16384) });
  const build1xMs = nowMs() - b0;
  let build3xMs: number | null = null;
  if (scales.has('3x')) {
    const b3 = nowMs();
    const p3 = buildFlat3x(f1.path, f1.count, f1.dim, workDir, rng);
    const db3 = (p: number) => join(workDir, `db-3x-${p}.sqlite`);
    buildDb(p3, f1.count * 3, f1.dim, db3(4096), 4096);
    buildDb(p3, f1.count * 3, f1.dim, db3(16384), 16384);
    files.push({ scale: '3x', count: f1.count * 3, dim: f1.dim, flat: p3, db4k: db3(4096), db16k: db3(16384) });
    build3xMs = nowMs() - b3;
  }

  // questions: nQ stored (real) vectors, seeded
  const qids1x = rng.sample(Array.from({ length: f1.count }, (_, i) => i), Math.min(nQ, f1.count));

  const results: unknown[] = [];
  for (const sc of files) {
    if (!scales.has(sc.scale)) continue;
    const qids = sc.scale === '3x' ? qids1x.map((i) => i * 3) : qids1x;
    const qf = join(workDir, `questions-${sc.scale}.json`);
    const tf = join(workDir, `truth-${sc.scale}.json`);
    writeFileSync(qf, JSON.stringify(qids));
    if (existsSync(tf)) rmSync(tf);
    for (const arm of ARMS) {
      const args = [process.argv[1]!, '--child', arm, sc.flat, sc.db4k, sc.db16k, String(sc.count), String(sc.dim), qf, tf];
      const cmd = capped ? 'systemd-run' : process.execPath;
      const full = capped ? ['--user', '--scope', '-q', '-p', `MemoryMax=${MEM_CAP}`, '-p', 'MemorySwapMax=0', process.execPath, ...args] : args;
      const r = spawnSync(cmd, full, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      const line = (r.stdout ?? '').trim().split('\n').pop() ?? '';
      let res: ChildResult | null = null;
      try {
        res = line ? (JSON.parse(line) as ChildResult) : null;
      } catch {
        res = null;
      }
      const dbBytes = arm === 'flat_file' ? statSync(sc.flat).size : statSync(arm.endsWith('4k') ? sc.db4k : sc.db16k).size;
      if (!res) {
        localLog(outDir, '2a-layout', `child ${arm} ${sc.scale} exit ${r.status} signal ${r.signal}`);
        const reason = r.signal === 'SIGKILL' || r.status === 137 ? 'oom_killed' : 'unexpected_error';
        for (const f of FILTERS) {
          results.push({
            scale: sc.scale, arm, filter: f, status: 'failed', reason_code: reason, candidate_count: 0, query_count: 0, capped,
            cold_trials: 0, cold_p50_ms: null, cold_max_ms: null, warm_p50_ms: null, warm_p95_ms: null, warm_max_ms: null,
            recall_at_20_mean: null, recall_at_20_min: null, rss_mb: null, store_bytes: dbBytes,
          });
        }
        if (arm === 'flat_file') break; // no truth for the others
        continue;
      }
      for (const row of res.rows) {
        results.push({
          scale: sc.scale, arm, filter: row.filter, status: 'ok', reason_code: 'none', candidate_count: row.candidate_count,
          query_count: row.warm.length, capped,
          cold_trials: row.cold_ok ? row.cold.length : 0,
          cold_p50_ms: row.cold_ok ? round(percentile(row.cold, 50) ?? 0, 1) : null,
          cold_max_ms: row.cold_ok ? round(maxVal(row.cold) ?? 0, 1) : null,
          warm_p50_ms: round(percentile(row.warm, 50) ?? 0, 1),
          warm_p95_ms: round(percentile(row.warm, 95) ?? 0, 1),
          warm_max_ms: round(maxVal(row.warm) ?? 0, 1),
          recall_at_20_mean: round(mean(row.recall) ?? 0, 5),
          recall_at_20_min: round(minVal(row.recall) ?? 0, 5),
          rss_mb: res.rss_mb, store_bytes: dbBytes,
        });
      }
    }
  }

  const payload = {
    test_id: '2a-layout',
    status: errors.length ? 'partial' : 'ok',
    data_mode: detectDataMode(dataDir),
    platform: detectPlatform(),
    arch: detectArch(),
    seed,
    elapsed_ms: round(nowMs() - t0, 2),
    errors,
    vector_count: f1.count,
    vector_dim: f1.dim,
    query_count: qids1x.length,
    page_rows: PAGE_ROWS,
    shortlist: SHORTLIST,
    mem_cap_mb: capped ? Number.parseInt(MEM_CAP, 10) : null,
    build_1x_ms: round(build1xMs, 0),
    build_3x_ms: build3xMs === null ? null : round(build3xMs, 0),
    max_chunks_per_item: maxima.maxChunks,
    max_item_text_bytes: maxima.maxBytes,
    results,
  };
  writeValidatedResult(outDir, '2a-layout', payload);
  if (process.env.M0_2AL_KEEP_WORK !== '1') rmSync(workDir, { recursive: true, force: true });
}

await main();
