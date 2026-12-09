/**
 * M0 Test 11: Raising a rule.
 *
 * One transaction that inserts an owner_rule and raises 50,000 of 230,000
 * made-up items from tier=0 to tier=10, while 4 concurrent readers run
 * `list` and FTS5 `search` queries. Measured on BOTH SQLite drivers:
 *   - bun_sqlite          (Bun + bun:sqlite + 4 Worker threads)
 *   - node_better_sqlite3 (Node + better-sqlite3 + 4 worker_threads)
 */
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  detectArch,
  detectPlatform,
  localLog,
  makeError,
  writeValidatedResult,
  type ErrorCode,
  type SafeError,
} from '../lib/result-writer.ts';
import { nowMs, peakRssMb, percentile, round } from '../lib/stats.ts';
import { V2_SCHEMA_SQL } from '../lib/v2-schema.ts';

function fileSize(p: string): number {
  return existsSync(p) ? statSync(p).size : 0;
}

export function seedRuleRaiseDb(dbPath: string, totalItems: number, raiseCount: number): void {
  const db = new Database(dbPath, { create: true });
  db.exec(V2_SCHEMA_SQL);
  db.exec('PRAGMA synchronous = OFF;');
  const now = Date.now();

  db.query(
    `INSERT INTO accounts (id, source, part, external_account_id, display_name, status, created_at, updated_at)
     VALUES ('acct-1', 'synthetic', 'default', 'ext-1', 'Account 1', 'active', ?, ?)`,
  ).run(now, now);
  db.query(
    `INSERT INTO folders (id, account_id, external_id, grouping_kind, name, path)
     VALUES ('folder-raise', 'acct-1', 'f-raise', 'folder', 'Raise Target', '/raise'),
            ('folder-other', 'acct-1', 'f-other', 'folder', 'Other', '/other')`,
  ).run();

  const insItem = db.query(
    `INSERT INTO items (id, account_id, source, external_id, media_kind, title, body_text, saved_at, updated_at, tier, tier_source, extract_status)
     VALUES (?, 'acct-1', 'synthetic', ?, 'text', ?, ?, ?, ?, 0, 'judge', 'ready')`,
  );
  const insFolder = db.query(`INSERT INTO item_folders (item_id, folder_id, added_at) VALUES (?, ?, ?)`);
  const insFts = db.query(`INSERT INTO chunks_fts (chunk_id, item_id, title, text) VALUES (?, ?, ?, ?)`);

  const terms = ['milestone', 'schedule', 'budget', 'database', 'review'];
  db.exec('BEGIN');
  for (let i = 0; i < totalItems; i++) {
    const id = `item-${i}`;
    const term = terms[i % terms.length]!;
    const title = `Item ${i} ${term}`;
    const body = `Synthetic body ${i} discussing ${term} planning`;
    insItem.run(id, id, title, body, now - i * 100, now);
    insFolder.run(id, i < raiseCount ? 'folder-raise' : 'folder-other', now);
    // Index every 4th item into FTS so FTS has ~57.5k docs and seeds in ~2s
    if (i % 4 === 0) insFts.run(`ch-${i}`, id, title, body);
  }
  db.exec('COMMIT');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.close();
}

async function runBunArm(dbPath: string, readerCount: number) {
  // Open writer FIRST so WAL -shm file is initialized before readonly readers connect.
  const writer = new Database(dbPath);
  writer.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  writer.query('SELECT 1 FROM items LIMIT 1').get();

  const phaseBuf = new SharedArrayBuffer(4);
  const phaseFlag = new Int32Array(phaseBuf);
  const workerUrl = new URL('./test-11-worker-bun.ts', import.meta.url).href;

  interface ReaderOut {
    baseList: number[];
    baseFts: number[];
    duringList: number[];
    duringFts: number[];
    maxDuring: number;
    busyErrors: number;
  }

  const workers: Worker[] = [];
  const results: Array<Promise<ReaderOut>> = [];
  for (let i = 0; i < readerCount; i++) {
    const w = new Worker(workerUrl);
    results.push(
      new Promise((resolve, reject) => {
        w.onmessage = (ev) => resolve(ev.data as ReaderOut);
        w.onerror = (err) => reject(err);
      }),
    );
    w.postMessage({ dbPath, phaseSignal: phaseBuf });
    workers.push(w);
  }

  await Bun.sleep(300);
  const walBefore = fileSize(`${dbPath}-wal`);

  Atomics.store(phaseFlag, 0, 1);
  const txStart = nowMs();
  let rowsUpdated = 0;
  const raiseTx = writer.transaction(() => {
    const now = Date.now();
    writer
      .query(
        `INSERT INTO owner_rules (id, target_kind, target_id, rule_kind, tier, source_origin, created_at, updated_at)
         VALUES ('rule-raise-1', 'folder', 'folder-raise', 'tier', 10, 'agent', ?, ?)`,
      )
      .run(now, now);
    const info = writer
      .query(
        `UPDATE items SET tier = 10, tier_source = 'owner_rule', updated_at = ?
         WHERE tier < 10 AND id IN (SELECT item_id FROM item_folders WHERE folder_id = 'folder-raise')`,
      )
      .run(now);
    rowsUpdated = info.changes;
  });
  raiseTx();
  const txEnd = nowMs();
  Atomics.store(phaseFlag, 0, 2);
  const walAfter = fileSize(`${dbPath}-wal`);

  await Bun.sleep(100);
  Atomics.store(phaseFlag, 0, 3);
  const readerOuts = await Promise.all(results);
  for (const w of workers) w.terminate();
  writer.close();

  const baseList: number[] = [];
  const baseFts: number[] = [];
  const duringList: number[] = [];
  const duringFts: number[] = [];
  let maxDuring = 0;
  let busyErrors = 0;

  for (const ro of readerOuts) {
    busyErrors += ro.busyErrors;
    baseList.push(...ro.baseList);
    baseFts.push(...ro.baseFts);
    duringList.push(...ro.duringList);
    duringFts.push(...ro.duringFts);
    if (ro.maxDuring > maxDuring) maxDuring = ro.maxDuring;
  }

  return {
    arm: 'bun_sqlite' as const,
    status: 'ok' as const,
    reason_code: 'none' as const,
    tx_ms: round(txEnd - txStart, 2),
    rows_updated: rowsUpdated,
    reader_baseline_list_p95_ms: percentile(baseList, 95),
    reader_baseline_fts_p95_ms: percentile(baseFts, 95),
    reader_during_tx_list_p95_ms: percentile(duringList, 95),
    reader_during_tx_fts_p95_ms: percentile(duringFts, 95),
    reader_during_tx_max_ms: duringList.length + duringFts.length > 0 ? round(maxDuring, 3) : null,
    reader_queries_during_tx: duringList.length + duringFts.length,
    reader_busy_errors: busyErrors,
    wal_bytes_before: walBefore,
    wal_bytes_after: walAfter,
    wal_growth_bytes: Math.max(0, walAfter - walBefore),
    rss_peak_mb: peakRssMb(),
  };
}

function runNodeArm(dbPath: string, readerCount: number, outDir: string) {
  const driver = join(import.meta.dir, 'test-11-node.mjs');
  const proc = spawnSync('node', [driver], {
    input: JSON.stringify({ dbPath, readerCount }),
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (proc.status !== 0) {
    localLog(outDir, '11', `node arm failed: ${(proc.stderr ?? '').slice(0, 300)}`);
    return {
      arm: 'node_better_sqlite3' as const,
      status: 'failed' as const,
      reason_code: 'helper_spawn_failed' as ErrorCode,
      tx_ms: null,
      rows_updated: 0,
      reader_baseline_list_p95_ms: null,
      reader_baseline_fts_p95_ms: null,
      reader_during_tx_list_p95_ms: null,
      reader_during_tx_fts_p95_ms: null,
      reader_during_tx_max_ms: null,
      reader_queries_during_tx: 0,
      reader_busy_errors: 0,
      wal_bytes_before: 0,
      wal_bytes_after: 0,
      wal_growth_bytes: 0,
      rss_peak_mb: null,
    };
  }
  const p = JSON.parse(proc.stdout || '{}');
  return {
    arm: 'node_better_sqlite3' as const,
    status: p.ok ? ('ok' as const) : ('failed' as const),
    reason_code: (p.ok ? 'none' : 'unexpected_error') as ErrorCode,
    tx_ms: p.tx_ms ?? null,
    rows_updated: p.rows_updated ?? 0,
    reader_baseline_list_p95_ms: p.reader_baseline_list_p95_ms ?? null,
    reader_baseline_fts_p95_ms: p.reader_baseline_fts_p95_ms ?? null,
    reader_during_tx_list_p95_ms: p.reader_during_tx_list_p95_ms ?? null,
    reader_during_tx_fts_p95_ms: p.reader_during_tx_fts_p95_ms ?? null,
    reader_during_tx_max_ms: p.reader_during_tx_max_ms ?? null,
    reader_queries_during_tx: p.reader_queries_during_tx ?? 0,
    reader_busy_errors: p.reader_busy_errors ?? 0,
    wal_bytes_before: p.wal_bytes_before ?? 0,
    wal_bytes_after: p.wal_bytes_after ?? 0,
    wal_growth_bytes: p.wal_growth_bytes ?? 0,
    rss_peak_mb: p.rss_peak_mb ?? null,
  };
}

async function main(): Promise<void> {
  const t0 = nowMs();
  const dataDir = process.argv[2];
  const outDir = process.argv[3];
  if (!dataDir || !outDir) {
    console.error('Usage: bun tests/test-11.ts <data-dir> <out-dir>');
    process.exit(2);
  }
  const seed = Number(process.env.M0_SEED ?? '20261208');
  const totalItems = Math.max(1000, Number(process.env.M0_11_ITEMS ?? '230000'));
  const raiseCount = Math.min(totalItems, Math.max(100, Number(process.env.M0_11_RAISE_COUNT ?? '50000')));
  const readerCount = Math.max(1, Number(process.env.M0_11_READERS ?? '4'));
  const errors: SafeError[] = [];

  const workDir = join(tmpdir(), `m0-11-${process.pid}-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });

  try {
    const baseDb = join(workDir, 'base.sqlite');
    seedRuleRaiseDb(baseDb, totalItems, raiseCount);

    const bunDb = join(workDir, 'bun.sqlite');
    const nodeDb = join(workDir, 'node.sqlite');
    copyFileSync(baseDb, bunDb);
    copyFileSync(baseDb, nodeDb);

    const bunArm = await runBunArm(bunDb, readerCount);
    const nodeArm = runNodeArm(nodeDb, readerCount, outDir);

    if (bunArm.status !== 'ok') errors.push(makeError(bunArm.reason_code, 'tests/test-11.ts', 228));
    if (nodeArm.status !== 'ok') errors.push(makeError(nodeArm.reason_code, 'tests/test-11.ts', 229));

    const payload = {
      test_id: '11' as const,
      status: bunArm.status === 'ok' && nodeArm.status === 'ok' ? ('ok' as const) : ('partial' as const),
      data_mode: 'synthetic' as const,
      platform: detectPlatform(),
      arch: detectArch(),
      seed,
      elapsed_ms: round(nowMs() - t0, 2),
      errors,
      total_items: totalItems,
      raise_count: raiseCount,
      reader_count: readerCount,
      arms: [bunArm, nodeArm],
    };

    writeValidatedResult(outDir, '11', payload);
    console.log(
      `Test 11 complete (${raiseCount}/${totalItems} rows, ${readerCount} readers): ` +
        `bun tx=${bunArm.tx_ms}ms (reader_max=${bunArm.reader_during_tx_max_ms}ms, wal=${bunArm.wal_growth_bytes}B) | ` +
        `node tx=${nodeArm.tx_ms}ms (reader_max=${nodeArm.reader_during_tx_max_ms}ms, wal=${nodeArm.wal_growth_bytes}B)`,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
