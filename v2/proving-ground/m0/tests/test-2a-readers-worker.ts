/**
 * Reader thread (Bun Worker) for Test 2a-readers.
 *
 * init  -> attach to the shared index (SharedArrayBuffers), map the vector file (mmap arm),
 *          load a private copy from the file, or open a sqlite-vec connection; reply 'ready'.
 * run   -> run every query over the rows the shared length counter allows; reply times and top-1 ids.
 * fresh -> for each freshness trial (shared generation counter), query the trial's vector until
 *          the result returns its id, reply 'seen' with the wall time; stop on the stop word.
 * The reader never reopens, reloads or remaps anything after init.
 */
import { Database } from 'bun:sqlite';
import {
  allocIndex,
  C_GEN,
  C_LEN,
  C_STOP,
  C_TARGET,
  containsId,
  IndexViews,
  Searcher,
  TOP_K,
  wallMs,
  type IndexBuffers,
  type InprocArm,
} from './test-2a-readers-lib.ts';

const self_ = globalThis as unknown as {
  onmessage: ((ev: MessageEvent) => void) | null;
  postMessage: (msg: unknown) => void;
};

interface InitInproc {
  type: 'init';
  kind: 'inproc';
  arm: InprocArm;
  dim: number;
  count: number;
  buffers: IndexBuffers | null; // null = load a private copy
  f32File: string;
  ctrl: SharedArrayBuffer;
  qShared: SharedArrayBuffer;
  queries: Float32Array;
}
interface InitSqlite {
  type: 'init';
  kind: 'sqlite';
  dim: number;
  dbPath: string;
  extPath: string;
  customSqlite: string | null;
  ctrl: SharedArrayBuffer;
  qShared: SharedArrayBuffer;
  queries: Float32Array;
}

let ctrl: Int32Array;
let qShared: Float32Array;
let queries: Float32Array;
let dim = 0;
let search: (q: Float32Array) => number[] = () => [];

function topIds(r: { ids: Int32Array; len: number }): number[] {
  return Array.from(r.ids.subarray(0, r.len));
}

function init(m: InitInproc | InitSqlite): number {
  const t0 = performance.now();
  ctrl = new Int32Array(m.ctrl);
  qShared = new Float32Array(m.qShared);
  queries = m.queries;
  dim = m.dim;
  if (m.kind === 'sqlite') {
    if (m.customSqlite) {
      try {
        Database.setCustomSQLite(m.customSqlite);
      } catch {}
    }
    const db = new Database(m.dbPath);
    db.loadExtension(m.extPath);
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA query_only = 1;');
    const stmt = db.query(`SELECT rowid AS id FROM vec_items WHERE embedding MATCH ? AND k = ${TOP_K}`);
    search = (q) => (stmt.all(new Uint8Array(q.buffer, q.byteOffset, q.byteLength)) as Array<{ id: number }>).map((r) => Number(r.id));
    return performance.now() - t0;
  }
  let searcher: Searcher;
  if (m.arm === 'engine_f32_mmap') {
    const mapped = Bun.mmap(m.f32File, { shared: true });
    const f32 = new Float32Array(mapped.buffer, mapped.byteOffset, Math.floor(mapped.byteLength / 4));
    searcher = new Searcher(m.arm, m.dim, null, f32, m.f32File);
  } else {
    let buffers = m.buffers;
    let views: IndexViews;
    if (buffers) {
      views = new IndexViews(buffers);
    } else {
      buffers = allocIndex(m.arm, m.dim, m.count, false);
      views = new IndexViews(buffers);
      views.loadFromFile(m.f32File, m.count);
    }
    searcher = new Searcher(m.arm, m.dim, views, null, m.f32File);
  }
  search = (q) => topIds(searcher.search(q, Atomics.load(ctrl, C_LEN)));
  return performance.now() - t0;
}

function runQueries(): { times: number[]; top1: number[] } {
  const times: number[] = [];
  const top1: number[] = [];
  const qCount = queries.length / dim;
  for (let qi = 0; qi < qCount; qi++) {
    const q = queries.subarray(qi * dim, (qi + 1) * dim);
    const t0 = performance.now();
    const ids = search(q);
    times.push(performance.now() - t0);
    top1.push(ids[0] ?? -1);
  }
  return { times, top1 };
}

/** gen0 is the generation before the first trial (sent with the message, so no trial is missed). */
function freshLoop(gen0: number): number[] {
  const scans: number[] = [];
  let lastGen = gen0;
  while (Atomics.load(ctrl, C_STOP) === 0) {
    Atomics.wait(ctrl, C_GEN, lastGen, 500);
    const gen = Atomics.load(ctrl, C_GEN);
    if (gen === lastGen) continue;
    lastGen = gen;
    const target = Atomics.load(ctrl, C_TARGET);
    const q = new Float32Array(qShared).slice();
    while (Atomics.load(ctrl, C_STOP) === 0 && Atomics.load(ctrl, C_GEN) === gen) {
      const t0 = performance.now();
      const ids = search(q);
      scans.push(performance.now() - t0);
      if (containsId(ids, target)) {
        self_.postMessage({ type: 'seen', gen, at: wallMs() });
        break;
      }
    }
  }
  return scans;
}

self_.onmessage = (ev: MessageEvent) => {
  const m = ev.data as { type: string };
  try {
    if (m.type === 'init') self_.postMessage({ type: 'ready', load_ms: init(m as InitInproc | InitSqlite) });
    else if (m.type === 'run') self_.postMessage({ type: 'ran', ...runQueries() });
    else if (m.type === 'fresh') self_.postMessage({ type: 'fresh_done', scans: freshLoop((m as unknown as { gen0: number }).gen0) });
  } catch (err) {
    self_.postMessage({ type: 'error', detail: String(err).slice(0, 200) });
  }
};
