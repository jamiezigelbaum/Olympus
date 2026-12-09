/**
 * Node + better-sqlite3 child-process driver for Test 2b hard cases
 * (`kill_9_writer`, `cold_start`, `mem_cap`, `wal_and_delete`).
 */
import { createRequire } from 'node:module';
import { existsSync, statSync, writeSync } from 'node:fs';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const mode = process.argv[2];
const dbPath = process.argv[3];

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

if (!mode || !dbPath) process.exit(2);

if (mode === 'kill_9_writer') {
  const db = new Database(dbPath, { timeout: 5000 });
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  const ins = db.prepare(
    `INSERT INTO items (id, account_id, source, external_id, media_kind, title, body_text, saved_at, updated_at, tier, tier_source, extract_status)
     VALUES (?, 'acct-small', 'synthetic', ?, 'text', 'kill9', ?, ?, ?, 0, 'judge', 'ready')`,
  );
  const tx = db.transaction((seq) => {
    const id = `kill9-${seq}`;
    const now = Date.now();
    ins.run(id, id, `Acknowledged write payload ${seq}`, now, now);
  });
  let seq = 1;
  while (seq <= 10_000) {
    tx(seq);
    writeSync(1, `ACK:${seq}\n`);
    seq++;
  }
  db.close();
} else if (mode === 'cold_start') {
  const tOpen0 = nowMs();
  const db = new Database(dbPath, { readonly: true, timeout: 5000 });
  const openMs = nowMs() - tOpen0;

  const tList0 = nowMs();
  db.prepare('SELECT id, title, saved_at FROM items WHERE tier = 0 ORDER BY saved_at DESC LIMIT 20').all();
  const firstListMs = nowMs() - tList0;

  const tSearch0 = nowMs();
  db.prepare("SELECT item_id FROM chunks_fts WHERE chunks_fts MATCH 'milestone' LIMIT 20").all();
  const firstSearchMs = nowMs() - tSearch0;

  const rssMb = peakRssMb();
  db.close();
  process.stdout.write(
    JSON.stringify({
      ok: true,
      open_ms: Math.round(openMs * 1000) / 1000,
      first_list_ms: Math.round(firstListMs * 1000) / 1000,
      first_search_ms: Math.round(firstSearchMs * 1000) / 1000,
      rss_mb: rssMb,
    }),
  );
} else if (mode === 'mem_cap') {
  const ops = Number(process.argv[4] ?? '200');
  const db = new Database(dbPath, { timeout: 5000 });
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  const readStmt = db.prepare('SELECT id, title FROM items WHERE tier = 0 ORDER BY saved_at DESC LIMIT 20');
  const ftsStmt = db.prepare("SELECT item_id FROM chunks_fts WHERE chunks_fts MATCH 'budget' LIMIT 20");
  const writeStmt = db.prepare('UPDATE items SET updated_at = ? WHERE id = ?');

  const readTimes = [];
  const writeTimes = [];
  for (let i = 0; i < ops; i++) {
    const tr0 = nowMs();
    if (i % 2 === 0) readStmt.all();
    else ftsStmt.all();
    readTimes.push(nowMs() - tr0);

    const tw0 = nowMs();
    writeStmt.run(Date.now(), `item-${i % 1000}`);
    writeTimes.push(nowMs() - tw0);
  }
  const p95 = (arr) => {
    const s = [...arr].sort((a, b) => a - b);
    return Math.round(s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)] * 1000) / 1000;
  };
  const rssMb = peakRssMb();
  db.close();
  process.stdout.write(
    JSON.stringify({ ok: true, peak_rss_mb: rssMb, read_p95_ms: p95(readTimes), write_p95_ms: p95(writeTimes) }),
  );
} else if (mode === 'wal_and_delete') {
  const holdSec = Number(process.argv[4] ?? '60');
  const walPath = `${dbPath}-wal`;
  const writer = new Database(dbPath, { timeout: 5000 });
  writer.pragma('journal_mode = WAL');
  writer.pragma('synchronous = NORMAL');
  writer.pragma('foreign_keys = ON');

  const reader = new Database(dbPath, { readonly: true, timeout: 5000 });
  const walStart = fileSize(walPath);
  let walPeak = walStart;
  let readerErrors = 0;
  let writes = 0;

  // Hold an open read transaction for holdSec while writing continuously
  reader.exec('BEGIN DEFERRED');
  try {
    reader.prepare('SELECT COUNT(*) FROM items').get();
  } catch {
    readerErrors++;
  }

  const ins = writer.prepare(
    `INSERT INTO items (id, account_id, source, external_id, media_kind, title, body_text, saved_at, updated_at, tier, tier_source, extract_status)
     VALUES (?, 'acct-small', 'synthetic', ?, 'text', 'wal', ?, ?, ?, 0, 'judge', 'ready')`,
  );
  const batchWrite = writer.transaction((base, n) => {
    const now = Date.now();
    for (let i = 0; i < n; i++) {
      const id = `wal-w-${base + i}`;
      ins.run(id, id, `WAL growth payload ${base + i} `.repeat(12), now, now);
    }
  });

  const tHold0 = nowMs();
  const holdEnd = tHold0 + holdSec * 1000;
  const pauseBuf = new Int32Array(new SharedArrayBuffer(4));
  while (nowMs() < holdEnd) {
    batchWrite(writes, 20);
    writes += 20;
    const sz = fileSize(walPath);
    if (sz > walPeak) walPeak = sz;
    // Pace to ~200 writes/sec (realistic background sync load)
    Atomics.wait(pauseBuf, 0, 0, 100);
  }
  const actualHoldSec = Math.round(((nowMs() - tHold0) / 1000) * 100) / 100;
  try {
    reader.prepare('SELECT COUNT(*) FROM items').get();
    reader.exec('COMMIT');
  } catch {
    readerErrors++;
  }
  reader.close();

  writer.pragma('wal_checkpoint(TRUNCATE)');
  const walAfter = fileSize(walPath);

  // Delete largest account (use rowid match for O(K log N) FTS5 delete)
  const preItems = writer.prepare("SELECT COUNT(*) AS c FROM items WHERE account_id = 'acct-largest'").get().c;
  const preChunks = writer
    .prepare("SELECT COUNT(*) AS c FROM chunks WHERE item_id IN (SELECT id FROM items WHERE account_id = 'acct-largest')")
    .get().c;

  const tDel0 = nowMs();
  writer.exec('BEGIN');
  writer.exec(
    "DELETE FROM chunks_fts WHERE rowid IN (SELECT rowid FROM chunks WHERE item_id IN (SELECT id FROM items WHERE account_id = 'acct-largest'))",
  );
  writer.exec("DELETE FROM accounts WHERE id = 'acct-largest'");
  writer.exec('COMMIT');
  const deleteMs = Math.round((nowMs() - tDel0) * 100) / 100;
  const delWalPeak = fileSize(walPath);

  const tCk0 = nowMs();
  writer.pragma('wal_checkpoint(TRUNCATE)');
  const ckMs = Math.round((nowMs() - tCk0) * 100) / 100;
  const orphans = writer.prepare('SELECT COUNT(*) AS c FROM chunks WHERE item_id NOT IN (SELECT id FROM items)').get().c;

  writer.close();
  process.stdout.write(
    JSON.stringify({
      ok: true,
      wal_growth_60s_reader: {
        status: 'ok',
        hold_sec: actualHoldSec,
        writes_during_hold: writes,
        wal_bytes_start: walStart,
        wal_bytes_peak: walPeak,
        wal_bytes_after_checkpoint: walAfter,
        reader_errors: readerErrors,
      },
      delete_largest_account: {
        status: 'ok',
        deleted_items: preItems,
        deleted_chunks: preChunks,
        delete_ms: deleteMs,
        wal_bytes_peak: delWalPeak,
        checkpoint_ms: ckMs,
        orphan_chunks_after: orphans,
      },
    }),
  );
}
