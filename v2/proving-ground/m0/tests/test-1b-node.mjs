/**
 * Node + better-sqlite3 driver for Test 1b (`node_threads` and `node_processes`).
 *
 * Receives JSON on stdin: { mode: 'threads'|'processes', dbPath, durationSec, workerCount, initialRows, seed }
 * Prints one JSON arm-result object to stdout.
 */
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const HERE = dirname(fileURLToPath(import.meta.url));

function nowMs() {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

function sha256(s) {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function currentRssMb() {
  return Math.round((process.memoryUsage().rss / (1024 * 1024)) * 100) / 100;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return Math.round(s[idx] * 1000) / 1000;
}

async function main() {
  const cfg = JSON.parse(readFileSync(0, 'utf8'));
  const workerScript = join(HERE, 'test-1b-worker-node.mjs');
  const db = new Database(cfg.dbPath, { timeout: 5000 });
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');

  const updateItem = db.prepare('UPDATE items SET body_text = ?, body_hash = ?, updated_at = ? WHERE id = ?');
  const insertChunk = db.prepare(
    `INSERT OR REPLACE INTO chunks (id, item_id, chunk_index, text, text_hash, index_version, created_at)
     VALUES (?, ?, 0, ?, ?, 'v2-m0', ?)`,
  );
  const writeTx = db.transaction((id, text, hash, ts) => {
    updateItem.run(text, hash, ts, id);
    insertChunk.run(`ch-${id}`, id, text, hash, ts);
  });

  const terms = ['milestone', 'schedule', 'budget', 'database', 'review', 'storage'];
  const workers = [];
  let crashes = 0;
  let corruptReads = 0;
  let totalReads = 0;
  let connOpenClose = 0;
  let lostReplies = 0;
  let stalls = 0;
  const readTimes = [];
  const writeTimes = [];
  const inflight = new Map(); // reqId -> sentAtMs

  const spawnWorker = () => {
    if (cfg.mode === 'threads') {
      const w = new Worker(workerScript);
      w.on('message', (reply) => onReply(reply));
      w.on('error', () => { crashes++; });
      return {
        send: (msg) => w.postMessage(msg),
        close: () => { try { w.postMessage({ cmd: 'shutdown' }); w.terminate(); } catch {} },
      };
    }
    const child = fork(workerScript, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    child.on('message', (reply) => onReply(reply));
    child.on('error', () => { crashes++; });
    return {
      send: (msg) => { if (child.connected) child.send(msg); },
      close: () => { try { child.send({ cmd: 'shutdown' }); child.kill(); } catch {} },
    };
  };

  function onReply(reply) {
    if (!inflight.has(reply.reqId)) return;
    inflight.delete(reply.reqId);
    totalReads++;
    if (reply.openedNew) connOpenClose++;
    if (reply.corrupt) corruptReads++;
    if (readTimes.length < 50_000) readTimes.push(reply.readMs);
  }

  for (let i = 0; i < cfg.workerCount; i++) workers.push(spawnWorker());

  const rssStart = currentRssMb();
  let rssPeak = rssStart;
  const tStart = nowMs();
  const endAt = tStart + cfg.durationSec * 1000;
  let reqId = 1;
  let totalWrites = 0;

  while (nowMs() < endAt) {
    // 1. Writer burst (5 writes per tick)
    for (let w = 0; w < 5; w++) {
      const idx = (totalWrites + w) % cfg.initialRows;
      const id = `item-${idx}`;
      const body = `Updated row ${idx} rev ${totalWrites} milestone schedule review budget ${idx % 97}`;
      const hash = sha256(body);
      const wt0 = nowMs();
      writeTx(id, body, hash, Date.now());
      if (writeTimes.length < 50_000) writeTimes.push(nowMs() - wt0);
      totalWrites++;
    }

    // 2. Dispatch burst to all workers (alternating reopenEvery to press conn churn!)
    for (let wi = 0; wi < workers.length; wi++) {
      if (inflight.size > cfg.workerCount * 8) break;
      const id = `item-${(reqId * 13) % cfg.initialRows}`;
      const rId = reqId++;
      inflight.set(rId, nowMs());
      workers[wi].send({
        reqId: rId,
        dbPath: cfg.dbPath,
        targetItemId: id,
        ftsTerm: terms[rId % terms.length],
        reopenEvery: rId % 2 === 0,
      });
    }

    // 3. Check for stalled replies (> 15s unanswered)
    const now = nowMs();
    for (const [id, sentAt] of inflight) {
      if (now - sentAt > 15_000) {
        stalls++;
        lostReplies++;
        inflight.delete(id);
      }
    }

    const cur = currentRssMb();
    if (cur > rssPeak) rssPeak = cur;
    await new Promise((r) => setTimeout(r, 8));
  }

  // Drain remaining inflight replies up to 5s
  const drainDeadline = nowMs() + 5000;
  while (inflight.size > 0 && nowMs() < drainDeadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  lostReplies += inflight.size;

  const actualSec = Math.max(0.001, (nowMs() - tStart) / 1000);
  const rssEnd = currentRssMb();
  if (rssEnd > rssPeak) rssPeak = rssEnd;
  const growthPerHr = Math.round(((rssEnd - rssStart) / (actualSec / 3600)) * 100) / 100;

  for (const w of workers) w.close();
  db.close();

  process.stdout.write(
    JSON.stringify({
      ok: true,
      actual_duration_sec: Math.round(actualSec * 100) / 100,
      total_reads: totalReads,
      total_writes: totalWrites,
      conn_open_close_count: connOpenClose,
      corrupt_reads: corruptReads,
      lost_replies: lostReplies,
      crashes,
      stalls,
      rss_start_mb: rssStart,
      rss_end_mb: rssEnd,
      rss_peak_mb: rssPeak,
      rss_growth_mb_per_hr: growthPerHr,
      read_p95_ms: percentile(readTimes, 95),
      write_p95_ms: percentile(writeTimes, 95),
    }),
  );
}

main().catch(() => {
  process.stdout.write(JSON.stringify({ ok: false }));
  process.exit(1);
});
