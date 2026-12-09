/**
 * Driver for Test 11-writers (runs under Bun with bun:sqlite and under Node with better-sqlite3).
 *
 *   <runtime> test-11-writers.mjs <bun|node> <db-path> <busy-timeout-ms> <ordinary-writers> <stagger-ms> [conn|queue]
 *
 * Write path `conn` (default): each write runs on its own connection with the busy_timeout.
 * Write path `queue`: no second connection. Each thread only sends its write to the engine
 * thread, which queues it behind the raise and runs it on the same connection that ran the
 * raise, once the raise has committed; its wait runs from the send to its own commit.
 *
 * Main thread: one transaction (BEGIN IMMEDIATE) that inserts an owner rule and raises the
 * folder's items, as Test 11 does. Other threads: <ordinary-writers> ordinary writes and one
 * approval-decision write (an item rule plus its `changes` row), each on its own connection
 * with the same busy_timeout, released once the raise holds the write lock and staggered by
 * <stagger-ms>. Each records how long its write waited and whether it failed. Prints one JSON line.
 */
import { createRequire } from 'node:module';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

async function openDb(driver, path) {
  if (driver === 'bun') {
    const { Database } = await import('bun:sqlite');
    return new Database(path);
  }
  const Database = require('better-sqlite3');
  return new Database(path);
}

function nowMs() {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function percentile(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))] * 1000) / 1000;
}

// Shared state: [0] phase (0 = waiting, 1 = raise holds the lock, 2 = raise committed), [1] ready count.
if (!isMainThread && parentPort && workerData.writePath === 'queue') {
  const { index, kind, staggerMs, state } = workerData;
  const shared = new Int32Array(state);
  Atomics.add(shared, 1, 1);
  while (Atomics.load(shared, 0) === 0) Atomics.wait(shared, 0, 0, 50);
  sleepSync(index * staggerMs);
  const duringTx = Atomics.load(shared, 0) === 1;
  // hrtime is one monotonic clock for every thread of the process.
  parentPort.postMessage({ kind, index, duringTx, sentAt: nowMs(), otherItem: workerData.otherItem });
} else if (!isMainThread && parentPort) {
  const { driver, dbPath, busyMs, index, kind, staggerMs, state } = workerData;
  const shared = new Int32Array(state);
  const db = await openDb(driver, dbPath);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${busyMs};`);
  const now = Date.now();
  const stmts =
    kind === 'approval'
      ? [
          db.prepare(
            `INSERT INTO owner_rules (id, target_kind, target_id, rule_kind, tier, source_origin, created_at, updated_at)
             VALUES ('rule-approval-1', 'item', 'item-${index}', 'tier', 20, 'dashboard', ?, ?)`,
          ),
          db.prepare(
            `INSERT INTO changes (id, actor, op, target_kind, target_id, before_json, after_json, created_at)
             VALUES ('chg-approval-1', 'owner', 'approve', 'item', 'item-${index}', '{}', '{}', ?)`,
          ),
        ]
      : [db.prepare(`UPDATE items SET updated_at = ? WHERE id = ?`)];
  Atomics.add(shared, 1, 1);
  while (Atomics.load(shared, 0) === 0) Atomics.wait(shared, 0, 0, 50);
  sleepSync(index * staggerMs);
  const duringTx = Atomics.load(shared, 0) === 1;
  const t0 = nowMs();
  let ok = false;
  let busy = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    if (kind === 'approval') {
      stmts[0].run(now, now);
      stmts[1].run(now);
    } else {
      // An item outside the raised folder (the raise covers item-0 .. item-(raise-1)).
      stmts[0].run(now, `item-${workerData.otherItem}`);
    }
    db.exec('COMMIT');
    ok = true;
  } catch (err) {
    busy = /busy|locked/i.test(String(err && (err.code || err.message)));
    try { db.exec('ROLLBACK'); } catch {}
  }
  const waitMs = nowMs() - t0;
  db.close();
  parentPort.postMessage({ kind, ok, busy, duringTx, waitMs });
} else {
  const [driver, dbPath, busyArg, writersArg, staggerArg, pathArg] = process.argv.slice(2);
  const writePath = pathArg === 'queue' ? 'queue' : 'conn';
  const busyMs = Number(busyArg);
  const writers = Number(writersArg);
  const staggerMs = Number(staggerArg);
  const state = new SharedArrayBuffer(8);
  const shared = new Int32Array(state);

  const db = await openDb(driver, dbPath);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${busyMs};`);
  const totalItems = db.prepare('SELECT COUNT(*) AS c FROM items').get().c;

  // Queue path: the engine thread runs each queued write on its own connection, in arrival order,
  // once the raise has committed (messages are only handled after the raise returns).
  const now0 = Date.now();
  const qRule = db.prepare(
    `INSERT INTO owner_rules (id, target_kind, target_id, rule_kind, tier, source_origin, created_at, updated_at)
     VALUES ('rule-approval-1', 'item', ?, 'tier', 20, 'dashboard', ?, ?)`,
  );
  const qChange = db.prepare(
    `INSERT INTO changes (id, actor, op, target_kind, target_id, before_json, after_json, created_at)
     VALUES ('chg-approval-1', 'owner', 'approve', 'item', ?, '{}', '{}', ?)`,
  );
  const qUpdate = db.prepare(`UPDATE items SET updated_at = ? WHERE id = ?`);
  const runQueued = (m) => {
    let ok = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      if (m.kind === 'approval') {
        qRule.run(`item-${m.index}`, now0, now0);
        qChange.run(`item-${m.index}`, now0);
      } else {
        qUpdate.run(now0, `item-${m.otherItem}`);
      }
      db.exec('COMMIT');
      ok = true;
    } catch {
      try { db.exec('ROLLBACK'); } catch {}
    }
    return { kind: m.kind, ok, busy: false, duringTx: m.duringTx, waitMs: nowMs() - m.sentAt };
  };

  const self = fileURLToPath(import.meta.url);
  const results = [];
  const workers = [];
  for (let i = 0; i <= writers; i++) {
    const kind = i === writers ? 'approval' : 'ordinary';
    const w = new Worker(self, {
      workerData: { driver, dbPath, busyMs, index: i, kind, staggerMs, state, otherItem: totalItems - 1 - i, writePath },
    });
    workers.push(w);
    results.push(new Promise((resolve) => {
      w.on('message', (m) => resolve(writePath === 'queue' ? runQueued(m) : m));
      w.on('error', () => resolve({ kind, ok: false, busy: false, duringTx: false, waitMs: null, crashed: true }));
    }));
  }
  // Yield while the threads start: a blocked main thread can hold back worker start-up (Bun 1.3 on Linux hung here).
  while (Atomics.load(shared, 1) < writers + 1) await new Promise((r) => setTimeout(r, 10));

  const txStart = nowMs();
  db.exec('BEGIN IMMEDIATE');
  Atomics.store(shared, 0, 1);
  Atomics.notify(shared, 0);
  const now = Date.now();
  db.prepare(
    `INSERT INTO owner_rules (id, target_kind, target_id, rule_kind, tier, source_origin, created_at, updated_at)
     VALUES ('rule-raise-1', 'folder', 'folder-raise', 'tier', 10, 'agent', ?, ?)`,
  ).run(now, now);
  const info = db
    .prepare(
      `UPDATE items SET tier = 10, tier_source = 'owner_rule', updated_at = ?
       WHERE tier < 10 AND id IN (SELECT item_id FROM item_folders WHERE folder_id = 'folder-raise')`,
    )
    .run(now);
  db.exec('COMMIT');
  const txMs = nowMs() - txStart;
  Atomics.store(shared, 0, 2);
  Atomics.notify(shared, 0);

  const outs = await Promise.all(results);
  for (const w of workers) await w.terminate();
  db.close();

  const ordinary = outs.filter((o) => o.kind === 'ordinary');
  const approval = outs.find((o) => o.kind === 'approval');
  const waits = outs.map((o) => o.waitMs).filter((v) => typeof v === 'number');
  const r3 = (v) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : null);
  process.stdout.write(
    JSON.stringify({
      ok: true,
      tx_ms: r3(txMs),
      rows_updated: Number(info.changes),
      writes_total: outs.length,
      writes_ok: outs.filter((o) => o.ok).length,
      writes_failed: outs.filter((o) => !o.ok).length,
      writes_busy: outs.filter((o) => o.busy).length,
      writes_arrived_during_tx: outs.filter((o) => o.duringTx).length,
      ordinary_wait_p50_ms: percentile(ordinary.map((o) => o.waitMs).filter((v) => typeof v === 'number'), 50),
      ordinary_wait_max_ms: r3(Math.max(...ordinary.map((o) => o.waitMs ?? 0))),
      approval_ok: Boolean(approval && approval.ok),
      approval_wait_ms: r3(approval ? approval.waitMs : null),
      longest_wait_ms: r3(waits.length ? Math.max(...waits) : null),
    }) + '\n',
  );
}
