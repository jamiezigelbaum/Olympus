/**
 * M0 Test 2a-readers: can one vector copy serve four reader threads, and how fast does a
 * reader see a vector the writer appends?
 *
 * Context: the 2.0 store (lane L1 vectors.ts) has one writer and up to four reading threads, and
 * today every read-only store loads its own copy of every vector on open and never sees vectors
 * written later. This test measures the alternatives on made-up vectors (no user data):
 *
 * Sharing, per arm (Bun worker threads; the same queries from every reader):
 *   one_reader   - one reader on the one copy
 *   four_shared  - four readers on the same copy (SharedArrayBuffer, or Bun.mmap of the vector
 *                  file for engine_f32_mmap; four connections for sqlite-vec and Postgres)
 *   four_private - four readers each loading their own copy (today's behaviour); recorded as
 *                  does_not_fit with needed_gb instead of being run into swap
 *   Records peak process RSS (and PSS on Linux), query p50/p95/p99, and whether the four readers'
 *   top-1 ids equal the single reader's.
 *
 * Freshness, per arm: the four readers keep querying a new vector while the writer appends it
 * (shared buffer row + Atomics length counter; file row under a preallocated mmap + the same
 * counter; sqlite INSERT under WAL; Postgres INSERT commit). Records ms from the append until each
 * reader's query returns it, and whether every reader saw it without reopening anything.
 *
 * Env knobs (workload shape only, never pass marks):
 *   M0_2AR_COUNT (default 1212007), M0_2AR_DIM (768), M0_2AR_QUERIES (200), M0_2AR_READERS (4),
 *   M0_2AR_TRIALS (10), M0_2AR_ARMS = all | inproc | sqlite | pg (comma list), M0_2AR_MEM_MARGIN_GB (1.5),
 *   M0_2AR_CHUNK_BYTES (shrinks SharedArrayBuffer chunks, for proving), M0_PG_URL, M0_SEED.
 */
import { Database } from 'bun:sqlite';
import { createRequire } from 'node:module';
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { freemem, tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { detectArch, detectPlatform, localLog, makeError, writeValidatedResult, type ErrorCode, type SafeError } from '../lib/result-writer.ts';
import { SeededRng } from '../lib/rng.ts';
import { currentRssMb, maxVal, nowMs, percentile, round } from '../lib/stats.ts';
import {
  allocIndex,
  C_GEN,
  C_LEN,
  C_STOP,
  C_TARGET,
  CTRL_WORDS,
  indexBytes,
  IndexViews,
  TOP_K,
  wallMs,
  type IndexBuffers,
  type InprocArm,
} from './test-2a-readers-lib.ts';

const GB = 1024 ** 3;
const COUNT = Number(process.env.M0_2AR_COUNT ?? '1212007');
const DIM = Number(process.env.M0_2AR_DIM ?? '768');
const Q_COUNT = Number(process.env.M0_2AR_QUERIES ?? '200');
const READERS = Number(process.env.M0_2AR_READERS ?? '4');
const TRIALS = Number(process.env.M0_2AR_TRIALS ?? '10');
const MARGIN = Number(process.env.M0_2AR_MEM_MARGIN_GB ?? '1.5') * GB;
const ARMS_SEL = new Set((process.env.M0_2AR_ARMS ?? 'all').split(',').map((s) => s.trim()));
const want = (g: string) => ARMS_SEL.has('all') || ARMS_SEL.has(g);
const CAPACITY = COUNT + TRIALS;
const ROW_BYTES = DIM * 4;
const THREAD_OVERHEAD = 64 * 1024 * 1024; // per worker isolate, for estimates only
const FRESH_TIMEOUT_MS = 180_000;

type Arm = InprocArm | 'sqlite_vec' | 'pgvector_exact' | 'pgvector_hnsw';
type Mode = 'one_reader' | 'four_shared' | 'four_private';
type Mechanism = 'shared_buffer_atomics' | 'file_mmap_atomics' | 'sqlite_wal_next_read' | 'postgres_commit';
type Status = 'ok' | 'failed' | 'does_not_fit' | 'not_available';

interface SharingRow {
  arm: Arm;
  mode: Mode;
  status: Status;
  reason_code: ErrorCode;
  threads: number;
  query_count: number;
  index_bytes: number | null;
  load_ms: number | null;
  baseline_rss_mb: number | null;
  rss_mb: number | null;
  pss_mb: number | null;
  server_rss_mb: number | null;
  p50_ms: number | null;
  p95_ms: number | null;
  p99_ms: number | null;
  results_match_single: boolean | null;
  needed_gb: number | null;
}

interface FreshRow {
  arm: Arm;
  status: Status;
  reason_code: ErrorCode;
  mechanism: Mechanism;
  seen_without_reopen: boolean | null;
  trials: number;
  readers: number;
  missed: number;
  fresh_p50_ms: number | null;
  fresh_p95_ms: number | null;
  fresh_max_ms: number | null;
  scan_p50_ms: number | null;
}

interface Answer {
  arm: Arm;
  one_copy_serves_four: boolean | null;
  fresh_without_reopen: boolean | null;
}

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

function availableBytes(): number {
  try {
    const m = /MemAvailable:\s+(\d+)\s+kB/.exec(readFileSync('/proc/meminfo', 'utf8'));
    if (m) return Number(m[1]) * 1024;
  } catch {}
  return freemem();
}

function pssMb(): number | null {
  try {
    const m = /^Pss:\s+(\d+)\s+kB/m.exec(readFileSync('/proc/self/smaps_rollup', 'utf8'));
    if (m) return round(Number(m[1]) / 1024, 2);
  } catch {}
  return null;
}

/** Sum of VmRSS over local postgres processes (overcounts shared buffers; null when not visible). */
function postgresRssMb(): number | null {
  let kb = 0;
  let seen = false;
  try {
    for (const pid of readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        if (readFileSync(`/proc/${pid}/comm`, 'utf8').trim() !== 'postgres') continue;
        const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
        if (m) {
          kb += Number(m[1]);
          seen = true;
        }
      } catch {}
    }
  } catch {}
  return seen ? round(kb / 1024, 2) : null;
}

class PeakSampler {
  private rss = 0;
  private pss: number | null = null;
  private server: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  constructor(private readonly withServer: boolean) {}
  private tick = () => {
    this.rss = Math.max(this.rss, currentRssMb());
    const p = pssMb();
    if (p !== null) this.pss = Math.max(this.pss ?? 0, p);
    if (this.withServer) {
      const s = postgresRssMb();
      if (s !== null) this.server = Math.max(this.server ?? 0, s);
    }
  };
  start(): void {
    this.tick();
    this.timer = setInterval(this.tick, 250);
  }
  stop(): { rss: number; pss: number | null; server: number | null } {
    if (this.timer) clearInterval(this.timer);
    this.tick();
    return { rss: this.rss, pss: this.pss, server: this.server };
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function gcNow(): void {
  Bun.gc(true);
}

// ---------------------------------------------------------------------------
// Made-up vectors
// ---------------------------------------------------------------------------

/** Writes COUNT unit vectors (xorshift uniform, normalized) and zero-pads the file to CAPACITY rows. */
function generateVectors(path: string, seed: number): void {
  let x = seed >>> 0 || 1;
  const fd = openSync(path, 'w');
  const chunkRows = 8192;
  const buf = new Float32Array(chunkRows * DIM);
  for (let start = 0; start < COUNT; start += chunkRows) {
    const n = Math.min(chunkRows, COUNT - start);
    for (let i = 0; i < n; i++) {
      const base = i * DIM;
      let normSq = 0;
      for (let d = 0; d < DIM; d++) {
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        const v = (x >>> 0) / 2147483648 - 1;
        buf[base + d] = v;
        normSq += v * v;
      }
      const inv = 1 / Math.sqrt(normSq);
      for (let d = 0; d < DIM; d++) buf[base + d]! *= inv;
    }
    writeSync(fd, new Uint8Array(buf.buffer, 0, n * ROW_BYTES), 0, n * ROW_BYTES, start * ROW_BYTES);
  }
  ftruncateSync(fd, CAPACITY * ROW_BYTES);
  closeSync(fd);
}

function readRow(fd: number, id: number): Float32Array {
  const b = Buffer.allocUnsafe(ROW_BYTES);
  readSync(fd, b, 0, ROW_BYTES, id * ROW_BYTES);
  return new Float32Array(b.buffer, b.byteOffset, DIM).slice();
}

function noisyUnit(src: Float32Array, rng: SeededRng, sigma: number): Float32Array {
  const out = new Float32Array(DIM);
  let normSq = 0;
  for (let d = 0; d < DIM; d++) {
    out[d] = src[d]! + sigma * rng.gaussian();
    normSq += out[d]! * out[d]!;
  }
  const inv = 1 / Math.sqrt(normSq);
  for (let d = 0; d < DIM; d++) out[d]! *= inv;
  return out;
}

function randomUnit(rng: SeededRng): Float32Array {
  return noisyUnit(new Float32Array(DIM), rng, 1);
}

// ---------------------------------------------------------------------------
// Reader workers
// ---------------------------------------------------------------------------

type Msg = { type: string; [k: string]: unknown };

class Reader {
  readonly w: Worker;
  private waiters = new Map<string, (m: Msg) => void>();
  onSeen: ((gen: number, at: number) => void) | null = null;
  failed: string | null = null;

  constructor() {
    this.w = new Worker(new URL('./test-2a-readers-worker.ts', import.meta.url).href);
    this.w.onmessage = (ev: MessageEvent) => {
      const m = ev.data as Msg;
      if (m.type === 'seen') {
        this.onSeen?.(m.gen as number, m.at as number);
        return;
      }
      if (m.type === 'error') this.failed = String(m.detail);
      const want = m.type === 'error' ? [...this.waiters.keys()][0] : m.type;
      const fn = want ? this.waiters.get(want) : undefined;
      if (want) this.waiters.delete(want);
      fn?.(m);
    };
    this.w.onerror = (e) => {
      this.failed = String((e as ErrorEvent).message ?? e).slice(0, 200);
      for (const [k, fn] of this.waiters) {
        this.waiters.delete(k);
        fn({ type: 'error' });
      }
    };
  }

  request(msg: Msg, reply: string): Promise<Msg> {
    return new Promise((resolve) => {
      this.waiters.set(reply, resolve);
      this.w.postMessage(msg);
    });
  }

  terminate(): void {
    this.w.terminate();
  }
}

interface Shared {
  ctrlSab: SharedArrayBuffer;
  ctrl: Int32Array;
  qSab: SharedArrayBuffer;
  q: Float32Array;
}

function newShared(len: number): Shared {
  const ctrlSab = new SharedArrayBuffer(CTRL_WORDS * 4);
  const qSab = new SharedArrayBuffer(ROW_BYTES);
  const ctrl = new Int32Array(ctrlSab);
  Atomics.store(ctrl, C_LEN, len);
  return { ctrlSab, ctrl, qSab, q: new Float32Array(qSab) };
}

async function startReaders(n: number, init: (sh: Shared) => Msg, sh: Shared): Promise<{ readers: Reader[]; loadMs: number[]; error: string | null }> {
  const readers = Array.from({ length: n }, () => new Reader());
  const replies = await Promise.all(readers.map((r) => r.request(init(sh), 'ready')));
  const error = replies.find((m) => m.type !== 'ready') ? (readers.find((r) => r.failed)?.failed ?? 'init_failed') : null;
  return { readers, loadMs: replies.map((m) => Number(m.load_ms ?? 0)), error };
}

async function runAll(readers: Reader[]): Promise<{ times: number[]; top1: number[][]; error: string | null }> {
  const replies = await Promise.all(readers.map((r) => r.request({ type: 'run' }, 'ran')));
  if (replies.some((m) => m.type !== 'ran')) return { times: [], top1: [], error: readers.find((r) => r.failed)?.failed ?? 'run_failed' };
  return { times: replies.flatMap((m) => m.times as number[]), top1: replies.map((m) => m.top1 as number[]), error: null };
}

function sameTop1(single: number[] | null, runs: number[][]): boolean | null {
  if (!single) return null;
  return runs.every((r) => r.length === single.length && r.every((id, i) => id === single[i]));
}

/**
 * Freshness: readers query the trial vector continuously; `append` makes it visible.
 * Returns per-reader ms from append to the first query that returned it.
 */
async function freshness(
  readers: Reader[],
  sh: Shared,
  rng: SeededRng,
  append: (id: number, v: Float32Array) => void | Promise<void>,
): Promise<{ samples: number[]; missed: number; scans: number[] }> {
  const samples: number[] = [];
  let missed = 0;
  const gen0 = Atomics.load(sh.ctrl, C_GEN);
  const done = readers.map((r) => r.request({ type: 'fresh', gen0 }, 'fresh_done'));
  for (let t = 0; t < TRIALS; t++) {
    const id = COUNT + t;
    const v = randomUnit(rng);
    const gen = gen0 + t + 1;
    const seen = new Map<Reader, number>();
    let resolveAll: () => void = () => {};
    const all = new Promise<void>((r) => (resolveAll = r));
    for (const r of readers) {
      r.onSeen = (g, at) => {
        if (g !== gen || seen.has(r)) return;
        seen.set(r, at);
        if (seen.size === readers.length) resolveAll();
      };
    }
    sh.q.set(v);
    Atomics.store(sh.ctrl, C_TARGET, id);
    Atomics.store(sh.ctrl, C_GEN, gen);
    Atomics.notify(sh.ctrl, C_GEN);
    await sleep(50 + Math.floor(rng.next() * 150)); // readers are mid-query when the append lands
    await append(id, v);
    const tAppend = wallMs();
    await Promise.race([all, sleep(FRESH_TIMEOUT_MS)]);
    for (const r of readers) {
      const at = seen.get(r);
      if (at === undefined) missed++;
      else samples.push(Math.max(0, at - tAppend));
    }
  }
  Atomics.store(sh.ctrl, C_STOP, 1);
  Atomics.store(sh.ctrl, C_GEN, gen0 + TRIALS + 1);
  Atomics.notify(sh.ctrl, C_GEN);
  const ends = await Promise.all(done);
  for (const r of readers) r.onSeen = null;
  return { samples, missed, scans: ends.flatMap((m) => (m.scans as number[] | undefined) ?? []) };
}

function freshRow(arm: Arm, mechanism: Mechanism, f: { samples: number[]; missed: number; scans: number[] }, readers: number): FreshRow {
  return {
    arm,
    status: 'ok',
    reason_code: 'none',
    mechanism,
    seen_without_reopen: f.missed === 0,
    trials: TRIALS,
    readers,
    missed: f.missed,
    fresh_p50_ms: percentile(f.samples, 50),
    fresh_p95_ms: percentile(f.samples, 95),
    fresh_max_ms: maxVal(f.samples),
    scan_p50_ms: percentile(f.scans, 50),
  };
}

function failedFresh(arm: Arm, mechanism: Mechanism, status: Status, reason: ErrorCode): FreshRow {
  return { arm, status, reason_code: reason, mechanism, seen_without_reopen: null, trials: TRIALS, readers: READERS, missed: 0, fresh_p50_ms: null, fresh_p95_ms: null, fresh_max_ms: null, scan_p50_ms: null };
}

function sharingRow(arm: Arm, mode: Mode, threads: number, p: Partial<SharingRow>): SharingRow {
  return {
    arm,
    mode,
    status: 'ok',
    reason_code: 'none',
    threads,
    query_count: 0,
    index_bytes: null,
    load_ms: null,
    baseline_rss_mb: null,
    rss_mb: null,
    pss_mb: null,
    server_rss_mb: null,
    p50_ms: null,
    p95_ms: null,
    p99_ms: null,
    results_match_single: null,
    needed_gb: null,
    ...p,
  };
}

function timing(times: number[]): Partial<SharingRow> {
  return { query_count: times.length, p50_ms: percentile(times, 50), p95_ms: percentile(times, 95), p99_ms: percentile(times, 99) };
}

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

interface Ctx {
  outDir: string;
  f32File: string;
  workDir: string;
  queries: Float32Array; // flat Q_COUNT x DIM
  rng: SeededRng;
  sharing: SharingRow[];
  fresh: FreshRow[];
  answers: Answer[];
  errors: SafeError[];
  flush: () => void;
}

function answer(ctx: Ctx, arm: Arm, inproc: boolean): void {
  const one = ctx.sharing.find((r) => r.arm === arm && r.mode === 'one_reader');
  const four = ctx.sharing.find((r) => r.arm === arm && r.mode === 'four_shared');
  const f = ctx.fresh.find((r) => r.arm === arm);
  let serves: boolean | null = null;
  if (four?.status === 'ok' && one?.status === 'ok') {
    serves = four.results_match_single === true;
    // In-process: the four readers must not have added another copy's worth of memory.
    // PSS when the OS gives it: four mappings of one file count once there, but four times in RSS.
    const oneMb = one.pss_mb ?? one.rss_mb;
    const fourMb = four.pss_mb ?? four.rss_mb;
    if (serves && inproc && four.index_bytes && oneMb !== null && fourMb !== null) {
      serves = (fourMb - oneMb) * 1024 * 1024 < four.index_bytes / 2;
    }
  }
  ctx.answers.push({ arm, one_copy_serves_four: serves, fresh_without_reopen: f?.status === 'ok' ? f.seen_without_reopen : null });
  ctx.flush();
  console.log(`2a-readers ${arm}: serves_four=${serves} fresh=${f?.seen_without_reopen ?? null}`);
}

// ---------------------------------------------------------------------------
// In-process arms
// ---------------------------------------------------------------------------

async function runInproc(ctx: Ctx, arm: InprocArm): Promise<void> {
  const isMmap = arm === 'engine_f32_mmap';
  const mechanism: Mechanism = isMmap ? 'file_mmap_atomics' : 'shared_buffer_atomics';
  const bytesOne = isMmap ? CAPACITY * ROW_BYTES : indexBytes(arm, DIM, CAPACITY);
  gcNow();
  const avail = availableBytes();
  // The mmap arm's pages are file cache the kernel can drop, so only the shared-buffer arms must fit.
  if (!isMmap && bytesOne + THREAD_OVERHEAD * READERS > avail - MARGIN) {
    const need = round((bytesOne + THREAD_OVERHEAD * READERS) / GB, 2);
    for (const mode of ['one_reader', 'four_shared', 'four_private'] as const) {
      ctx.sharing.push(sharingRow(arm, mode, mode === 'one_reader' ? 1 : READERS, { status: 'does_not_fit', reason_code: 'insufficient_memory', needed_gb: need }));
    }
    ctx.fresh.push(failedFresh(arm, mechanism, 'does_not_fit', 'insufficient_memory'));
    answer(ctx, arm, true);
    return;
  }

  // One copy, loaded once by the main thread.
  let buffers: IndexBuffers | null = null;
  let loadMs: number | null = null;
  if (!isMmap) {
    const t0 = nowMs();
    buffers = allocIndex(arm, DIM, CAPACITY, true);
    new IndexViews(buffers).loadFromFile(ctx.f32File, COUNT);
    loadMs = round(nowMs() - t0, 2);
  }
  let views = buffers ? new IndexViews(buffers) : null;
  const sh = newShared(COUNT);
  const init = (s: Shared): Msg => ({ type: 'init', kind: 'inproc', arm, dim: DIM, count: COUNT, buffers, f32File: ctx.f32File, ctrl: s.ctrlSab, qShared: s.qSab, queries: ctx.queries });

  let single: number[] | null = null;
  for (const mode of ['one_reader', 'four_shared'] as const) {
    const n = mode === 'one_reader' ? 1 : READERS;
    const baseline = currentRssMb();
    const sampler = new PeakSampler(false);
    sampler.start();
    const { readers, loadMs: workerLoad, error } = await startReaders(n, init, sh);
    const run = error ? { times: [], top1: [], error } : await runAll(readers);
    const peak = sampler.stop();
    if (run.error) {
      localLog(ctx.outDir, '2a-readers', `${arm} ${mode}: ${run.error}`);
      ctx.errors.push(makeError('unexpected_error', 'tests/test-2a-readers.ts', 520));
      ctx.sharing.push(sharingRow(arm, mode, n, { status: 'failed', reason_code: 'unexpected_error' }));
      for (const r of readers) r.terminate();
      if (mode === 'four_shared') ctx.fresh.push(failedFresh(arm, mechanism, 'failed', 'unexpected_error'));
      continue;
    }
    if (mode === 'one_reader') single = run.top1[0] ?? null;
    ctx.sharing.push(
      sharingRow(arm, mode, n, {
        ...timing(run.times),
        index_bytes: bytesOne,
        load_ms: loadMs ?? round(maxVal(workerLoad) ?? 0, 2),
        baseline_rss_mb: baseline,
        rss_mb: peak.rss,
        pss_mb: peak.pss,
        results_match_single: mode === 'one_reader' ? true : sameTop1(single, run.top1),
      }),
    );
    ctx.flush();

    if (mode === 'four_shared') {
      // Freshness on the same four readers: the writer (this thread) appends a row, then bumps the counter.
      const fd = openSync(ctx.f32File, 'r+');
      const f = await freshness(readers, sh, ctx.rng, (id, v) => {
        writeSync(fd, new Uint8Array(v.buffer, v.byteOffset, ROW_BYTES), 0, ROW_BYTES, id * ROW_BYTES);
        views?.encode(id, v, 0);
        Atomics.store(sh.ctrl, C_LEN, id + 1);
      });
      closeSync(fd);
      ctx.fresh.push(freshRow(arm, mechanism, f, READERS));
      ctx.flush();
    }
    for (const r of readers) r.terminate();
  }
  buffers = null;
  views = null;
  await sleep(500); // let terminated readers release the shared buffers
  gcNow();

  // Today's behaviour: each reader loads its own copy.
  if (!isMmap) {
    const bytesPrivate = indexBytes(arm, DIM, COUNT);
    const need = currentRssMb() * 1024 * 1024 + READERS * (bytesPrivate + THREAD_OVERHEAD);
    if (need > availableBytes() + currentRssMb() * 1024 * 1024 - MARGIN) {
      ctx.sharing.push(sharingRow(arm, 'four_private', READERS, { status: 'does_not_fit', reason_code: 'insufficient_memory', index_bytes: bytesPrivate, needed_gb: round(need / GB, 2) }));
    } else {
      const shP = newShared(COUNT);
      const baseline = currentRssMb();
      const sampler = new PeakSampler(false);
      sampler.start();
      const initP = (s: Shared): Msg => ({ type: 'init', kind: 'inproc', arm, dim: DIM, count: COUNT, buffers: null, f32File: ctx.f32File, ctrl: s.ctrlSab, qShared: s.qSab, queries: ctx.queries });
      const { readers, loadMs: workerLoad, error } = await startReaders(READERS, initP, shP);
      const run = error ? { times: [], top1: [], error } : await runAll(readers);
      const peak = sampler.stop();
      for (const r of readers) r.terminate();
      if (run.error) {
        localLog(ctx.outDir, '2a-readers', `${arm} four_private: ${run.error}`);
        ctx.sharing.push(sharingRow(arm, 'four_private', READERS, { status: 'failed', reason_code: 'unexpected_error' }));
      } else {
        ctx.sharing.push(
          sharingRow(arm, 'four_private', READERS, {
            ...timing(run.times),
            index_bytes: bytesPrivate,
            load_ms: round(maxVal(workerLoad) ?? 0, 2),
            baseline_rss_mb: baseline,
            rss_mb: peak.rss,
            pss_mb: peak.pss,
            results_match_single: sameTop1(single, run.top1),
            needed_gb: round(need / GB, 2),
          }),
        );
      }
    }
    gcNow();
  }
  answer(ctx, arm, true);
}

// ---------------------------------------------------------------------------
// sqlite-vec: four connections in four Bun worker threads, WAL
// ---------------------------------------------------------------------------

function customSqlitePath(): string | null {
  if (process.platform !== 'darwin') return null;
  for (const p of ['/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib', '/usr/local/opt/sqlite/lib/libsqlite3.dylib']) if (existsSync(p)) return p;
  return null;
}

async function runSqliteVec(ctx: Ctx): Promise<void> {
  const arm: Arm = 'sqlite_vec';
  const mechanism: Mechanism = 'sqlite_wal_next_read';
  let extPath: string;
  const custom = customSqlitePath();
  let db: Database;
  const dbPath = join(ctx.workDir, 'vec.sqlite');
  const t0 = nowMs();
  try {
    if (custom) Database.setCustomSQLite(custom);
    const require = createRequire(import.meta.url);
    extPath = (require('sqlite-vec') as { getLoadablePath: () => string }).getLoadablePath();
    db = new Database(dbPath);
    db.loadExtension(extPath);
  } catch (err) {
    localLog(ctx.outDir, '2a-readers', `sqlite-vec load: ${String(err)}`);
    for (const mode of ['one_reader', 'four_shared'] as const) ctx.sharing.push(sharingRow(arm, mode, mode === 'one_reader' ? 1 : READERS, { status: 'not_available', reason_code: 'extension_load_failed' }));
    ctx.fresh.push(failedFresh(arm, mechanism, 'not_available', 'extension_load_failed'));
    answer(ctx, arm, false);
    return;
  }
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  db.exec(`CREATE VIRTUAL TABLE vec_items USING vec0(embedding float[${DIM}] distance_metric=cosine)`);
  const ins = db.prepare('INSERT INTO vec_items(rowid, embedding) VALUES (?, ?)');
  const fd = openSync(ctx.f32File, 'r');
  const chunkRows = 4096;
  const buf = Buffer.allocUnsafe(chunkRows * ROW_BYTES);
  const tx = db.transaction((start: number, n: number) => {
    for (let i = 0; i < n; i++) ins.run(start + i, buf.subarray(i * ROW_BYTES, (i + 1) * ROW_BYTES));
  });
  for (let start = 0; start < COUNT; start += chunkRows) {
    const n = Math.min(chunkRows, COUNT - start);
    readSync(fd, buf, 0, n * ROW_BYTES, start * ROW_BYTES);
    tx(start, n);
  }
  closeSync(fd);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const loadMs = round(nowMs() - t0, 2);
  const size = statSync(dbPath).size;

  const sh = newShared(COUNT);
  const init = (s: Shared): Msg => ({ type: 'init', kind: 'sqlite', dim: DIM, dbPath, extPath, customSqlite: custom, ctrl: s.ctrlSab, qShared: s.qSab, queries: ctx.queries });
  let single: number[] | null = null;
  for (const mode of ['one_reader', 'four_shared'] as const) {
    const n = mode === 'one_reader' ? 1 : READERS;
    gcNow();
    const baseline = currentRssMb();
    const sampler = new PeakSampler(false);
    sampler.start();
    const { readers, error } = await startReaders(n, init, sh);
    const run = error ? { times: [], top1: [], error } : await runAll(readers);
    const peak = sampler.stop();
    if (run.error) {
      localLog(ctx.outDir, '2a-readers', `sqlite_vec ${mode}: ${run.error}`);
      ctx.sharing.push(sharingRow(arm, mode, n, { status: 'failed', reason_code: 'sqlite_query_failed' }));
      for (const r of readers) r.terminate();
      if (mode === 'four_shared') ctx.fresh.push(failedFresh(arm, mechanism, 'failed', 'sqlite_query_failed'));
      continue;
    }
    if (mode === 'one_reader') single = run.top1[0] ?? null;
    ctx.sharing.push(
      sharingRow(arm, mode, n, {
        ...timing(run.times),
        index_bytes: size,
        load_ms: loadMs,
        baseline_rss_mb: baseline,
        rss_mb: peak.rss,
        pss_mb: peak.pss,
        results_match_single: mode === 'one_reader' ? true : sameTop1(single, run.top1),
      }),
    );
    ctx.flush();
    if (mode === 'four_shared') {
      // Writer: this thread's connection, one autocommit INSERT per trial; readers keep their connections.
      const f = await freshness(readers, sh, ctx.rng, (id, v) => {
        ins.run(id, new Uint8Array(v.buffer, v.byteOffset, ROW_BYTES));
      });
      ctx.fresh.push(freshRow(arm, mechanism, f, READERS));
      ctx.flush();
    }
    for (const r of readers) r.terminate();
  }
  db.close();
  rmSync(dbPath, { force: true });
  for (const s of ['-wal', '-shm']) rmSync(dbPath + s, { force: true });
  answer(ctx, arm, false);
}

// ---------------------------------------------------------------------------
// Postgres 17 + pgvector: four connections (1x only, last)
// ---------------------------------------------------------------------------

function vecText(v: ArrayLike<number>): string {
  return `[${Array.from(v, (x) => x.toFixed(6)).join(',')}]`;
}

async function runPg(ctx: Ctx): Promise<void> {
  const arms = ['pgvector_exact', 'pgvector_hnsw'] as const;
  const mechanism: Mechanism = 'postgres_commit';
  const url = process.env.M0_PG_URL?.trim();
  const unavailable = (arm: Arm, reason: ErrorCode, status: Status = 'not_available') => {
    for (const mode of ['one_reader', 'four_shared'] as const) {
      if (!ctx.sharing.some((r) => r.arm === arm && r.mode === mode)) ctx.sharing.push(sharingRow(arm, mode, mode === 'one_reader' ? 1 : READERS, { status, reason_code: reason }));
    }
    if (!ctx.fresh.some((r) => r.arm === arm)) ctx.fresh.push(failedFresh(arm, mechanism, status, reason));
    if (!ctx.answers.some((a) => a.arm === arm)) answer(ctx, arm, false);
  };
  if (!url) {
    for (const arm of arms) unavailable(arm, 'postgres_unavailable');
    return;
  }
  const tbl = `m0_readers_${process.pid}`;
  const writer = new pg.Client({ connectionString: url });
  const clients: pg.Client[] = [];
  try {
    await writer.connect();
    await writer.query('CREATE EXTENSION IF NOT EXISTS vector');
    await writer.query(`DROP TABLE IF EXISTS ${tbl}`);
    await writer.query(`CREATE TABLE ${tbl} (id INTEGER PRIMARY KEY, embedding vector(${DIM}) NOT NULL)`);
    const t0 = nowMs();
    const fd = openSync(ctx.f32File, 'r');
    const batch = 500;
    const buf = Buffer.allocUnsafe(batch * ROW_BYTES);
    for (let start = 0; start < COUNT; start += batch) {
      const n = Math.min(batch, COUNT - start);
      readSync(fd, buf, 0, n * ROW_BYTES, start * ROW_BYTES);
      const f32 = new Float32Array(buf.buffer, buf.byteOffset, n * DIM);
      const values: string[] = [];
      for (let i = 0; i < n; i++) values.push(`(${start + i},'${vecText(f32.subarray(i * DIM, (i + 1) * DIM))}')`);
      await writer.query(`INSERT INTO ${tbl} (id, embedding) VALUES ${values.join(',')}`);
    }
    closeSync(fd);
    await writer.query(`VACUUM ANALYZE ${tbl}`);
    const loadMs = round(nowMs() - t0, 2);
    for (let i = 0; i < READERS; i++) {
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      clients.push(c);
    }
    const qTexts = Array.from({ length: Q_COUNT }, (_, qi) => vecText(ctx.queries.subarray(qi * DIM, (qi + 1) * DIM)));
    const sql = `SELECT id FROM ${tbl} ORDER BY embedding <=> $1::vector LIMIT ${TOP_K}`;

    for (const arm of arms) {
      let indexMs: number | null = null;
      if (arm === 'pgvector_hnsw') {
        const memGb = Math.max(1, Math.min(6, Math.floor((availableBytes() - MARGIN) / GB) - 1));
        const ti = nowMs();
        await writer.query(`SET maintenance_work_mem = '${memGb}GB'`);
        await writer.query('SET max_parallel_maintenance_workers = 0'); // the container's 64 MB /dev/shm cannot hold a parallel build
        await writer.query(`CREATE INDEX ${tbl}_hnsw ON ${tbl} USING hnsw (embedding vector_cosine_ops)`);
        await writer.query(`ANALYZE ${tbl}`);
        indexMs = round(nowMs() - ti, 2);
      }
      for (const c of clients) {
        if (arm === 'pgvector_exact') await c.query('SET enable_indexscan = off; SET enable_bitmapscan = off');
        else await c.query('SET enable_indexscan = on; SET enable_bitmapscan = on; SET hnsw.ef_search = 100');
      }
      const size = Number((await writer.query(`SELECT pg_total_relation_size('${tbl}') AS sz`)).rows[0]?.sz ?? 0);
      let single: number[] | null = null;
      for (const mode of ['one_reader', 'four_shared'] as const) {
        const use = mode === 'one_reader' ? clients.slice(0, 1) : clients;
        const sampler = new PeakSampler(true);
        sampler.start();
        const baseline = currentRssMb();
        const perClient = await Promise.all(
          use.map(async (c) => {
            const times: number[] = [];
            const top1: number[] = [];
            for (const q of qTexts) {
              const ts = nowMs();
              const res = await c.query(sql, [q]);
              times.push(nowMs() - ts);
              top1.push(Number(res.rows[0]?.id ?? -1));
            }
            return { times, top1 };
          }),
        );
        const peak = sampler.stop();
        if (mode === 'one_reader') single = perClient[0]!.top1;
        ctx.sharing.push(
          sharingRow(arm, mode, use.length, {
            ...timing(perClient.flatMap((p) => p.times)),
            index_bytes: size,
            load_ms: indexMs ?? loadMs,
            baseline_rss_mb: baseline,
            rss_mb: peak.rss,
            pss_mb: peak.pss,
            server_rss_mb: peak.server,
            results_match_single: mode === 'one_reader' ? true : sameTop1(single, perClient.map((p) => p.top1)),
          }),
        );
        ctx.flush();
      }

      // Freshness: four reader connections poll; the writer connection inserts and commits.
      const samples: number[] = [];
      const scans: number[] = [];
      let missed = 0;
      for (let t = 0; t < TRIALS; t++) {
        const id = COUNT + t + (arm === 'pgvector_hnsw' ? TRIALS : 0);
        const v = randomUnit(ctx.rng);
        const vt = vecText(v);
        let tAppend = Number.POSITIVE_INFINITY;
        const deadline = nowMs() + FRESH_TIMEOUT_MS;
        const polls = clients.map(async (c) => {
          while (nowMs() < deadline) {
            const ts = nowMs();
            const res = await c.query(sql, [vt]);
            scans.push(nowMs() - ts);
            if (res.rows.some((r) => Number(r.id) === id)) return nowMs();
          }
          return null;
        });
        await sleep(50 + Math.floor(ctx.rng.next() * 150));
        await writer.query(`INSERT INTO ${tbl} (id, embedding) VALUES ($1, $2::vector)`, [id, vt]);
        tAppend = nowMs();
        for (const at of await Promise.all(polls)) {
          if (at === null) missed++;
          else samples.push(Math.max(0, at - tAppend));
        }
      }
      ctx.fresh.push(freshRow(arm, mechanism, { samples, missed, scans }, READERS));
      answer(ctx, arm, false);
    }
  } catch (err) {
    localLog(ctx.outDir, '2a-readers', `pgvector: ${String(err)}`);
    ctx.errors.push(makeError('postgres_unavailable', 'tests/test-2a-readers.ts', 700));
    for (const arm of arms) unavailable(arm, 'postgres_unavailable', 'failed');
  } finally {
    try {
      await writer.query(`DROP TABLE IF EXISTS ${tbl}`);
    } catch {}
    for (const c of [...clients, writer]) {
      try {
        await c.end();
      } catch {}
    }
  }
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const t0 = nowMs();
  const dataDir = process.argv[2];
  const outDir = process.argv[3];
  if (!dataDir || !outDir) {
    console.error('Usage: bun tests/test-2a-readers.ts <data-dir> <out-dir>');
    process.exit(2);
  }
  const seed = Number(process.env.M0_SEED ?? '20261208');
  const rng = new SeededRng(seed);
  const errors: SafeError[] = [];
  const workDir = join(tmpdir(), `m0-2ar-${process.pid}-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });
  const availStart = round(availableBytes() / GB, 2);

  const sharing: SharingRow[] = [];
  const fresh: FreshRow[] = [];
  const answers: Answer[] = [];
  const write = (status: 'ok' | 'partial' | 'failed') =>
    writeValidatedResult(outDir, '2a-readers', {
      test_id: '2a-readers' as const,
      status,
      data_mode: 'synthetic' as const,
      platform: detectPlatform(),
      arch: detectArch(),
      seed,
      elapsed_ms: round(nowMs() - t0, 2),
      errors,
      vector_count: COUNT,
      vector_dim: DIM,
      query_count: Q_COUNT,
      reader_threads: READERS,
      fresh_trials: TRIALS,
      available_gb_at_start: availStart,
      sharing,
      freshness: fresh,
      answers,
    });

  try {
    const f32File = join(workDir, 'vectors.f32');
    const tg = nowMs();
    generateVectors(f32File, seed);
    console.log(`2a-readers: generated ${COUNT} x ${DIM} in ${Math.round(nowMs() - tg)} ms`);
    const fd = openSync(f32File, 'r');
    const queries = new Float32Array(Q_COUNT * DIM);
    for (let qi = 0; qi < Q_COUNT; qi++) queries.set(noisyUnit(readRow(fd, rng.int(COUNT)), rng, 0.02), qi * DIM);
    closeSync(fd);
    const ctx: Ctx = { outDir, f32File, workDir, queries, rng, sharing, fresh, answers, errors, flush: () => write('partial') };
    write('partial');

    if (want('inproc')) for (const arm of ['engine_f32', 'engine_f32_mmap', 'engine_int8', 'engine_binary_rescore', 'engine_mrl256_rescore'] as const) await runInproc(ctx, arm);
    if (want('sqlite')) await runSqliteVec(ctx);
    if (want('pg')) await runPg(ctx);
    write(sharing.length > 0 ? 'ok' : 'failed');
    console.log(`Test 2a-readers complete: sharing rows=${sharing.length}, freshness rows=${fresh.length}`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
