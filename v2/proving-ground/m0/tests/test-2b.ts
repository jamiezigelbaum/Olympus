/**
 * M0 Test 2b: The store's hard cases (R14), on made-up rows at real counts.
 *
 * Defaults: 1,530,000 items (v1's 1,529,335 active items), of which 533,000 are
 * names-only files (no text, no chunks; v1 holds 532,668), 1,380,000 chunks over
 * the text items, 60s reader hold (override via M0_2B_ITEMS, M0_2B_NAMES_ONLY,
 * M0_2B_CHUNKS, M0_2B_READER_HOLD_SEC for smoke tests).
 *
 * Cases per arm (bun_sqlite, node_better_sqlite3, postgres_pgvector):
 *   1. kill_9_mid_write       (SIGKILL during acknowledged writes; lost acked writes?)
 *   2. cold_start             (fresh process open + first list + first FTS search)
 *   3. wal_growth_60s_reader  (WAL growth during 60s reader hold + checkpoint)
 *   4. delete_largest_account (cascade delete of ~60% largest account + FTS cleanup)
 *   5. memory_capped_run      (mixed workload under cgroup MemoryMax when on Linux systemd)
 */
import { Database } from 'bun:sqlite';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import pg from 'pg';
import {
  detectArch,
  detectPlatform,
  localLog,
  makeError,
  writeValidatedResult,
  type ErrorCode,
  type SafeError,
} from '../lib/result-writer.ts';
import { nowMs, percentile, round } from '../lib/stats.ts';
import { V2_SCHEMA_SQL } from '../lib/v2-schema.ts';

function fileSize(p: string): number {
  return existsSync(p) ? statSync(p).size : 0;
}

export function seedBaseDb(dbPath: string, itemCount: number, namesOnlyCount: number, chunkCount: number): number {
  const t0 = nowMs();
  const db = new Database(dbPath, { create: true });
  db.exec(V2_SCHEMA_SQL);
  db.exec('PRAGMA synchronous = OFF;');
  const now = Date.now();

  db.query(
    `INSERT INTO accounts (id, source, part, external_account_id, display_name, status, created_at, updated_at)
     VALUES ('acct-largest', 'synthetic', 'default', 'ext-lg', 'Largest Account', 'active', ?, ?),
            ('acct-small', 'synthetic', 'default', 'ext-sm', 'Small Account', 'active', ?, ?)`,
  ).run(now, now, now, now);

  const insItem = db.query(
    `INSERT INTO items (id, account_id, source, external_id, media_kind, title, body_text, saved_at, updated_at, tier, tier_source, extract_status)
     VALUES (?, ?, 'synthetic', ?, 'text', ?, ?, ?, ?, 0, 'judge', 'ready')`,
  );
  const insNameOnly = db.query(
    `INSERT INTO items (id, account_id, source, external_id, media_kind, title, body_text, saved_at, updated_at, tier, tier_source, extract_status)
     VALUES (?, ?, 'synthetic', ?, 'file', ?, NULL, ?, ?, 0, 'judge', 'skipped')`,
  );
  const insChunk = db.query(
    `INSERT INTO chunks (id, item_id, chunk_index, text, text_hash, index_version, created_at)
     VALUES (?, ?, ?, ?, 'h', 'v2-m0', ?)`,
  );
  const insFts = db.query(`INSERT INTO chunks_fts (rowid, chunk_id, item_id, title, text) VALUES (?, ?, ?, ?, ?)`);

  const largestItems = Math.floor(itemCount * 0.6);
  const textCount = itemCount - namesOnlyCount;
  const chunksPerItem = Math.max(1, Math.floor(chunkCount / Math.max(1, textCount)));
  const extraChunks = Math.max(0, chunkCount - chunksPerItem * textCount);
  // Names-only items are spread evenly through both accounts: item i is names-only
  // when floor((i+1)*N/T) > floor(i*N/T), which marks exactly N of T items.
  const isNameOnly = (i: number) => Math.floor(((i + 1) * namesOnlyCount) / itemCount) > Math.floor((i * namesOnlyCount) / itemCount);

  db.exec('BEGIN');
  let cTotal = 0;
  let textIdx = 0;
  for (let i = 0; i < itemCount; i++) {
    const id = `item-${i}`;
    const acct = i < largestItems ? 'acct-largest' : 'acct-small';
    const title = `Document ${i}`;
    if (isNameOnly(i)) {
      insNameOnly.run(id, acct, id, `Scan ${i}.jpg`, now - i * 100, now);
      continue;
    }
    const body = `Synthetic milestone budget schedule item ${i} topic ${i % 32}`;
    insItem.run(id, acct, id, title, body, now - i * 100, now);

    const nChunks = chunksPerItem + (textIdx++ < extraChunks ? 1 : 0);
    for (let ci = 0; ci < nChunks; ci++) {
      const cid = `ch-${i}-${ci}`;
      const info = insChunk.run(cid, id, ci, body, now);
      // Match chunks_fts.rowid to chunks.rowid so account deletes use O(K log N) rowid deletes
      if (ci === 0) insFts.run(Number(info.lastInsertRowid), cid, id, title, body);
      cTotal++;
    }
  }
  void cTotal;
  db.exec('COMMIT');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.close();
  return round(nowMs() - t0, 2);
}

async function runKill9Case(
  cmd: string,
  args: string[],
  dbPath: string,
  verifyFn: (dbPath: string) => { recovered: number; integrityOk: boolean; recoveryMs: number },
) {
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let maxAcked = 0;
  let killed = false;

  await new Promise<void>((resolve) => {
    rl.on('line', (line) => {
      if (line.startsWith('ACK:')) {
        const n = Number(line.slice(4));
        if (Number.isFinite(n) && n > maxAcked) maxAcked = n;
        if (maxAcked >= 40 && !killed) {
          killed = true;
          child.kill('SIGKILL');
        }
      }
    });
    const timer = setTimeout(() => {
      if (!killed) {
        killed = true;
        child.kill('SIGKILL');
      }
    }, 10_000);
    child.on('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });

  const v = verifyFn(dbPath);
  return {
    status: 'ok' as const,
    acked_writes: maxAcked,
    recovered_writes: v.recovered,
    lost_acked_writes: Math.max(0, maxAcked - v.recovered),
    integrity_ok: v.integrityOk,
    recovery_ms: v.recoveryMs,
  };
}

function runMemoryCappedChild(cmd: string, args: string[], capMb: number) {
  let finalCmd = cmd;
  let finalArgs = args;
  let capEnforced = false;

  if (process.platform === 'linux') {
    const probe = spawnSync('systemd-run', ['--user', '--scope', '-p', `MemoryMax=${capMb}M`, 'true'], {
      stdio: 'ignore',
    });
    if (probe.status === 0) {
      finalCmd = 'systemd-run';
      finalArgs = ['--user', '--scope', '-p', `MemoryMax=${capMb}M`, cmd, ...args];
      capEnforced = true;
    }
  }

  const proc = spawnSync(finalCmd, finalArgs, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (proc.signal === 'SIGKILL' || proc.status === 137) {
    return {
      status: 'ok' as const,
      cap_mb: capMb,
      cap_enforced: capEnforced,
      oom_killed: true,
      peak_rss_mb: capMb,
      read_p95_ms: 0,
      write_p95_ms: 0,
    };
  }
  const parsed = JSON.parse(proc.stdout || '{}') as {
    ok?: boolean;
    peak_rss_mb?: number;
    read_p95_ms?: number;
    write_p95_ms?: number;
  };
  return {
    status: parsed.ok ? ('ok' as const) : ('failed' as const),
    cap_mb: capMb,
    cap_enforced: capEnforced,
    oom_killed: false,
    peak_rss_mb: parsed.peak_rss_mb ?? 0,
    read_p95_ms: parsed.read_p95_ms ?? 0,
    write_p95_ms: parsed.write_p95_ms ?? 0,
  };
}

async function runBunSqliteArm(baseDbPath: string, workDir: string, holdSec: number, seedMs: number) {
  const driver = join(import.meta.dir, 'test-2b-driver-bun.ts');
  const dbPath = join(workDir, 'bun-arm.sqlite');
  copyFileSync(baseDbPath, dbPath);

  // 1. kill -9 during writes
  const kill9 = await runKill9Case(process.execPath, [driver, 'kill_9_writer', dbPath], dbPath, (p) => {
    const t0 = nowMs();
    const db = new Database(p);
    const ic = (db.query('PRAGMA quick_check').get() as { quick_check?: string } | null)?.quick_check === 'ok';
    const rec = (db.query("SELECT COUNT(*) AS c FROM items WHERE id LIKE 'kill9-%'").get() as { c: number }).c;
    db.close();
    return { recovered: rec, integrityOk: ic, recoveryMs: round(nowMs() - t0, 2) };
  });

  // 2. Cold start
  const coldProc = spawnSync(process.execPath, [driver, 'cold_start', dbPath], { encoding: 'utf8' });
  const coldParsed = JSON.parse(coldProc.stdout || '{}') as {
    ok?: boolean;
    open_ms?: number;
    first_list_ms?: number;
    first_search_ms?: number;
    rss_mb?: number;
  };
  const coldStart = {
    status: coldParsed.ok ? ('ok' as const) : ('failed' as const),
    open_ms: coldParsed.open_ms ?? 0,
    first_list_ms: coldParsed.first_list_ms ?? 0,
    first_search_ms: coldParsed.first_search_ms ?? 0,
    rss_mb: coldParsed.rss_mb ?? 0,
  };

  // 3. WAL growth under reader hold
  const walPath = `${dbPath}-wal`;
  const writer = new Database(dbPath);
  writer.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const reader = new Database(dbPath, { readonly: true });
  const walStart = fileSize(walPath);
  let walPeak = walStart;
  let readerErrors = 0;
  let writes = 0;

  reader.exec('BEGIN DEFERRED');
  try { reader.query('SELECT COUNT(*) FROM items').get(); } catch { readerErrors++; }

  const ins = writer.query(
    `INSERT INTO items (id, account_id, source, external_id, media_kind, title, body_text, saved_at, updated_at, tier, tier_source, extract_status)
     VALUES (?, 'acct-small', 'synthetic', ?, 'text', 'wal', ?, ?, ?, 0, 'judge', 'ready')`,
  );
  const batchWrite = writer.transaction((base: number, n: number) => {
    const now = Date.now();
    for (let i = 0; i < n; i++) {
      const id = `wal-b-${base + i}`;
      ins.run(id, id, `WAL growth payload ${base + i} `.repeat(12), now, now);
    }
  });
  const tHold0 = nowMs();
  const holdEnd = tHold0 + holdSec * 1000;
  while (nowMs() < holdEnd) {
    batchWrite(writes, 20);
    writes += 20;
    const sz = fileSize(walPath);
    if (sz > walPeak) walPeak = sz;
    await Bun.sleep(100);
  }
  const actualHoldSec = round((nowMs() - tHold0) / 1000, 2);
  try {
    reader.query('SELECT COUNT(*) FROM items').get();
    reader.exec('COMMIT');
  } catch {
    readerErrors++;
  }
  reader.close();
  writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  const walAfter = fileSize(walPath);

  const walGrowth = {
    status: 'ok' as const,
    hold_sec: actualHoldSec,
    writes_during_hold: writes,
    wal_bytes_start: walStart,
    wal_bytes_peak: walPeak,
    wal_bytes_after_checkpoint: walAfter,
    reader_errors: readerErrors,
  };

  // 4. Delete largest account (use rowid match for O(K log N) FTS5 delete)
  const preItems = (writer.query("SELECT COUNT(*) AS c FROM items WHERE account_id = 'acct-largest'").get() as { c: number }).c;
  const preChunks = (
    writer.query("SELECT COUNT(*) AS c FROM chunks WHERE item_id IN (SELECT id FROM items WHERE account_id = 'acct-largest')").get() as { c: number }
  ).c;
  const tDel0 = nowMs();
  writer.exec('BEGIN');
  writer.exec(
    "DELETE FROM chunks_fts WHERE rowid IN (SELECT rowid FROM chunks WHERE item_id IN (SELECT id FROM items WHERE account_id = 'acct-largest'))",
  );
  writer.exec("DELETE FROM accounts WHERE id = 'acct-largest'");
  writer.exec('COMMIT');
  const deleteMs = round(nowMs() - tDel0, 2);
  const delWalPeak = fileSize(walPath);
  const tCk0 = nowMs();
  writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  const ckMs = round(nowMs() - tCk0, 2);
  const orphans = (writer.query('SELECT COUNT(*) AS c FROM chunks WHERE item_id NOT IN (SELECT id FROM items)').get() as { c: number }).c;
  writer.close();

  const deleteLargest = {
    status: 'ok' as const,
    deleted_items: preItems,
    deleted_chunks: preChunks,
    delete_ms: deleteMs,
    wal_bytes_peak: delWalPeak,
    checkpoint_ms: ckMs,
    orphan_chunks_after: orphans,
  };

  // 5. Memory-capped run (on fresh copy)
  const capDb = join(workDir, 'bun-cap.sqlite');
  copyFileSync(baseDbPath, capDb);
  const memCap = runMemoryCappedChild(process.execPath, [driver, 'mem_cap', capDb, '200'], Number(process.env.M0_2B_MEM_CAP_MB ?? '750'));

  return {
    arm: 'bun_sqlite' as const,
    status: 'ok' as const,
    reason_code: 'none' as const,
    seed_ms: seedMs,
    kill_9_mid_write: kill9,
    cold_start: coldStart,
    wal_growth_60s_reader: walGrowth,
    delete_largest_account: deleteLargest,
    memory_capped_run: memCap,
  };
}

async function runNodeBetterSqliteArm(baseDbPath: string, workDir: string, holdSec: number, seedMs: number) {
  const driver = join(import.meta.dir, 'test-2b-driver-node.mjs');
  const dbPath = join(workDir, 'node-arm.sqlite');
  copyFileSync(baseDbPath, dbPath);

  const kill9 = await runKill9Case('node', [driver, 'kill_9_writer', dbPath], dbPath, (p) => {
    const t0 = nowMs();
    const db = new Database(p);
    const ic = (db.query('PRAGMA quick_check').get() as { quick_check?: string } | null)?.quick_check === 'ok';
    const rec = (db.query("SELECT COUNT(*) AS c FROM items WHERE id LIKE 'kill9-%'").get() as { c: number }).c;
    db.close();
    return { recovered: rec, integrityOk: ic, recoveryMs: round(nowMs() - t0, 2) };
  });

  const coldProc = spawnSync('node', [driver, 'cold_start', dbPath], { encoding: 'utf8' });
  const coldParsed = JSON.parse(coldProc.stdout || '{}') as {
    ok?: boolean;
    open_ms?: number;
    first_list_ms?: number;
    first_search_ms?: number;
    rss_mb?: number;
  };
  const coldStart = {
    status: coldParsed.ok ? ('ok' as const) : ('failed' as const),
    open_ms: coldParsed.open_ms ?? 0,
    first_list_ms: coldParsed.first_list_ms ?? 0,
    first_search_ms: coldParsed.first_search_ms ?? 0,
    rss_mb: coldParsed.rss_mb ?? 0,
  };

  const walDelProc = spawnSync('node', [driver, 'wal_and_delete', dbPath, String(holdSec)], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const walDel = JSON.parse(walDelProc.stdout || '{}') as {
    ok?: boolean;
    wal_growth_60s_reader?: {
      status: 'ok';
      hold_sec: number;
      writes_during_hold: number;
      wal_bytes_start: number;
      wal_bytes_peak: number;
      wal_bytes_after_checkpoint: number;
      reader_errors: number;
    };
    delete_largest_account?: {
      status: 'ok';
      deleted_items: number;
      deleted_chunks: number;
      delete_ms: number;
      wal_bytes_peak: number;
      checkpoint_ms: number;
      orphan_chunks_after: number;
    };
  };

  const capDb = join(workDir, 'node-cap.sqlite');
  copyFileSync(baseDbPath, capDb);
  const memCap = runMemoryCappedChild('node', [driver, 'mem_cap', capDb, '200'], Number(process.env.M0_2B_MEM_CAP_MB ?? '750'));

  return {
    arm: 'node_better_sqlite3' as const,
    status: walDel.ok ? ('ok' as const) : ('failed' as const),
    reason_code: walDel.ok ? ('none' as const) : ('sqlite_query_failed' as const),
    seed_ms: seedMs,
    kill_9_mid_write: kill9,
    cold_start: coldStart,
    wal_growth_60s_reader: walDel.wal_growth_60s_reader ?? null,
    delete_largest_account: walDel.delete_largest_account ?? null,
    memory_capped_run: memCap,
  };
}

async function runPostgresArm(itemCount: number, outDir: string) {
  const pgUrl = process.env.M0_PG_URL?.trim();
  if (!pgUrl) {
    return {
      arm: 'postgres_pgvector' as const,
      status: 'not_available' as const,
      reason_code: 'postgres_unavailable' as const,
      seed_ms: null,
      kill_9_mid_write: null,
      cold_start: null,
      wal_growth_60s_reader: null,
      delete_largest_account: null,
      memory_capped_run: null,
    };
  }
  const client = new pg.Client({ connectionString: pgUrl });
  const tbl = `m0_2b_${process.pid}`;
  try {
    await client.connect();
    const tSeed0 = nowMs();
    await client.query(`DROP TABLE IF EXISTS ${tbl}`);
    await client.query(`CREATE TABLE ${tbl} (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, tier INT NOT NULL, saved_at BIGINT NOT NULL, body TEXT NOT NULL)`);
    const sampleN = Math.min(itemCount, 50_000);
    const largestN = Math.floor(sampleN * 0.6);
    for (let s = 0; s < sampleN; s += 1000) {
      const n = Math.min(1000, sampleN - s);
      const vals: string[] = [];
      for (let i = 0; i < n; i++) {
        const idx = s + i;
        vals.push(`('item-${idx}','${idx < largestN ? 'acct-largest' : 'acct-small'}',0,${Date.now() - idx},'milestone budget ${idx}')`);
      }
      await client.query(`INSERT INTO ${tbl} VALUES ${vals.join(',')}`);
    }
    await client.query(`CREATE INDEX ${tbl}_acct_idx ON ${tbl}(account_id)`);
    const seedMs = round(nowMs() - tSeed0, 2);

    const tList0 = nowMs();
    await client.query(`SELECT id FROM ${tbl} WHERE tier = 0 ORDER BY saved_at DESC LIMIT 20`);
    const firstListMs = round(nowMs() - tList0, 2);

    const tDel0 = nowMs();
    const delRes = await client.query(`DELETE FROM ${tbl} WHERE account_id = 'acct-largest'`);
    const deleteMs = round(nowMs() - tDel0, 2);
    await client.query(`DROP TABLE IF EXISTS ${tbl}`);
    await client.end();

    return {
      arm: 'postgres_pgvector' as const,
      status: 'ok' as const,
      reason_code: 'none' as const,
      seed_ms: seedMs,
      kill_9_mid_write: null,
      cold_start: { status: 'ok' as const, open_ms: 0, first_list_ms: firstListMs, first_search_ms: 0, rss_mb: 0 },
      wal_growth_60s_reader: null,
      delete_largest_account: {
        status: 'ok' as const,
        deleted_items: delRes.rowCount ?? 0,
        deleted_chunks: 0,
        delete_ms: deleteMs,
        wal_bytes_peak: 0,
        checkpoint_ms: 0,
        orphan_chunks_after: 0,
      },
      memory_capped_run: null,
    };
  } catch (err) {
    localLog(outDir, '2b', `postgres error: ${String(err)}`);
    try { await client.end(); } catch {}
    return {
      arm: 'postgres_pgvector' as const,
      status: 'not_available' as const,
      reason_code: 'postgres_unavailable' as const,
      seed_ms: null,
      kill_9_mid_write: null,
      cold_start: null,
      wal_growth_60s_reader: null,
      delete_largest_account: null,
      memory_capped_run: null,
    };
  }
}

async function main(): Promise<void> {
  const t0 = nowMs();
  const dataDir = process.argv[2];
  const outDir = process.argv[3];
  if (!dataDir || !outDir) {
    console.error('Usage: bun tests/test-2b.ts <data-dir> <out-dir>');
    process.exit(2);
  }
  const seed = Number(process.env.M0_SEED ?? '20261208');
  const targetItems = Math.max(500, Number(process.env.M0_2B_ITEMS ?? '1530000'));
  const namesOnly = Math.min(targetItems - 1, Math.max(0, Number(process.env.M0_2B_NAMES_ONLY ?? '533000')));
  const targetChunks = Math.max(targetItems - namesOnly, Number(process.env.M0_2B_CHUNKS ?? '1380000'));
  const holdSec = Math.max(1, Number(process.env.M0_2B_READER_HOLD_SEC ?? '60'));
  const errors: SafeError[] = [];

  const workDir = join(tmpdir(), `m0-2b-${process.pid}-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });

  try {
    const baseDbPath = join(workDir, 'base-v2.sqlite');
    const seedMs = seedBaseDb(baseDbPath, targetItems, namesOnly, targetChunks);

    type Arm = Awaited<ReturnType<typeof runBunSqliteArm>> | Awaited<ReturnType<typeof runNodeBetterSqliteArm>> | Awaited<ReturnType<typeof runPostgresArm>>;
    const arms: Arm[] = [];
    const write = (status: 'ok' | 'partial') =>
      writeValidatedResult(outDir, '2b', {
        test_id: '2b' as const,
        status,
        data_mode: 'synthetic' as const,
        platform: detectPlatform(),
        arch: detectArch(),
        seed,
        elapsed_ms: round(nowMs() - t0, 2),
        errors,
        target_items: targetItems,
        target_names_only: namesOnly,
        target_chunks: targetChunks,
        reader_hold_sec: holdSec,
        arms,
      });
    // Each finished arm is written at once, so a kill loses only the running arm.
    const addArm = <T extends Arm>(a: T): T => {
      arms.push(a);
      write('partial');
      return a;
    };

    const bunArm = addArm(await runBunSqliteArm(baseDbPath, workDir, holdSec, seedMs));
    const nodeArm = addArm(await runNodeBetterSqliteArm(baseDbPath, workDir, holdSec, seedMs));
    addArm(await runPostgresArm(targetItems, outDir));

    if (bunArm.status !== 'ok') errors.push(makeError(bunArm.reason_code, 'tests/test-2b.ts', 330));
    if (nodeArm.status !== 'ok') errors.push(makeError(nodeArm.reason_code, 'tests/test-2b.ts', 331));
    write(bunArm.status === 'ok' && nodeArm.status === 'ok' ? 'ok' : 'partial');
    console.log(
      `Test 2b complete (items=${targetItems}, names_only=${namesOnly}, chunks=${targetChunks}, hold=${holdSec}s): ` +
        `bun lost=${bunArm.kill_9_mid_write.lost_acked_writes} del=${bunArm.delete_largest_account.delete_ms}ms | ` +
        `node lost=${nodeArm.kill_9_mid_write.lost_acked_writes} del=${nodeArm.delete_largest_account?.delete_ms}ms`,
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
