/**
 * M0 Test 7: Reranker speed (Qwen3-Reranker-0.6B on 20, 50 and 100 pieces, and the same 50
 * cut to their first M0_7_CUT_CHARS characters, default 1,200), plus one count: over a seeded
 * set of asks (M0_7_TOP10_QUERIES, default 20), on how many does reranking change which items
 * are in the first ten of the order it starts from.
 *
 * The asks: test 7 has no practice asks of its own, so each is built from a drawn item's own
 * title (or, with no usable title, the first 8 to 16 words of its first piece), by seeded draw.
 * The order it starts from is v1's lexical list for that ask (FTS5 bm25 with v1's title weight,
 * best piece per item; no ask embedding here, so merge_mode is lexical_only), over the store's
 * own connector_store_fts, or a temporary FTS5 index built the same way where a store has none
 * (made-up data). The first M0_7_TOP10_CANDIDATES (default 50) items are reranked. Only counts
 * and timings are recorded; no ask, title or piece text.
 *
 * - On real data (<data-dir> without .synthetic-marker): samples 100 real
 *   text chunks via seeded draw (recording length stats only, never text).
 * - On synthetic data / test-mac (or M0_7_SYNTHETIC=1): generates 100 made-up
 *   passages matching target lengths (M0_7_LENGTH_TARGET_P50 / P95).
 *
 * Execution backends:
 *   1. Real llama-server (--reranking --pooling rank) with Qwen3-Reranker-0.6B GGUF
 *      (discovered via M0_RERANKER_GGUF or <data-dir>/models/reranker/*.gguf).
 *   2. External command hook (M0_RERANKER_CMD) for Python/MLX/ONNX runners on test-mac.
 *   3. Synthetic stub ONLY when data_mode === 'synthetic' and no GGUF is installed.
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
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
import { maxVal, minVal, nowMs, peakRssMb, percentile, round } from '../lib/stats.ts';
import { discoverAllStoreFiles } from '../lib/v1-discover.ts';
import { openV1ReadOnly, tableExists } from '../lib/v1-sql.ts';
import { Database } from 'bun:sqlite';

const SERVER_CTX = Number(process.env.M0_7_CTX ?? '8192');
// A whole piece (up to ~4,000 chars, plus the ask and the reranker's template) must fit one
// micro-batch: rank pooling cannot split a sequence across micro-batches.
const SERVER_BATCH = Number(process.env.M0_7_BATCH ?? '4096');
// 0 means no limit of our own (Bun's 300 s fetch limit stays off either way).
const CALL_TIMEOUT_S = Number(process.env.M0_7_CALL_TIMEOUT_SEC ?? '3600');
const CUT_CHARS = Math.max(1, Number(process.env.M0_7_CUT_CHARS ?? '1200'));
const TOP10_QUERIES = Math.max(0, Number(process.env.M0_7_TOP10_QUERIES ?? '20'));
const TOP10_CANDIDATES = Math.max(11, Number(process.env.M0_7_TOP10_CANDIDATES ?? '50'));
// v1's connector_store_fts title weight (CONNECTOR_STORE_FTS_TITLE_WEIGHT at the v1-archive tag).
const V1_FTS_TITLE_WEIGHT = 1.5;

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function findLlamaServer(dataDir: string): string | null {
  if (process.env.M0_LLAMA_SERVER_BIN && existsSync(process.env.M0_LLAMA_SERVER_BIN)) {
    return process.env.M0_LLAMA_SERVER_BIN;
  }
  const reasoningDir = join(dataDir, 'models', 'built-in-reasoning');
  if (existsSync(reasoningDir)) {
    for (const entry of readdirSync(reasoningDir)) {
      if (entry.startsWith('llama.cpp-')) {
        const bin = join(reasoningDir, entry, 'llama-server');
        if (existsSync(bin)) return bin;
      }
    }
  }
  const pathDirs = (process.env.PATH ?? '').split(':');
  for (const d of pathDirs) {
    const bin = join(d, 'llama-server');
    if (existsSync(bin)) return bin;
  }
  return null;
}

function findRerankerGguf(dataDir: string): string | null {
  if (process.env.M0_RERANKER_GGUF && existsSync(process.env.M0_RERANKER_GGUF)) {
    return process.env.M0_RERANKER_GGUF;
  }
  const dirs = [
    join(dataDir, 'models', 'reranker'),
    join(dataDir, 'models', 'built-in-embedding', 'reranker'),
  ];
  for (const d of dirs) {
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d)) {
      if (f.toLowerCase().includes('rerank') && f.endsWith('.gguf')) return join(d, f);
    }
  }
  return null;
}

function generateMadeUpPassages(rng: SeededRng, count: number): string[] {
  const targetP50 = Number(process.env.M0_7_LENGTH_TARGET_P50 ?? '420');
  const targetP95 = Number(process.env.M0_7_LENGTH_TARGET_P95 ?? '1600');
  const vocab = [
    'schedule', 'meeting', 'invoice', 'project', 'document', 'architecture', 'review',
    'timeline', 'summary', 'database', 'storage', 'migration', 'proposal', 'deliverable',
    'message', 'channel', 'backup', 'report', 'budget', 'contract', 'design', 'search',
  ];
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    // Log-normal-ish spread around targetP50..targetP95
    const u = rng.next();
    const targetLen = u > 0.85 ? Math.round(targetP95 * (0.8 + 0.4 * rng.next())) : Math.round(targetP50 * (0.4 + 1.4 * rng.next()));
    const words: string[] = [];
    let len = 0;
    while (len < targetLen) {
      const w = vocab[rng.int(vocab.length)]!;
      words.push(w);
      len += w.length + 1;
    }
    out.push(words.join(' '));
  }
  return out;
}

function sampleRealPassages(dataDir: string, rng: SeededRng, count: number, outDir: string, errors: SafeError[]): string[] {
  const pool: string[] = [];
  for (const sf of discoverAllStoreFiles(dataDir)) {
    try {
      const db = openV1ReadOnly(sf.dbPath);
      try {
        if (!tableExists(db, 'chunks')) continue;
        const rows = db
          .query(`SELECT bounded_text FROM chunks WHERE LENGTH(TRIM(bounded_text)) > 20 LIMIT 2000`)
          .all() as Array<{ bounded_text: string }>;
        for (const r of rows) pool.push(r.bounded_text);
      } finally {
        db.close();
      }
    } catch (err) {
      localLog(outDir, '7', `chunk scan error (${sf.source}): ${String(err)}`);
      errors.push(makeError('sqlite_query_failed', 'tests/test-7.ts', 149));
    }
  }
  if (pool.length === 0) return [];
  return rng.sample(pool, Math.min(count, pool.length));
}

type RerankCall = (query: string, docs: string[]) => Promise<{ ms: number; order: number[] }>;

interface RerankerHandle {
  ok: boolean;
  loadMs: number;
  device: 'cpu' | 'gpu' | 'metal' | 'unknown';
  errorCode: ErrorCode;
  call: RerankCall;
  callsDone: () => number;
  stop: () => Promise<void>;
}

const orderByScore = (scores: Array<{ index: number; score: number }>, n: number): number[] => {
  const seen = new Set<number>();
  const order = [...scores].sort((a, b) => b.score - a.score || a.index - b.index).map((r) => r.index);
  for (const i of order) seen.add(i);
  for (let i = 0; i < n; i++) if (!seen.has(i)) order.push(i);
  return order;
};

async function startLlamaServer(llamaBin: string, ggufPath: string, outDir: string): Promise<RerankerHandle> {
  const port = await getFreePort();
  const useGpu = process.platform === 'darwin' ? '99' : process.env.M0_LLAMA_NGL ?? '0';
  const device: 'cpu' | 'gpu' | 'metal' = process.platform === 'darwin' ? 'metal' : useGpu !== '0' ? 'gpu' : 'cpu';

  const tStart = nowMs();
  let callsDone = 0;
  const proc = spawn(
    llamaBin,
    [
      '--model', ggufPath,
      '--reranking',
      '--pooling', 'rank',
      '--host', '127.0.0.1',
      '--port', String(port),
      '--ctx-size', String(SERVER_CTX),
      '--batch-size', String(SERVER_BATCH),
      '--ubatch-size', String(SERVER_BATCH),
      '--n-gpu-layers', useGpu,
      '--no-webui',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  proc.stderr.on('data', (d: Buffer) => localLog(outDir, '7', `llama-server: ${d.toString('utf8').trim().slice(0, 200)}`));
  const stop = async () => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    proc.kill('SIGTERM');
    await new Promise((r) => proc.on('close', r));
  };

  const call: RerankCall = async (query, docs) => {
    const t0 = nowMs();
    const body = JSON.stringify({ model: 'qwen3-reranker', query, documents: docs });
    // Bun's fetch gives up after 300 s by default; a CPU-only rerank of 100 real pieces takes
    // longer than that, so the default is off and the bound is our own, explicit one (0 = none).
    const post = (path: string) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        timeout: false,
        ...(CALL_TIMEOUT_S > 0 ? { signal: AbortSignal.timeout(CALL_TIMEOUT_S * 1000) } : {}),
      } as RequestInit);
    let res = await post('/v1/rerank');
    if (res.status === 404) res = await post('/reranking');
    if (!res.ok) throw new Error(`http_${res.status}`);
    const json = (await res.json()) as { results?: Array<{ index: number; relevance_score?: number; score?: number }> };
    const ms = nowMs() - t0;
    callsDone++;
    const scores = (json.results ?? []).map((r) => ({ index: r.index, score: Number(r.relevance_score ?? r.score ?? 0) }));
    return { ms, order: orderByScore(scores, docs.length) };
  };

  const fail = (code: ErrorCode, loadMs = 0): RerankerHandle => ({
    ok: false, loadMs, device, errorCode: code, call, callsDone: () => callsDone, stop,
  });
  // Poll local loopback health until ready (max 60s)
  const deadline = nowMs() + 60_000;
  let ready = false;
  while (nowMs() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // still booting
    }
    await Bun.sleep(200);
  }
  if (!ready) {
    await stop();
    return fail('helper_timeout');
  }
  return { ok: true, loadMs: nowMs() - tStart, device, errorCode: 'none', call, callsDone: () => callsDone, stop };
}

function syntheticStubReranker(): RerankerHandle {
  let callsDone = 0;
  const call: RerankCall = async (query, docs) => {
    const t0 = nowMs();
    const qTerms = new Set(query.toLowerCase().split(/\s+/));
    const scores = docs.map((d, index) => {
      let acc = 0;
      for (const w of d.toLowerCase().split(/\s+/)) if (qTerms.has(w)) acc++;
      return { index, score: acc / Math.sqrt(1 + d.length) };
    });
    callsDone++;
    return { ms: nowMs() - t0, order: orderByScore(scores, docs.length) };
  };
  return { ok: true, loadMs: 0.1, device: 'cpu', errorCode: 'none', call, callsDone: () => callsDone, stop: async () => {} };
}

const errorCodeOf = (err: unknown): ErrorCode => {
  const name = err instanceof Error ? err.name : '';
  return name === 'TimeoutError' || name === 'AbortError' ? 'helper_timeout' : 'helper_protocol_error';
};

// ---- Top-ten count: asks built from item titles or first words, v1's lexical order ----

interface Top10Ask {
  query: string;
  candidates: Array<{ itemPk: number; text: string }>;
}

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function ftsTerms(words: string[]): string {
  return [...new Set(words.filter((w) => w.length >= 2))].slice(0, 16).map((w) => `"${w}"`).join(' OR ');
}

/** A store handle with a connector_store_fts table: the store's own, or a temporary copy built the v1 way. */
function openLexical(dbPath: string): { db: Database; temp: boolean; close: () => void } | null {
  const store = openV1ReadOnly(dbPath);
  if (!tableExists(store, 'items') || !tableExists(store, 'chunks')) {
    store.close();
    return null;
  }
  if (tableExists(store, 'connector_store_fts')) return { db: store, temp: false, close: () => store.close() };
  const mem = new Database(':memory:');
  mem.exec(`CREATE TABLE items (item_pk INTEGER PRIMARY KEY, title TEXT, tombstoned INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE chunks (chunk_pk INTEGER PRIMARY KEY, item_pk INTEGER NOT NULL, chunk_index INTEGER NOT NULL, bounded_text TEXT NOT NULL);
            CREATE VIRTUAL TABLE connector_store_fts USING fts5(title, bounded_text, item_pk UNINDEXED, chunk_pk UNINDEXED, tokenize = 'porter unicode61');`);
  const cap = 20_000;
  const items = store.query(`SELECT item_pk, title, tombstoned FROM items LIMIT ${cap}`).all() as Array<{ item_pk: number; title: string | null; tombstoned: number }>;
  const chunks = store
    .query(`SELECT chunk_pk, item_pk, chunk_index, bounded_text FROM chunks WHERE item_pk IN (SELECT item_pk FROM items LIMIT ${cap})`)
    .all() as Array<{ chunk_pk: number; item_pk: number; chunk_index: number; bounded_text: string }>;
  store.close();
  const titles = new Map(items.map((i) => [i.item_pk, i.title]));
  mem.transaction(() => {
    const ii = mem.prepare('INSERT INTO items VALUES (?, ?, ?)');
    for (const i of items) ii.run(i.item_pk, i.title, i.tombstoned);
    const ic = mem.prepare('INSERT INTO chunks VALUES (?, ?, ?, ?)');
    const ifts = mem.prepare('INSERT INTO connector_store_fts (title, bounded_text, item_pk, chunk_pk) VALUES (?, ?, ?, ?)');
    for (const c of chunks) {
      ic.run(c.chunk_pk, c.item_pk, c.chunk_index, c.bounded_text);
      ifts.run(titles.get(c.item_pk) ?? null, c.bounded_text, c.item_pk, c.chunk_pk);
    }
  })();
  return { db: mem, temp: true, close: () => mem.close() };
}

function buildTop10Asks(
  dataDir: string,
  rng: SeededRng,
  wanted: number,
  candidates: number,
  outDir: string,
  errors: SafeError[],
): { asks: Top10Ask[]; skipped: number; index: 'store_fts' | 'temp_fts' | 'none' } {
  const asks: Top10Ask[] = [];
  let skipped = 0;
  let index: 'store_fts' | 'temp_fts' | 'none' = 'none';
  if (wanted === 0) return { asks, skipped, index };
  const stores: Array<{ db: Database; close: () => void; count: number }> = [];
  try {
    for (const sf of discoverAllStoreFiles(dataDir)) {
      try {
        const h = openLexical(sf.dbPath);
        if (!h) continue;
        const count = (h.db.query('SELECT COUNT(*) AS c FROM items WHERE tombstoned = 0').get() as { c: number }).c;
        if (count === 0) {
          h.close();
          continue;
        }
        stores.push({ ...h, count });
        if (!h.temp) index = 'store_fts';
        else if (index === 'none') index = 'temp_fts';
      } catch (err) {
        localLog(outDir, '7', `top10 open error (${sf.source}): ${String(err)}`);
        errors.push(makeError('sqlite_query_failed', 'tests/test-7.ts', 348));
      }
    }
    const total = stores.reduce((a, s) => a + s.count, 0);
    // Bounded draw: at most 20 tries an ask, so a store of untitled, wordless items cannot spin.
    for (let tries = 0; asks.length < wanted && tries < wanted * 20 && total > 0; tries++) {
      let pick = rng.int(total);
      const store = stores.find((s) => (pick -= s.count) < 0)!;
      try {
        const item = store.db
          .query('SELECT item_pk, title FROM items WHERE tombstoned = 0 ORDER BY item_pk LIMIT 1 OFFSET ?')
          .get(rng.int(store.count)) as { item_pk: number; title: string | null } | null;
        if (!item) continue;
        let words = wordsOf(item.title ?? '').filter((w) => w.length >= 2);
        if (words.length < 2) {
          const first = store.db
            .query('SELECT bounded_text FROM chunks WHERE item_pk = ? ORDER BY chunk_index LIMIT 1')
            .get(item.item_pk) as { bounded_text: string } | null;
          const all = wordsOf(first?.bounded_text ?? '');
          words = all.slice(0, 8 + rng.int(9));
        }
        if (words.length < 2) {
          skipped++;
          continue;
        }
        const rows = store.db
          .query(
            `SELECT connector_store_fts.item_pk AS item_pk, connector_store_fts.bounded_text AS text,
                    connector_store_fts.title AS title, MIN(connector_store_fts.rank) AS rank
             FROM connector_store_fts
             WHERE connector_store_fts MATCH ? AND connector_store_fts.rank MATCH 'bm25(${V1_FTS_TITLE_WEIGHT}, 1.0)'
             GROUP BY connector_store_fts.item_pk
             ORDER BY rank ASC, connector_store_fts.item_pk ASC
             LIMIT ?`,
          )
          .all(ftsTerms(words), candidates) as Array<{ item_pk: number; text: string | null; title: string | null }>;
        // Ten or fewer candidates: reranking cannot change which items are in the first ten.
        if (rows.length <= 10) {
          skipped++;
          continue;
        }
        asks.push({
          query: words.join(' '),
          candidates: rows.map((r) => ({ itemPk: Number(r.item_pk), text: (r.text || r.title || '').slice(0, 4000) })),
        });
      } catch (err) {
        localLog(outDir, '7', `top10 ask error: ${String(err)}`);
        skipped++;
      }
    }
  } finally {
    for (const s of stores) s.close();
  }
  return { asks, skipped, index };
}

async function main(): Promise<void> {
  const t0 = nowMs();
  const dataDir = process.argv[2];
  const outDir = process.argv[3];
  if (!dataDir || !outDir) {
    console.error('Usage: bun tests/test-7.ts <data-dir> <out-dir>');
    process.exit(2);
  }
  const seed = Number(process.env.M0_SEED ?? '20261208');
  const rounds = Math.max(1, Number(process.env.M0_7_ROUNDS ?? '3'));
  const rng = new SeededRng(seed);
  const forceSynthetic = process.env.M0_7_SYNTHETIC === '1';
  const dataMode = forceSynthetic ? 'synthetic' : detectDataMode(dataDir);
  const errors: SafeError[] = [];

  const passages = forceSynthetic
    ? generateMadeUpPassages(rng, 100)
    : (() => {
        const real = sampleRealPassages(dataDir, rng, 100, outDir, errors);
        return real.length > 0 ? real : generateMadeUpPassages(rng, 100);
      })();

  const lengths = passages.map((p) => p.length);
  const totalChars = lengths.reduce((a, b) => a + b, 0);
  const query = 'project milestone schedule budget summary review';
  const n20Docs = passages.slice(0, Math.min(20, passages.length));
  const n50Docs = passages.slice(0, Math.min(50, passages.length));
  const n50Cut = n50Docs.map((p) => p.slice(0, CUT_CHARS));
  const n100Docs = passages.slice(0, Math.min(100, passages.length));

  const llamaBin = findLlamaServer(dataDir);
  const ggufPath = findRerankerGguf(dataDir);

  let modelMode: 'real_llama' | 'synthetic_stub' | 'none' = 'none';
  let status: 'ok' | 'partial' | 'model_missing' | 'failed' = 'model_missing';
  let reasonCode: ErrorCode = 'model_missing';
  let device: 'cpu' | 'gpu' | 'metal' | 'unknown' = 'unknown';
  let loadMs: number | null = null;
  const times = { n20: [] as number[], n50: [] as number[], n50cut: [] as number[], n100: [] as number[] };
  let handle: RerankerHandle | null = null;

  const top10 = {
    planned: TOP10_QUERIES,
    run: 0,
    skipped: 0,
    changed: 0,
    firstChanged: 0,
    swapped: [] as number[],
    callMs: [] as number[],
    index: 'none' as 'store_fts' | 'temp_fts' | 'none',
  };

  const write = () => {
    const p = (a: number[], q: number) => percentile(a, q);
    const perDoc = (a: number[], n: number) => {
      const v = percentile(a, 50);
      return v !== null && n > 0 ? round(v / n, 3) : null;
    };
    writeValidatedResult(outDir, '7', {
      test_id: '7' as const,
      status,
      data_mode: dataMode,
      platform: detectPlatform(),
      arch: detectArch(),
      seed,
      elapsed_ms: round(nowMs() - t0, 2),
      errors,
      model_mode: modelMode,
      device,
      rounds,
      passage_count: passages.length,
      passage_len_min: Math.round(minVal(lengths) ?? 0),
      passage_len_p50: Math.round(percentile(lengths, 50) ?? 0),
      passage_len_p95: Math.round(percentile(lengths, 95) ?? 0),
      passage_len_max: Math.round(maxVal(lengths) ?? 0),
      passage_total_chars: totalChars,
      load_ms: loadMs,
      n50_p50_ms: p(times.n50, 50),
      n50_p95_ms: p(times.n50, 95),
      n50_ms_per_doc: perDoc(times.n50, n50Docs.length),
      n100_p50_ms: p(times.n100, 50),
      n100_p95_ms: p(times.n100, 95),
      n100_ms_per_doc: perDoc(times.n100, n100Docs.length),
      n20_p50_ms: p(times.n20, 50),
      n20_p95_ms: p(times.n20, 95),
      n20_ms_per_doc: perDoc(times.n20, n20Docs.length),
      n50_cut_p50_ms: p(times.n50cut, 50),
      n50_cut_p95_ms: p(times.n50cut, 95),
      n50_cut_ms_per_doc: perDoc(times.n50cut, n50Cut.length),
      cut_chars: CUT_CHARS,
      n50_cut_total_chars: n50Cut.reduce((a, d) => a + d.length, 0),
      top10_merge_mode: 'lexical_only' as const,
      top10_lexical_index: top10.index,
      top10_candidates: TOP10_CANDIDATES,
      top10_queries_planned: top10.planned,
      top10_queries_run: top10.run,
      top10_queries_skipped: top10.skipped,
      top10_queries_changed: top10.changed,
      top10_items_swapped_mean: top10.swapped.length ? round(top10.swapped.reduce((a, b) => a + b, 0) / top10.swapped.length, 3) : null,
      top10_items_swapped_max: top10.swapped.length ? Math.max(...top10.swapped) : null,
      top10_first_changed: top10.firstChanged,
      top10_rerank_p50_ms: p(top10.callMs, 50),
      peak_rss_mb: peakRssMb(),
      reason_code: reasonCode,
      server_ctx_size: modelMode === 'real_llama' ? SERVER_CTX : null,
      server_batch: modelMode === 'real_llama' ? SERVER_BATCH : null,
      server_ubatch: modelMode === 'real_llama' ? SERVER_BATCH : null,
      call_timeout_s: modelMode === 'real_llama' ? CALL_TIMEOUT_S : null,
      calls_done: handle ? handle.callsDone() : null,
    });
  };

  if (llamaBin && ggufPath) {
    modelMode = 'real_llama';
    handle = await startLlamaServer(llamaBin, ggufPath, outDir);
  } else if (dataMode === 'synthetic') {
    modelMode = 'synthetic_stub';
    handle = syntheticStubReranker();
  } else {
    errors.push(makeError('model_missing', 'tests/test-7.ts', 523));
  }

  if (handle) {
    device = handle.device;
    if (handle.loadMs > 0) loadMs = round(handle.loadMs, 2);
    if (!handle.ok) {
      status = 'failed';
      reasonCode = handle.errorCode;
      errors.push(makeError(handle.errorCode, 'tests/test-7.ts', 532));
    } else {
      try {
        // Warmup on 5 docs
        await handle.call(query, passages.slice(0, Math.min(5, passages.length)));
        // Smallest first, so a slow machine still leaves the small sizes recorded.
        for (let r = 0; r < rounds; r++) {
          times.n20.push((await handle.call(query, n20Docs)).ms);
          times.n50.push((await handle.call(query, n50Docs)).ms);
          times.n50cut.push((await handle.call(query, n50Cut)).ms);
          times.n100.push((await handle.call(query, n100Docs)).ms);
          status = 'partial';
          reasonCode = 'none';
          write();
        }
        const built = buildTop10Asks(dataDir, rng, TOP10_QUERIES, TOP10_CANDIDATES, outDir, errors);
        top10.index = built.index;
        top10.skipped = built.skipped;
        for (const ask of built.asks) {
          const res = await handle.call(ask.query, ask.candidates.map((c) => c.text));
          top10.callMs.push(res.ms);
          const before = ask.candidates.slice(0, 10).map((c) => c.itemPk);
          const after = res.order.slice(0, 10).map((i) => ask.candidates[i]!.itemPk);
          const kept = after.filter((pk) => before.includes(pk)).length;
          top10.run++;
          top10.swapped.push(10 - kept);
          if (kept < 10) top10.changed++;
          if (after[0] !== before[0]) top10.firstChanged++;
          write();
        }
        status = 'ok';
        reasonCode = 'none';
      } catch (err) {
        localLog(outDir, '7', `rerank error: ${String(err)}`);
        status = 'failed';
        reasonCode = errorCodeOf(err);
        errors.push(makeError(reasonCode, 'tests/test-7.ts', 568));
      }
    }
    await handle.stop();
  }

  write();
  console.log(
    `Test 7 complete (${modelMode}, ${passages.length} passages): n20_p50=${percentile(times.n20, 50)}ms ` +
      `n50_p50=${percentile(times.n50, 50)}ms n50cut_p50=${percentile(times.n50cut, 50)}ms n100_p50=${percentile(times.n100, 50)}ms ` +
      `top10 changed=${top10.changed}/${top10.run} skipped=${top10.skipped}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
