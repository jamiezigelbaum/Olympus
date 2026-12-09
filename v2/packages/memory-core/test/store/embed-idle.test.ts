import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-ignore Bun built-in, with no @types/bun in this package.
import { dlopen } from 'bun:ffi';
// @ts-ignore Bun built-in, with no @types/bun in this package.
import { Database } from 'bun:sqlite';
import { test, withTempDir } from '../../../../testkit.ts';
import type { Store } from '../../src/contracts/store.ts';
import { openDatabase } from '../../src/store/driver.ts';
import { openStore } from '../../src/store/index.ts';
import { LEVEL_SECRET, type WorkStage } from '../../src/types.ts';
import { account, chunk, deps, indexVersion, message, replace } from './stepback-fixtures.ts';

const stages: readonly WorkStage[] = ['extract', 'screen', 'judge', 'embed'];
const now = 10_000;

function compileProbe(dir: string) {
  const path = join(dir, 'sqlite-step-probe.so');
  const source = fileURLToPath(new URL('./sqlite-step-probe.c', import.meta.url));
  const shared = process.platform === 'darwin' ? '-dynamiclib' : '-shared';
  execFileSync('cc', [shared, '-fPIC', source, '-o', path]);
  return path;
}

async function openProfiledStore(dir: string, probe: string) {
  // Attach SQLite's PROFILE hook to the real connection as openStore opens it.
  // Restore prepare immediately; every statement still runs through Bun's driver.
  const prepare = Database.prototype.prepare;
  let attached = false;
  Database.prototype.prepare = function (this: InstanceType<typeof Database>, ...args: unknown[]) {
    Database.prototype.prepare = prepare;
    this.loadExtension(probe, 'sqlite3_l1stepprobe_init');
    attached = true;
    return Reflect.apply(prepare, this, args);
  };
  try {
    const store = await openStore(dir, deps);
    assert.ok(attached, 'SQLite step probe never reached the Store connection');
    return store;
  } finally {
    Database.prototype.prepare = prepare;
  }
}

async function seed(store: Store, dir: string, accountId: string, from: number, to: number) {
  const db = await openDatabase(join(dir, 'olympus.db'), deps);
  const priority: string[] = [];
  try {
    for (let n = from; n < to; n++) {
      const covered = await message(store, accountId, `covered-${n}`);
      const active = chunk(`active-${n}`, covered.input.body_text!);
      const older = { ...active, id: `older-${n}`, chunk_index: 1, index_version: 'fixture-a' };
      const newer = { ...active, id: `newer-${n}`, chunk_index: 2, index_version: 'fixture-z' };
      assert.equal((await replace(store, covered, older, active, newer)).applied, true);
      // Make creation time independent of label. A store write sets one timestamp per batch.
      const dateChunk = db.prepare('UPDATE chunks SET created_at = created_at + ? WHERE id = ?');
      const direction = n % 2 === 0 ? 1 : -1;
      dateChunk.run(-direction, older.id);
      dateChunk.run(direction, newer.id);

      const secret = await message(store, accountId, `secret-${n}`);
      await store.upsertOwnerRule({
        target_kind: 'item',
        target_id: secret.item_id,
        rule_kind: 'tier',
        tier: LEVEL_SECRET,
        source_origin: 'dashboard',
      });

      for (const stage of stages) {
        const { item_id } = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic',
          external_id: `failed-${stage}-${n}`,
          media_kind: 'text',
          body_text: 'Synthetic retry candidate',
          body_hash: `failed-${stage}-${n}`,
          extract_status: stage === 'extract' ? 'pending' : 'ready',
        });
        if (stage === 'screen' || stage === 'embed') {
          await store.recordJudgeVerdict({
            item_id,
            level: 0,
            judged_hash: `failed-${stage}-${n}`,
            judge_version: 'fixture',
            model: 'synthetic',
          });
        }
        if (stage === 'screen') {
          // A ready row screened by an older revision, before its next screening pass.
          db.prepare('UPDATE items SET screened_hash = ? WHERE id = ?').run('old-hash', item_id);
        }
        // A pending judge also has unembedded text. Defer that work for the idle probe.
        const blockedStages = stage === 'judge' ? ([stage, 'embed'] as const) : [stage];
        const attempts = n % 2 === 0 ? 1 : deps.limits.WORK_MAX_ATTEMPTS;
        for (const blocked of blockedStages) {
          for (let attempt = 0; attempt < attempts; attempt++) {
            await store.recordWorkFailure({
              item_id,
              stage: blocked,
              error: 'Synthetic failure',
              now_ms: now,
            });
          }
        }
        if (n === 0) priority.push(item_id);
      }
      if (n === 0) priority.push(covered.item_id, secret.item_id);
    }
    return priority;
  } finally {
    db.close();
  }
}

async function checkIdleQueue() {
  if (process.platform === 'darwin') {
    // Apple's system SQLite has extension loading disabled. A fresh Bun process lets
    // this probe use Homebrew SQLite without changing the engine in other tests.
    const prefix = execFileSync('brew', ['--prefix', 'sqlite'], { encoding: 'utf8' }).trim();
    Database.setCustomSQLite(join(prefix, 'lib', 'libsqlite3.dylib'));
  }
  await withTempDir('l1-idle-steps-', async (dir) => {
    const probe = compileProbe(dir);
    const lib = dlopen(probe, {
      l1_begin_probe: { args: [], returns: 'void' },
      l1_end_probe: { args: [], returns: 'i32' },
    });
    try {
      const store = await openProfiledStore(dir, probe);
      try {
        const owner = await account(store);
        const n = 12;
        const priority = await seed(store, dir, owner.id, 0, n);
        const measure = async () => {
          const results: { stage: WorkStage; priority: boolean; steps: number; owed: string[] }[] =
            [];
          for (const stage of stages) {
            for (const priority_item_ids of [undefined, priority]) {
              const opts = {
                active_index_version: indexVersion,
                limit: 10,
                now_ms: now,
                priority_item_ids,
              };
              // Warm each call shape before comparing steady-state work.
              await store.nextPendingWork(stage, opts);
              lib.symbols.l1_begin_probe();
              let steps: number;
              let rows: Awaited<ReturnType<Store['nextPendingWork']>>;
              try {
                rows = await store.nextPendingWork(stage, opts);
              } finally {
                steps = lib.symbols.l1_end_probe();
              }
              assert.ok(steps > 0, `No SQLite steps captured for ${stage}`);
              results.push({
                stage,
                priority: priority_item_ids !== undefined,
                steps,
                owed: rows.map(({ item_id }) => item_id),
              });
            }
          }
          return results;
        };
        const small = await measure();
        await seed(store, dir, owner.id, n, 10 * n);
        const large = await measure();
        const failures = small.flatMap((first, index) => {
          const second = large[index]!;
          if (first.owed.length === 0 && second.owed.length === 0 && first.steps === second.steps) {
            return [];
          }
          return [{ small: first, large: second }];
        });
        assert.deepEqual(failures, [], 'idle queue results or VM steps changed');
      } finally {
        await store.close();
      }
    } finally {
      lib.close();
    }
  });
}

if (process.argv[2] === '--profile-idle-queue') {
  await checkIdleQueue();
} else {
  test('idle nextPendingWork executes flat SQLite VM work at every stage', () => {
    execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--profile-idle-queue'], {
      stdio: 'inherit',
    });
  });
}
