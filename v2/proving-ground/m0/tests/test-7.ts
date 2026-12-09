/**
 * M0 Test 7: Reranker speed (Qwen3-Reranker-0.6B on 50 and 100 pieces).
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

const SERVER_CTX = Number(process.env.M0_7_CTX ?? '8192');
// A whole piece (up to ~4,000 chars, plus the ask and the reranker's template) must fit one
// micro-batch: rank pooling cannot split a sequence across micro-batches.
const SERVER_BATCH = Number(process.env.M0_7_BATCH ?? '4096');
const CALL_TIMEOUT_S = Number(process.env.M0_7_CALL_TIMEOUT_SEC ?? '3600');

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
      errors.push(makeError('sqlite_query_failed', 'tests/test-7.ts', 131));
    }
  }
  if (pool.length === 0) return [];
  return rng.sample(pool, Math.min(count, pool.length));
}

async function runLlamaServerRerank(
  llamaBin: string,
  ggufPath: string,
  query: string,
  passages: string[],
  rounds: number,
  outDir: string,
): Promise<{
  ok: boolean;
  loadMs: number;
  n50Times: number[];
  n100Times: number[];
  device: 'cpu' | 'gpu' | 'metal' | 'unknown';
  errorCode: ErrorCode;
  callsDone: number;
}> {
  const port = await getFreePort();
  const useGpu = process.platform === 'darwin' ? '99' : process.env.M0_LLAMA_NGL ?? '0';
  const device: 'cpu' | 'gpu' | 'metal' = process.platform === 'darwin' ? 'metal' : useGpu !== '0' ? 'gpu' : 'cpu';

  const tStart = nowMs();
  let loadMs = 0;
  let callsDone = 0;
  const n50Times: number[] = [];
  const n100Times: number[] = [];
  const proc = spawn(
    llamaBin,
    [
      '--model',
      ggufPath,
      '--reranking',
      '--pooling',
      'rank',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--ctx-size',
      String(SERVER_CTX),
      '--batch-size',
      String(SERVER_BATCH),
      '--ubatch-size',
      String(SERVER_BATCH),
      '--n-gpu-layers',
      useGpu,
      '--no-webui',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  proc.stderr.on('data', (d: Buffer) => localLog(outDir, '7', `llama-server: ${d.toString('utf8').trim().slice(0, 200)}`));

  try {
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
      return { ok: false, loadMs: 0, n50Times: [], n100Times: [], device, errorCode: 'helper_timeout', callsDone: 0 };
    }
    loadMs = nowMs() - tStart;

    const callRerank = async (docs: string[]): Promise<number> => {
      const t0 = nowMs();
      const body = JSON.stringify({ model: 'qwen3-reranker', query, documents: docs });
      // Bun's fetch gives up after 300 s by default; a CPU-only rerank of 100 real pieces takes
      // longer than that, so the default is off and the bound is our own, explicit one.
      const post = (path: string) =>
        fetch(`http://127.0.0.1:${port}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          timeout: false,
          signal: AbortSignal.timeout(CALL_TIMEOUT_S * 1000),
        } as RequestInit);
      let res = await post('/v1/rerank');
      if (res.status === 404) res = await post('/reranking');
      if (!res.ok) throw new Error(`http_${res.status}`);
      await res.json();
      callsDone++;
      return nowMs() - t0;
    };

    // Warmup on 5 docs
    await callRerank(passages.slice(0, Math.min(5, passages.length)));

    const n50Docs = passages.slice(0, Math.min(50, passages.length));
    const n100Docs = passages.slice(0, Math.min(100, passages.length));

    for (let r = 0; r < rounds; r++) {
      n50Times.push(await callRerank(n50Docs));
      n100Times.push(await callRerank(n100Docs));
    }
    return { ok: true, loadMs, n50Times, n100Times, device, errorCode: 'none', callsDone };
  } catch (err) {
    localLog(outDir, '7', `llama rerank error: ${String(err)}`);
    const name = err instanceof Error ? err.name : '';
    const code: ErrorCode = name === 'TimeoutError' || name === 'AbortError' ? 'helper_timeout' : 'helper_protocol_error';
    // Keep what finished: load time and any rounds done before the failing call.
    return { ok: false, loadMs, n50Times, n100Times, device, errorCode: code, callsDone };
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => proc.on('close', r));
  }
}

function runSyntheticStubRerank(query: string, passages: string[], rounds: number): {
  loadMs: number;
  n50Times: number[];
  n100Times: number[];
} {
  const qTerms = new Set(query.toLowerCase().split(/\s+/));
  const scoreBatch = (docs: string[]): number => {
    const t0 = nowMs();
    let acc = 0;
    for (const d of docs) {
      for (const w of d.toLowerCase().split(/\s+/)) {
        if (qTerms.has(w)) acc++;
      }
    }
    void acc;
    return nowMs() - t0;
  };
  const n50Docs = passages.slice(0, Math.min(50, passages.length));
  const n100Docs = passages.slice(0, Math.min(100, passages.length));
  const n50Times: number[] = [];
  const n100Times: number[] = [];
  for (let r = 0; r < rounds; r++) {
    n50Times.push(scoreBatch(n50Docs));
    n100Times.push(scoreBatch(n100Docs));
  }
  return { loadMs: 0.1, n50Times, n100Times };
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

  const llamaBin = findLlamaServer(dataDir);
  const ggufPath = findRerankerGguf(dataDir);

  let modelMode: 'real_llama' | 'synthetic_stub' | 'none' = 'none';
  let status: 'ok' | 'model_missing' | 'failed' = 'model_missing';
  let reasonCode: ErrorCode = 'model_missing';
  let device: 'cpu' | 'gpu' | 'metal' | 'unknown' = 'unknown';
  let loadMs: number | null = null;
  let n50Times: number[] = [];
  let n100Times: number[] = [];
  let callsDone: number | null = null;

  if (llamaBin && ggufPath) {
    modelMode = 'real_llama';
    const res = await runLlamaServerRerank(llamaBin, ggufPath, query, passages, rounds, outDir);
    device = res.device;
    callsDone = res.callsDone;
    if (res.loadMs > 0) loadMs = round(res.loadMs, 2);
    n50Times = res.n50Times;
    n100Times = res.n100Times;
    if (res.ok) {
      status = 'ok';
      reasonCode = 'none';
    } else {
      status = 'failed';
      reasonCode = res.errorCode;
      errors.push(makeError(res.errorCode, 'tests/test-7.ts', 335));
    }
  } else if (dataMode === 'synthetic') {
    modelMode = 'synthetic_stub';
    status = 'ok';
    reasonCode = 'none';
    device = 'cpu';
    const stub = runSyntheticStubRerank(query, passages, rounds);
    loadMs = round(stub.loadMs, 2);
    n50Times = stub.n50Times;
    n100Times = stub.n100Times;
  } else {
    errors.push(makeError('model_missing', 'tests/test-7.ts', 347));
  }

  const n50P50 = percentile(n50Times, 50);
  const n50P95 = percentile(n50Times, 95);
  const n100P50 = percentile(n100Times, 50);
  const n100P95 = percentile(n100Times, 95);

  const payload = {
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
    n50_p50_ms: n50P50,
    n50_p95_ms: n50P95,
    n50_ms_per_doc: n50P50 !== null ? round(n50P50 / Math.min(50, passages.length), 3) : null,
    n100_p50_ms: n100P50,
    n100_p95_ms: n100P95,
    n100_ms_per_doc: n100P50 !== null ? round(n100P50 / Math.min(100, passages.length), 3) : null,
    peak_rss_mb: peakRssMb(),
    reason_code: reasonCode,
    server_ctx_size: modelMode === 'real_llama' ? SERVER_CTX : null,
    server_batch: modelMode === 'real_llama' ? SERVER_BATCH : null,
    server_ubatch: modelMode === 'real_llama' ? SERVER_BATCH : null,
    call_timeout_s: modelMode === 'real_llama' ? CALL_TIMEOUT_S : null,
    calls_done: callsDone,
  };

  writeValidatedResult(outDir, '7', payload);
  console.log(
    `Test 7 complete (${modelMode}, ${passages.length} passages): n50_p50=${n50P50}ms n100_p50=${n100P50}ms`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
