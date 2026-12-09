/**
 * M0 Test 2b-kill9: the kill -9 case of Test 2b alone, with the first use after it split up.
 *
 * Same made-up store as Test 2b (defaults 1.53M items, 533k names-only, 1.38M chunks). For each
 * SQLite driver: a writer process makes acknowledged writes (synchronous = FULL) and is killed
 * with SIGKILL after M0_2BK_ACKS acks; then a fresh process times, separately: process start
 * (spawn to its first line, before SQLite loads), opening the database (driver load, connection,
 * first schema read, which replays the WAL), first list, first read (one item and its chunks),
 * first search, and loading vectors (the 2b store holds none, so that is null). Then the
 * recovery check: acknowledged writes found, quick_check.
 */
import { Database } from 'bun:sqlite';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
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
import { nowMs, round } from '../lib/stats.ts';
import { seedBaseDb } from './test-2b.ts';

type Arm = 'bun_sqlite' | 'node_better_sqlite3';
const DRIVER = join(import.meta.dir, 'test-2b-kill9.mjs');
const STEP_TIMEOUT_MS = Number(process.env.M0_2BK_STEP_TIMEOUT_SEC ?? '600') * 1000;

function walBytes(dbPath: string): number {
  return existsSync(`${dbPath}-wal`) ? statSync(`${dbPath}-wal`).size : 0;
}

function command(arm: Arm): [string, string] {
  return arm === 'bun_sqlite' ? [process.execPath, 'bun'] : ['node', 'node'];
}

async function killWriter(arm: Arm, dbPath: string, acksWanted: number): Promise<number> {
  const [cmd, mode] = command(arm);
  const child = spawn(cmd, [DRIVER, mode, 'writer', dbPath], { stdio: ['ignore', 'pipe', 'ignore'] });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let maxAcked = 0;
  let killed = false;
  const kill = () => {
    if (!killed) {
      killed = true;
      child.kill('SIGKILL');
    }
  };
  await new Promise<void>((resolve) => {
    rl.on('line', (line) => {
      if (!line.startsWith('ACK:')) return;
      const n = Number(line.slice(4));
      if (n > maxAcked) maxAcked = n;
      if (maxAcked >= acksWanted) kill();
    });
    const timer = setTimeout(kill, STEP_TIMEOUT_MS);
    child.on('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  return maxAcked;
}

async function openAfterKill(arm: Arm, dbPath: string, readId: string) {
  const [cmd, mode] = command(arm);
  const t0 = nowMs();
  const child = spawn(cmd, [DRIVER, mode, 'open', dbPath, readId], { stdio: ['ignore', 'pipe', 'pipe'] });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let upMs: number | null = null;
  let result: Record<string, unknown> | null = null;
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => {
    stderr += d.toString('utf8');
  });
  await new Promise<void>((resolve) => {
    rl.on('line', (line) => {
      if (line === 'UP') upMs = nowMs() - t0;
      else if (line.startsWith('{')) {
        try {
          result = JSON.parse(line);
        } catch {
          result = null;
        }
      }
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), STEP_TIMEOUT_MS);
    child.on('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  return { upMs, result: result as Record<string, unknown> | null, stderr };
}

async function runArm(arm: Arm, baseDb: string, workDir: string, readId: string, acksWanted: number, outDir: string) {
  const dbPath = join(workDir, `${arm}.sqlite`);
  copyFileSync(baseDb, dbPath);
  try {
    const acked = await killWriter(arm, dbPath, acksWanted);
    const walAfterKill = walBytes(dbPath);
    const { upMs, result, stderr } = await openAfterKill(arm, dbPath, readId);
    const ok = result?.ok === true;
    if (!ok) localLog(outDir, '2b-kill9', `${arm} open failed: ${stderr.slice(0, 300)}`);
    const n = (k: string) => (typeof result?.[k] === 'number' ? (result[k] as number) : null);
    const recovered = typeof result?.recovered_writes === 'number' ? (result.recovered_writes as number) : 0;
    return {
      arm,
      status: ok ? ('ok' as const) : ('failed' as const),
      reason_code: (ok ? 'none' : 'helper_protocol_error') as ErrorCode,
      acked_writes: acked,
      wal_bytes_after_kill: walAfterKill,
      process_start_ms: upMs !== null ? round(upMs, 3) : null,
      open_ms: n('open_ms'),
      first_list_ms: n('first_list_ms'),
      first_read_ms: n('first_read_ms'),
      first_search_ms: n('first_search_ms'),
      load_vectors_ms: null,
      recovered_writes: recovered,
      lost_acked_writes: ok ? Math.max(0, acked - recovered) : 0,
      integrity_ok: result?.integrity_ok === true,
      wal_bytes_after_open: typeof result?.wal_bytes_after_open === 'number' ? (result.wal_bytes_after_open as number) : 0,
    };
  } finally {
    for (const s of ['', '-wal', '-shm']) rmSync(`${dbPath}${s}`, { force: true });
  }
}

async function main(): Promise<void> {
  const t0 = nowMs();
  const outDir = process.argv[3];
  if (!process.argv[2] || !outDir) {
    console.error('Usage: bun tests/test-2b-kill9.ts <data-dir> <out-dir>');
    process.exit(2);
  }
  const seed = Number(process.env.M0_SEED ?? '20261208');
  const items = Math.max(500, Number(process.env.M0_2B_ITEMS ?? '1530000'));
  const namesOnly = Math.min(items - 1, Math.max(0, Number(process.env.M0_2B_NAMES_ONLY ?? '533000')));
  const chunks = Math.max(items - namesOnly, Number(process.env.M0_2B_CHUNKS ?? '1380000'));
  const acksWanted = Math.max(1, Number(process.env.M0_2BK_ACKS ?? '40'));
  const errors: SafeError[] = [];

  const workDir = join(tmpdir(), `m0-2bk-${process.pid}-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });
  try {
    const baseDb = join(workDir, 'base.sqlite');
    seedBaseDb(baseDb, items, namesOnly, chunks);
    // A text item (with chunks) from the middle of the store.
    const seedDb = new Database(baseDb, { readonly: true });
    const readId = (
      seedDb.query('SELECT id FROM items WHERE body_text IS NOT NULL LIMIT 1 OFFSET ?').get(Math.floor((items - namesOnly) / 2)) as { id: string }
    ).id;
    seedDb.close();
    const arms = [];
    const write = (status: 'ok' | 'partial') =>
      writeValidatedResult(outDir, '2b-kill9', {
        test_id: '2b-kill9' as const,
        status,
        data_mode: 'synthetic' as const,
        platform: detectPlatform(),
        arch: detectArch(),
        seed,
        elapsed_ms: round(nowMs() - t0, 2),
        errors,
        total_items: items,
        names_only_items: namesOnly,
        chunks,
        vectors_in_store: 0,
        arms,
      });
    for (const arm of ['bun_sqlite', 'node_better_sqlite3'] as const) {
      const r = await runArm(arm, baseDb, workDir, readId, acksWanted, outDir);
      if (r.status !== 'ok') errors.push(makeError(r.reason_code, 'tests/test-2b-kill9.ts', 178));
      arms.push(r);
      write('partial');
    }
    write(arms.every((a) => a.status === 'ok') ? 'ok' : 'partial');
    console.log(
      `Test 2b-kill9 complete (items=${items}): ` +
        arms
          .map((a) => `${a.arm} start=${a.process_start_ms} open=${a.open_ms} list=${a.first_list_ms} read=${a.first_read_ms} search=${a.first_search_ms} lost=${a.lost_acked_writes}`)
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
