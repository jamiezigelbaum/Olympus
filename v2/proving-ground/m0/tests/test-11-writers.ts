/**
 * M0 Test 11-writers: writes that arrive during the rule raise.
 *
 * Same made-up store and raise as Test 11 (defaults 1.53M items, raise 500,000). While the raise
 * transaction holds the write lock, 20 ordinary writes and one approval-decision write arrive
 * from other threads, each on its own connection with the same busy_timeout. Records how long
 * each waited and whether any failed (a busy_timeout that expires is a failure). A second arm
 * per driver sends the same writes through one writer inside the engine process instead: a
 * queue served by the connection that runs the raise, queued behind it, no second connection
 * (`*_engine_queue`). Both drivers:
 *   - bun_sqlite          (Bun + bun:sqlite + worker threads)
 *   - node_better_sqlite3 (Node + better-sqlite3 + worker_threads)
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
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
import type { ARM_11W } from '../lib/schemas.ts';
import { nowMs, round } from '../lib/stats.ts';
import { seedRuleRaiseDb } from './test-11.ts';

type Arm = (typeof ARM_11W)[number];

function runArm(arm: Arm, dbPath: string, busyMs: number, writers: number, staggerMs: number, outDir: string) {
  const driver = join(import.meta.dir, 'test-11-writers.mjs');
  const [cmd, mode] = arm.startsWith('bun_sqlite') ? [process.execPath, 'bun'] : ['node', 'node'];
  const writePath = arm.endsWith('_engine_queue') ? 'queue' : 'conn';
  const proc = spawnSync(cmd, [driver, mode, dbPath, String(busyMs), String(writers), String(staggerMs), writePath], {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  let p: Record<string, unknown> = {};
  try {
    p = JSON.parse((proc.stdout ?? '').trim().split('\n').pop() || '{}');
  } catch {
    p = {};
  }
  const ok = proc.status === 0 && p.ok === true;
  if (!ok) localLog(outDir, '11-writers', `${arm} failed: status=${proc.status} ${(proc.stderr ?? '').slice(0, 300)}`);
  const n = (k: string) => (typeof p[k] === 'number' ? (p[k] as number) : null);
  const i = (k: string) => (typeof p[k] === 'number' ? (p[k] as number) : 0);
  return {
    arm,
    status: ok ? ('ok' as const) : ('failed' as const),
    reason_code: (ok ? 'none' : 'helper_protocol_error') as ErrorCode,
    tx_ms: n('tx_ms'),
    rows_updated: i('rows_updated'),
    writes_total: i('writes_total'),
    writes_ok: i('writes_ok'),
    writes_failed: i('writes_failed'),
    writes_busy: i('writes_busy'),
    writes_arrived_during_tx: i('writes_arrived_during_tx'),
    ordinary_wait_p50_ms: n('ordinary_wait_p50_ms'),
    ordinary_wait_max_ms: n('ordinary_wait_max_ms'),
    approval_ok: p.approval_ok === true,
    approval_wait_ms: n('approval_wait_ms'),
    longest_wait_ms: n('longest_wait_ms'),
  };
}

async function main(): Promise<void> {
  const t0 = nowMs();
  const outDir = process.argv[3];
  if (!process.argv[2] || !outDir) {
    console.error('Usage: bun tests/test-11-writers.ts <data-dir> <out-dir>');
    process.exit(2);
  }
  const seed = Number(process.env.M0_SEED ?? '20261208');
  const totalItems = Math.max(1000, Number(process.env.M0_11_ITEMS ?? '1530000'));
  const raiseCount = Math.min(totalItems - 100, Math.max(100, Number(process.env.M0_11_RAISE_COUNT ?? '500000')));
  const writers = Math.max(1, Number(process.env.M0_11W_WRITERS ?? '20'));
  const busyMs = Math.max(1, Number(process.env.M0_11W_BUSY_MS ?? '5000'));
  const staggerMs = Math.max(0, Number(process.env.M0_11W_STAGGER_MS ?? '20'));
  const errors: SafeError[] = [];

  const workDir = join(tmpdir(), `m0-11w-${process.pid}-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });
  try {
    const baseDb = join(workDir, 'base.sqlite');
    seedRuleRaiseDb(baseDb, totalItems, raiseCount);
    const arms = [];
    for (const arm of ['bun_sqlite', 'node_better_sqlite3', 'bun_sqlite_engine_queue', 'node_better_sqlite3_engine_queue'] as const) {
      const db = join(workDir, `${arm}.sqlite`);
      copyFileSync(baseDb, db);
      const r = runArm(arm, db, busyMs, writers, staggerMs, outDir);
      if (r.status !== 'ok') errors.push(makeError(r.reason_code, 'tests/test-11-writers.ts', 95));
      arms.push(r);
      rmSync(db, { force: true });
      rmSync(`${db}-wal`, { force: true });
      rmSync(`${db}-shm`, { force: true });
    }
    const payload = {
      test_id: '11-writers' as const,
      status: arms.every((a) => a.status === 'ok') ? ('ok' as const) : ('partial' as const),
      data_mode: 'synthetic' as const,
      platform: detectPlatform(),
      arch: detectArch(),
      seed,
      elapsed_ms: round(nowMs() - t0, 2),
      errors,
      total_items: totalItems,
      raise_count: raiseCount,
      ordinary_writers: writers,
      busy_timeout_ms: busyMs,
      stagger_ms: staggerMs,
      arms,
    };
    writeValidatedResult(outDir, '11-writers', payload);
    console.log(
      `Test 11-writers complete (${raiseCount}/${totalItems}): ` +
        arms.map((a) => `${a.arm} tx=${a.tx_ms}ms ok=${a.writes_ok}/${a.writes_total} longest=${a.longest_wait_ms}ms`).join(' | '),
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
