/**
 * M0 Test 1b: The runtime under load (R37).
 *
 * On made-up rows with the 2.0 plan's exact schema:
 *   Workers open and close SQLite connections under constant reads and writes,
 *   pressing on the 3 faults v1 hit on Bun (conn open/close memory corruption,
 *   lost worker replies, worker stalls), across 4 arms:
 *     1. bun_threads    (Bun + bun:sqlite + Worker threads)
 *     2. bun_processes  (Bun + bun:sqlite + child processes)
 *     3. node_threads   (Node + better-sqlite3 + worker_threads)
 *     4. node_processes (Node + better-sqlite3 + child_process)
 *
 * Default duration: 7200s (2 hours) on proving ground; set M0_1B_DURATION_SEC
 * for shorter smoke runs. Zero pass-mark assertions.
 */
import { Database } from 'bun:sqlite';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  detectArch,
  detectPlatform,
  localLog,
  makeError,
  writeValidatedResult,
  type ErrorCode,
  type SafeError,
} from '../lib/result-writer.ts';
import { currentRssMb, nowMs, percentile, round } from '../lib/stats.ts';
import { V2_SCHEMA_SQL } from '../lib/v2-schema.ts';

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function seedV2Db(dbPath: string, rowCount: number): void {
  const db = new Database(dbPath, { create: true });
  db.exec(V2_SCHEMA_SQL);
  const now = Date.now();
  db.query(
    `INSERT INTO accounts (id, source, part, external_account_id, display_name, status, created_at, updated_at)
     VALUES ('acct-1', 'synthetic', 'default', 'ext-1', 'Synthetic Account', 'active', ?, ?)`,
  ).run(now, now);

  const insItem = db.query(
    `INSERT INTO items (id, account_id, source, external_id, media_kind, title, body_text, body_hash, saved_at, updated_at, tier, tier_source, extract_status)
     VALUES (?, 'acct-1', 'synthetic', ?, 'text', ?, ?, ?, ?, ?, 0, 'judge', 'ready')`,
  );
  const insChunk = db.query(
    `INSERT INTO chunks (id, item_id, chunk_index, text, text_hash, index_version, created_at)
     VALUES (?, ?, 0, ?, ?, 'v2-m0', ?)`,
  );
  const insFts = db.query(`INSERT INTO chunks_fts (chunk_id, item_id, title, text) VALUES (?, ?, ?, ?)`);

  db.exec('BEGIN');
  for (let i = 0; i < rowCount; i++) {
    const id = `item-${i}`;
    const title = `Title ${i}`;
    const body = `Initial row ${i} milestone schedule budget database review storage token ${i % 101}`;
    const hash = sha256(body);
    insItem.run(id, id, title, body, hash, now - i * 1000, now);
    insChunk.run(`ch-${id}`, id, body, hash, now);
    insFts.run(`ch-${id}`, id, title, body);
  }
  db.exec('COMMIT');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.close();
}

interface Arm1bResult {
  arm: 'bun_threads' | 'bun_processes' | 'node_threads' | 'node_processes';
  status: 'ok' | 'failed';
  reason_code: ErrorCode;
  actual_duration_sec: number;
  total_reads: number;
  total_writes: number;
  conn_open_close_count: number;
  corrupt_reads: number;
  lost_replies: number;
  crashes: number;
  stalls: number;
  rss_start_mb: number;
  rss_end_mb: number;
  rss_peak_mb: number;
  rss_growth_mb_per_hr: number;
  read_p95_ms: number;
  write_p95_ms: number;
}

async function runBunArm(
  mode: 'threads' | 'processes',
  dbPath: string,
  durationSec: number,
  workerCount: number,
  initialRows: number,
): Promise<Arm1bResult> {
  const arm = mode === 'threads' ? 'bun_threads' : 'bun_processes';
  const workerScript = join(import.meta.dir, 'test-1b-worker-bun.ts');
  const db = new Database(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');

  const updateItem = db.query(`UPDATE items SET body_text = ?, body_hash = ?, updated_at = ? WHERE id = ?`);
  const insertChunk = db.query(
    `INSERT OR REPLACE INTO chunks (id, item_id, chunk_index, text, text_hash, index_version, created_at)
     VALUES (?, ?, 0, ?, ?, 'v2-m0', ?)`,
  );
  const writeTx = db.transaction((id: string, body: string, hash: string, ts: number) => {
    updateItem.run(body, hash, ts, id);
    insertChunk.run(`ch-${id}`, id, body, hash, ts);
  });

  const terms = ['milestone', 'schedule', 'budget', 'database', 'review', 'storage'];
  let crashes = 0;
  let corruptReads = 0;
  let totalReads = 0;
  let connOpenClose = 0;
  let lostReplies = 0;
  let stalls = 0;
  const readTimes: number[] = [];
  const writeTimes: number[] = [];
  const inflight = new Map<number, number>();

  const onReply = (reply: { reqId: number; corrupt: boolean; openedNew: boolean; readMs: number }) => {
    if (!inflight.has(reply.reqId)) return;
    inflight.delete(reply.reqId);
    totalReads++;
    if (reply.openedNew) connOpenClose++;
    if (reply.corrupt) corruptReads++;
    if (readTimes.length < 50_000) readTimes.push(reply.readMs);
  };

  interface WorkerHandle {
    send(msg: unknown): void;
    close(): void;
  }

  const workers: WorkerHandle[] = [];
  for (let i = 0; i < workerCount; i++) {
    if (mode === 'threads') {
      const w = new Worker(new URL('./test-1b-worker-bun.ts', import.meta.url).href);
      w.onmessage = (ev) => onReply(ev.data as { reqId: number; corrupt: boolean; openedNew: boolean; readMs: number });
      w.onerror = () => { crashes++; };
      workers.push({
        send: (msg) => w.postMessage(msg),
        close: () => { try { w.postMessage({ cmd: 'shutdown' }); w.terminate(); } catch {} },
      });
    } else {
      const child = spawn(process.execPath, [workerScript, '--child-process'], { stdio: ['pipe', 'pipe', 'ignore'] });
      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => {
        if (!line.trim()) return;
        try { onReply(JSON.parse(line)); } catch {}
      });
      child.on('error', () => { crashes++; });
      workers.push({
        send: (msg) => { if (!child.killed && child.stdin.writable) child.stdin.write(`${JSON.stringify(msg)}\n`); },
        close: () => { try { child.stdin.write(`${JSON.stringify({ cmd: 'shutdown' })}\n`); child.stdin.end(); child.kill(); } catch {} },
      });
    }
  }

  const rssStart = currentRssMb();
  let rssPeak = rssStart;
  const tStart = nowMs();
  const endAt = tStart + durationSec * 1000;
  let reqId = 1;
  let totalWrites = 0;

  while (nowMs() < endAt) {
    for (let w = 0; w < 5; w++) {
      const idx = (totalWrites + w) % initialRows;
      const id = `item-${idx}`;
      const body = `Updated row ${idx} rev ${totalWrites} milestone schedule review budget ${idx % 97}`;
      const hash = sha256(body);
      const wt0 = nowMs();
      writeTx(id, body, hash, Date.now());
      if (writeTimes.length < 50_000) writeTimes.push(nowMs() - wt0);
      totalWrites++;
    }

    for (let wi = 0; wi < workers.length; wi++) {
      if (inflight.size > workerCount * 8) break;
      const id = `item-${(reqId * 13) % initialRows}`;
      const rId = reqId++;
      inflight.set(rId, nowMs());
      workers[wi]!.send({
        reqId: rId,
        dbPath,
        targetItemId: id,
        ftsTerm: terms[rId % terms.length]!,
        reopenEvery: rId % 2 === 0,
      });
    }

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
    await Bun.sleep(8);
  }

  const drainDeadline = nowMs() + 5000;
  while (inflight.size > 0 && nowMs() < drainDeadline) {
    await Bun.sleep(20);
  }
  lostReplies += inflight.size;

  const actualSec = Math.max(0.001, (nowMs() - tStart) / 1000);
  const rssEnd = currentRssMb();
  if (rssEnd > rssPeak) rssPeak = rssEnd;
  const growthPerHr = round((rssEnd - rssStart) / (actualSec / 3600), 2);

  for (const w of workers) w.close();
  db.close();

  return {
    arm,
    status: 'ok',
    reason_code: 'none',
    actual_duration_sec: round(actualSec, 2),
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
    read_p95_ms: percentile(readTimes, 95) ?? 0,
    write_p95_ms: percentile(writeTimes, 95) ?? 0,
  };
}

async function runNodeArm(
  mode: 'threads' | 'processes',
  dbPath: string,
  durationSec: number,
  workerCount: number,
  initialRows: number,
  seed: number,
  outDir: string,
): Promise<Arm1bResult> {
  const arm = mode === 'threads' ? 'node_threads' : 'node_processes';
  const driver = join(import.meta.dir, 'test-1b-node.mjs');
  const child = spawn('node', [driver], { stdio: ['pipe', 'pipe', 'pipe'] });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on('data', (c: Buffer) => stdout.push(c));
  child.stderr.on('data', (c: Buffer) => stderr.push(c));
  child.stdin.write(JSON.stringify({ mode, dbPath, durationSec, workerCount, initialRows, seed }));
  child.stdin.end();

  const exitCode: number = await new Promise((resolve) => child.on('close', (c) => resolve(c ?? 1)));
  if (exitCode !== 0) {
    localLog(outDir, '1b', `${arm} failed: ${Buffer.concat(stderr).toString('utf8').slice(0, 300)}`);
    return {
      arm,
      status: 'failed',
      reason_code: 'helper_spawn_failed',
      actual_duration_sec: 0,
      total_reads: 0,
      total_writes: 0,
      conn_open_close_count: 0,
      corrupt_reads: 0,
      lost_replies: 0,
      crashes: 1,
      stalls: 0,
      rss_start_mb: 0,
      rss_end_mb: 0,
      rss_peak_mb: 0,
      rss_growth_mb_per_hr: 0,
      read_p95_ms: 0,
      write_p95_ms: 0,
    };
  }
  const parsed = JSON.parse(Buffer.concat(stdout).toString('utf8')) as Omit<Arm1bResult, 'arm' | 'status' | 'reason_code'> & { ok: boolean };
  return {
    arm,
    status: parsed.ok ? 'ok' : 'failed',
    reason_code: parsed.ok ? 'none' : 'unexpected_error',
    actual_duration_sec: parsed.actual_duration_sec,
    total_reads: parsed.total_reads,
    total_writes: parsed.total_writes,
    conn_open_close_count: parsed.conn_open_close_count,
    corrupt_reads: parsed.corrupt_reads,
    lost_replies: parsed.lost_replies,
    crashes: parsed.crashes,
    stalls: parsed.stalls,
    rss_start_mb: parsed.rss_start_mb,
    rss_end_mb: parsed.rss_end_mb,
    rss_peak_mb: parsed.rss_peak_mb,
    rss_growth_mb_per_hr: parsed.rss_growth_mb_per_hr,
    read_p95_ms: parsed.read_p95_ms,
    write_p95_ms: parsed.write_p95_ms,
  };
}

async function main(): Promise<void> {
  const t0 = nowMs();
  const dataDir = process.argv[2];
  const outDir = process.argv[3];
  if (!dataDir || !outDir) {
    console.error('Usage: bun tests/test-1b.ts <data-dir> <out-dir>');
    process.exit(2);
  }
  const seed = Number(process.env.M0_SEED ?? '20261208');
  const durationSec = Math.max(1, Number(process.env.M0_1B_DURATION_SEC ?? '7200'));
  const workerCount = Math.max(1, Number(process.env.M0_1B_WORKERS ?? '4'));
  const initialRows = Math.max(100, Number(process.env.M0_1B_ROWS ?? '5000'));
  const errors: SafeError[] = [];

  const workDir = join(tmpdir(), `m0-1b-${process.pid}-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });
  const arms: Arm1bResult[] = [];

  try {
    const specs: Array<{ name: Arm1bResult['arm']; run: (dbPath: string) => Promise<Arm1bResult> }> = [
      { name: 'bun_threads', run: (p) => runBunArm('threads', p, durationSec, workerCount, initialRows) },
      { name: 'bun_processes', run: (p) => runBunArm('processes', p, durationSec, workerCount, initialRows) },
      { name: 'node_threads', run: (p) => runNodeArm('threads', p, durationSec, workerCount, initialRows, seed, outDir) },
      { name: 'node_processes', run: (p) => runNodeArm('processes', p, durationSec, workerCount, initialRows, seed, outDir) },
    ];

    // M0_1B_PARALLEL=1 runs the four arms at the same time (each on its own
    // database), so a two-hour-per-arm run takes two hours in all.
    const parallel = process.env.M0_1B_PARALLEL === '1';
    const runSpec = async (s: (typeof specs)[number]) => {
      const dbPath = join(workDir, `${s.name}.sqlite`);
      seedV2Db(dbPath, initialRows);
      return s.run(dbPath);
    };
    const results: Arm1bResult[] = [];
    if (parallel) results.push(...(await Promise.all(specs.map(runSpec))));
    else for (const s of specs) results.push(await runSpec(s));
    for (const res of results) {
      if (res.status !== 'ok') errors.push(makeError(res.reason_code, 'tests/test-1b.ts', 274));
      arms.push(res);
    }

    const payload = {
      test_id: '1b' as const,
      status: arms.every((a) => a.status === 'ok') ? ('ok' as const) : ('partial' as const),
      data_mode: 'synthetic' as const,
      platform: detectPlatform(),
      arch: detectArch(),
      seed,
      elapsed_ms: round(nowMs() - t0, 2),
      errors,
      configured_duration_sec: durationSec,
      worker_count: workerCount,
      initial_rows: initialRows,
      arms,
    };

    writeValidatedResult(outDir, '1b', payload);
    console.log(
      `Test 1b complete (${durationSec}s/arm): ` +
        arms
          .map((a) => `${a.arm}=reads:${a.total_reads},writes:${a.total_writes},corrupt:${a.corrupt_reads},lost:${a.lost_replies},crashes:${a.crashes}`)
          .join(' | '),
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
