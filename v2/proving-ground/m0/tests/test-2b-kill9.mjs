/**
 * Driver for Test 2b-kill9 (runs under Bun with bun:sqlite and under Node with better-sqlite3).
 *
 *   <runtime> test-2b-kill9.mjs <bun|node> writer <db-path>   acknowledged writes until killed
 *   <runtime> test-2b-kill9.mjs <bun|node> open <db-path> <read-item-id>
 *
 * `open` prints `UP` before loading SQLite, then one JSON line timing each step of a first use
 * after a kill -9: open (driver load, connection, first schema read, which replays the WAL),
 * first list, first read of one item with its chunks, first search, then the recovery check.
 */
import { createRequire } from 'node:module';
import { existsSync, statSync, writeSync } from 'node:fs';

const [driver, mode, dbPath, readId] = process.argv.slice(2);
if (mode === 'open') writeSync(1, 'UP\n');

const require = createRequire(import.meta.url);
const nowMs = () => Number(process.hrtime.bigint()) / 1_000_000;
const walBytes = () => (existsSync(`${dbPath}-wal`) ? statSync(`${dbPath}-wal`).size : 0);
const r3 = (v) => Math.round(v * 1000) / 1000;

async function openDb() {
  if (driver === 'bun') {
    const { Database } = await import('bun:sqlite');
    return new Database(dbPath);
  }
  const Database = require('better-sqlite3');
  return new Database(dbPath);
}

if (mode === 'writer') {
  const db = await openDb();
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
  const ins = db.prepare(
    `INSERT INTO items (id, account_id, source, external_id, media_kind, title, body_text, saved_at, updated_at, tier, tier_source, extract_status)
     VALUES (?, 'acct-small', 'synthetic', ?, 'text', 'kill9', ?, ?, ?, 0, 'judge', 'ready')`,
  );
  for (let seq = 1; seq <= 100_000; seq++) {
    const id = `kill9-${seq}`;
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    ins.run(id, id, `Acknowledged write payload ${seq}`, now, now);
    db.exec('COMMIT');
    writeSync(1, `ACK:${seq}\n`);
  }
} else if (mode === 'open') {
  const t0 = nowMs();
  const db = await openDb();
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  db.prepare('SELECT COUNT(*) AS c FROM sqlite_master').get();
  const openMs = nowMs() - t0;

  const t1 = nowMs();
  db.prepare('SELECT id, title, saved_at FROM items WHERE tier = 0 ORDER BY saved_at DESC LIMIT 20').all();
  const listMs = nowMs() - t1;

  const t2 = nowMs();
  db.prepare('SELECT id, title, body_text FROM items WHERE id = ?').get(readId);
  db.prepare('SELECT text FROM chunks WHERE item_id = ? ORDER BY chunk_index').all(readId);
  const readMs = nowMs() - t2;

  const t3 = nowMs();
  db.prepare(`SELECT item_id FROM chunks_fts WHERE chunks_fts MATCH 'milestone' LIMIT 20`).all();
  const searchMs = nowMs() - t3;

  const recovered = db.prepare("SELECT COUNT(*) AS c FROM items WHERE id LIKE 'kill9-%'").get().c;
  const integrityOk = db.prepare('PRAGMA quick_check').get().quick_check === 'ok';
  const walAfterOpen = walBytes();
  db.close();
  writeSync(
    1,
    JSON.stringify({
      ok: true,
      open_ms: r3(openMs),
      first_list_ms: r3(listMs),
      first_read_ms: r3(readMs),
      first_search_ms: r3(searchMs),
      recovered_writes: Number(recovered),
      integrity_ok: integrityOk,
      wal_bytes_after_open: walAfterOpen,
    }) + '\n',
  );
}
