/**
 * Node + better-sqlite3 driver for Test 11 (raising a rule on 50,000 of 230,000 items
 * with 4 concurrent worker_threads readers running list + FTS search).
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

function nowMs() {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

function peakRssMb() {
  const ruMb = process.resourceUsage().maxRSS / 1024;
  const curMb = process.memoryUsage().rss / (1024 * 1024);
  return Math.round(Math.max(ruMb, curMb) * 100) / 100;
}

function fileSize(p) {
  return existsSync(p) ? statSync(p).size : 0;
}

function percentile(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return Math.round(s[idx] * 1000) / 1000;
}

if (!isMainThread && parentPort) {
  // Concurrent reader thread using shared atomic phase (0=baseline, 1=during_tx, 2=post_tx, 3=stop)
  const { dbPath, phaseSignal } = workerData;
  const phase = new Int32Array(phaseSignal);
  const db = new Database(dbPath, { readonly: true, timeout: 5000 });
  const listStmt = db.prepare('SELECT id, title, saved_at FROM items WHERE tier = 0 ORDER BY saved_at DESC LIMIT 20');
  const ftsStmt = db.prepare(
    `SELECT f.item_id FROM chunks_fts f JOIN items i ON i.id = f.item_id WHERE chunks_fts MATCH ? AND i.tier = 0 LIMIT 20`,
  );
  const terms = ['milestone', 'schedule', 'budget', 'database', 'review'];
  const baseList = [];
  const baseFts = [];
  const duringList = [];
  const duringFts = [];
  let maxDuring = 0;
  let busyErrors = 0;
  let iter = 0;

  while (true) {
    const pBefore = Atomics.load(phase, 0);
    if (pBefore >= 3) break;
    const t0 = nowMs();
    const isList = iter % 2 === 0;
    try {
      if (isList) listStmt.all();
      else ftsStmt.all(terms[iter % terms.length]);
      const dt = nowMs() - t0;
      const pAfter = Atomics.load(phase, 0);
      if (pBefore === 0 && pAfter === 0) {
        if (isList) baseList.push(dt);
        else baseFts.push(dt);
      } else if (pBefore === 1 || pAfter === 1) {
        if (isList) duringList.push(dt);
        else duringFts.push(dt);
        if (dt > maxDuring) maxDuring = dt;
      }
    } catch {
      busyErrors++;
    }
    iter++;
  }
  db.close();
  parentPort.postMessage({ baseList, baseFts, duringList, duringFts, maxDuring, busyErrors });
} else {
  const cfg = JSON.parse(readFileSync(0, 'utf8'));
  // Open writer FIRST so WAL -shm file exists before readonly readers connect.
  const writer = new Database(cfg.dbPath, { timeout: 5000 });
  writer.pragma('journal_mode = WAL');
  writer.pragma('synchronous = NORMAL');
  writer.prepare('SELECT 1 FROM items LIMIT 1').get();

  const phaseBuf = new SharedArrayBuffer(4);
  const phaseFlag = new Int32Array(phaseBuf);
  const selfFile = fileURLToPath(import.meta.url);

  const workers = [];
  const results = [];
  for (let i = 0; i < cfg.readerCount; i++) {
    const w = new Worker(selfFile, { workerData: { dbPath: cfg.dbPath, phaseSignal: phaseBuf } });
    results.push(new Promise((resolve) => w.on('message', resolve)));
    workers.push(w);
  }

  // Let readers warm up and collect 300ms baseline
  await new Promise((r) => setTimeout(r, 300));
  const walBefore = fileSize(`${cfg.dbPath}-wal`);

  Atomics.store(phaseFlag, 0, 1);
  const txStart = nowMs();
  let rowsUpdated = 0;
  const raiseTx = writer.transaction(() => {
    const now = Date.now();
    writer
      .prepare(
        `INSERT INTO owner_rules (id, target_kind, target_id, rule_kind, tier, source_origin, created_at, updated_at)
         VALUES ('rule-raise-1', 'folder', 'folder-raise', 'tier', 10, 'agent', ?, ?)`,
      )
      .run(now, now);
    const info = writer
      .prepare(
        `UPDATE items SET tier = 10, tier_source = 'owner_rule', updated_at = ?
         WHERE tier < 10 AND id IN (SELECT item_id FROM item_folders WHERE folder_id = 'folder-raise')`,
      )
      .run(now);
    rowsUpdated = info.changes;
  });
  raiseTx();
  const txEnd = nowMs();
  Atomics.store(phaseFlag, 0, 2);
  const walAfter = fileSize(`${cfg.dbPath}-wal`);

  // Keep readers running briefly after tx to catch any tail stall
  await new Promise((r) => setTimeout(r, 100));
  Atomics.store(phaseFlag, 0, 3);
  const readerOuts = await Promise.all(results);
  writer.close();

  const baseList = [];
  const baseFts = [];
  const duringList = [];
  const duringFts = [];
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

  process.stdout.write(
    JSON.stringify({
      ok: true,
      tx_ms: Math.round((txEnd - txStart) * 100) / 100,
      rows_updated: rowsUpdated,
      reader_baseline_list_p95_ms: percentile(baseList, 95),
      reader_baseline_fts_p95_ms: percentile(baseFts, 95),
      reader_during_tx_list_p95_ms: percentile(duringList, 95),
      reader_during_tx_fts_p95_ms: percentile(duringFts, 95),
      reader_during_tx_max_ms: duringList.length + duringFts.length > 0 ? Math.round(maxDuring * 1000) / 1000 : null,
      reader_queries_during_tx: duringList.length + duringFts.length,
      reader_busy_errors: busyErrors,
      wal_bytes_before: walBefore,
      wal_bytes_after: walAfter,
      wal_growth_bytes: Math.max(0, walAfter - walBefore),
      rss_peak_mb: peakRssMb(),
    }),
  );
}
