/**
 * Bun child-process driver for Test 2b hard cases (`kill_9_writer`, `cold_start`, `mem_cap`).
 */
import { Database } from 'bun:sqlite';
import { writeSync } from 'node:fs';

const mode = process.argv[2];
const dbPath = process.argv[3];

function nowMs(): number {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

function peakRssMb(): number {
  const ruMb = process.resourceUsage().maxRSS / 1024;
  const curMb = process.memoryUsage().rss / (1024 * 1024);
  return Math.round(Math.max(ruMb, curMb) * 100) / 100;
}

if (!mode || !dbPath) {
  process.exit(2);
}

if (mode === 'kill_9_writer') {
  const db = new Database(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
  const ins = db.query(
    `INSERT INTO items (id, account_id, source, external_id, media_kind, title, body_text, saved_at, updated_at, tier, tier_source, extract_status)
     VALUES (?, 'acct-small', 'synthetic', ?, 'text', 'kill9', ?, ?, ?, 0, 'judge', 'ready')`,
  );
  const tx = db.transaction((seq: number) => {
    const id = `kill9-${seq}`;
    const now = Date.now();
    ins.run(id, id, `Acknowledged write payload ${seq}`, now, now);
  });
  let seq = 1;
  while (seq <= 10_000) {
    tx(seq);
    // Emit ACK directly to fd 1 only AFTER SQLite transaction commits durably
    writeSync(1, `ACK:${seq}\n`);
    seq++;
  }
  db.close();
} else if (mode === 'cold_start') {
  const tOpen0 = nowMs();
  const db = new Database(dbPath, { readonly: true });
  db.exec('PRAGMA busy_timeout = 5000;');
  const openMs = nowMs() - tOpen0;

  const tList0 = nowMs();
  db.query(`SELECT id, title, saved_at FROM items WHERE tier = 0 ORDER BY saved_at DESC LIMIT 20`).all();
  const firstListMs = nowMs() - tList0;

  const tSearch0 = nowMs();
  db.query(`SELECT item_id FROM chunks_fts WHERE chunks_fts MATCH 'milestone' LIMIT 20`).all();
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
  const db = new Database(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  const readStmt = db.query(`SELECT id, title FROM items WHERE tier = 0 ORDER BY saved_at DESC LIMIT 20`);
  const ftsStmt = db.query(`SELECT item_id FROM chunks_fts WHERE chunks_fts MATCH 'budget' LIMIT 20`);
  const writeStmt = db.query(`UPDATE items SET updated_at = ? WHERE id = ?`);

  const readTimes: number[] = [];
  const writeTimes: number[] = [];
  for (let i = 0; i < ops; i++) {
    const tr0 = nowMs();
    if (i % 2 === 0) readStmt.all();
    else ftsStmt.all();
    readTimes.push(nowMs() - tr0);

    const tw0 = nowMs();
    writeStmt.run(Date.now(), `item-${i % 1000}`);
    writeTimes.push(nowMs() - tw0);
  }
  const p95 = (arr: number[]) => {
    const s = [...arr].sort((a, b) => a - b);
    return Math.round(s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]! * 1000) / 1000;
  };
  const rssMb = peakRssMb();
  db.close();
  process.stdout.write(
    JSON.stringify({ ok: true, peak_rss_mb: rssMb, read_p95_ms: p95(readTimes), write_p95_ms: p95(writeTimes) }),
  );
}
