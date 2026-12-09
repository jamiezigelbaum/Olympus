// Fix 3: an empty embed queue does bounded work even as the embedded archive grows.
import { strict as assert } from 'node:assert';
import { join } from 'node:path';
// @ts-ignore Bun built-in, with no @types/bun in this package.
import { Database } from 'bun:sqlite';
// @ts-ignore Bun built-in, with no @types/bun in this package.
import { dlopen, ptr } from 'bun:ffi';
import type { Store } from '../../src/contracts/store.ts';
import { buildPendingWorkQuery } from '../../src/store/entities.ts';
import { account, chunk, indexVersion, message, replace, storeTest } from './stepback-fixtures.ts';

const opts = { active_index_version: indexVersion, limit: 10, now_ms: 10_000 };

function cString(value: string) {
  return Buffer.from(value + '\0');
}

function pendingStatementStatus(path: string, sql: string, params: readonly unknown[]) {
  // Bun's JS statement wrapper does not expose sqlite3_stmt_status.
  const pathToLibrary =
    process.platform === 'darwin' ? '/usr/lib/libsqlite3.dylib' : 'libsqlite3.so.0';
  const lib = dlopen(pathToLibrary, {
    sqlite3_open_v2: { args: ['ptr', 'ptr', 'i32', 'ptr'], returns: 'i32' },
    sqlite3_prepare_v2: { args: ['ptr', 'ptr', 'i32', 'ptr', 'ptr'], returns: 'i32' },
    sqlite3_bind_text: { args: ['ptr', 'i32', 'ptr', 'i32', 'ptr'], returns: 'i32' },
    sqlite3_bind_int64: { args: ['ptr', 'i32', 'i64'], returns: 'i32' },
    sqlite3_step: { args: ['ptr'], returns: 'i32' },
    sqlite3_stmt_status: { args: ['ptr', 'i32', 'i32'], returns: 'i32' },
    sqlite3_finalize: { args: ['ptr'], returns: 'i32' },
    sqlite3_close: { args: ['ptr'], returns: 'i32' },
  });
  const sqlite = lib.symbols;
  const connection = new BigUint64Array(1);
  const statement = new BigUint64Array(1);
  const strings: Buffer[] = [];
  try {
    assert.equal(sqlite.sqlite3_open_v2(ptr(cString(path)), ptr(connection), 1, null), 0);
    const db = Number(connection[0]);
    const prepared = sqlite.sqlite3_prepare_v2(db, ptr(cString(sql)), -1, ptr(statement), null);
    assert.equal(prepared, 0);
    const stmt = Number(statement[0]);
    for (const [offset, value] of params.entries()) {
      if (typeof value === 'string') {
        const bytes = cString(value);
        strings.push(bytes);
        assert.equal(sqlite.sqlite3_bind_text(stmt, offset + 1, ptr(bytes), -1, null), 0);
      } else {
        assert.equal(typeof value, 'number');
        assert.equal(sqlite.sqlite3_bind_int64(stmt, offset + 1, BigInt(value as number)), 0);
      }
    }
    assert.equal(sqlite.sqlite3_step(stmt), 101);
    return {
      // FULLSCAN_STEP counts rows advanced on full scans. VM_STEP also catches growing
      // index-range work, which need not increment FULLSCAN_STEP.
      fullScanRows: sqlite.sqlite3_stmt_status(stmt, 1, 0),
      vmSteps: sqlite.sqlite3_stmt_status(stmt, 4, 0),
    };
  } finally {
    if (statement[0]) {
      sqlite.sqlite3_finalize(Number(statement[0]));
    }
    strings.length = 0;
    if (connection[0]) {
      sqlite.sqlite3_close(Number(connection[0]));
    }
    lib.close();
  }
}

async function seed(store: Store, accountId: string, from: number, to: number, keepOld: boolean) {
  for (let n = from; n < to; n++) {
    const item = await message(store, accountId, `embedded-${n}`);
    const active = chunk(`idle-${n}`, item.input.body_text!);
    const old = {
      ...active,
      id: `old-idle-${n}`,
      chunk_index: 1,
      index_version: 'fixture-retired',
    };
    assert.equal((await replace(store, item, active, ...(keepOld ? [old] : []))).applied, true);
  }
}

for (const keepOld of [false, true]) {
  const versions = keepOld ? 'old and active embeddings' : 'active embeddings only';
  storeTest(`idle embed VM work stays flat at 10x with ${versions}`, async (store, dir) => {
    const owner = await account(store);
    const path = join(dir, 'olympus.db');
    const { sql, params } = buildPendingWorkQuery('embed', opts);
    const measure = async (itemCount: number) => {
      assert.deepEqual(await store.nextPendingWork('embed', opts), []);
      const db = new Database(path, { readonly: true });
      try {
        const embedded = db
          .query(
            'SELECT index_version, count(DISTINCT item_id) AS items FROM chunks ' +
              'WHERE embedding IS NOT NULL GROUP BY index_version ORDER BY index_version',
          )
          .all();
        const active = { index_version: indexVersion, items: itemCount };
        assert.deepEqual(
          embedded,
          keepOld ? [{ index_version: 'fixture-retired', items: itemCount }, active] : [active],
        );
        const plan = db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[];
        const status = pendingStatementStatus(path, sql, params);
        return { plan: plan.map(({ detail }) => detail), ...status };
      } finally {
        db.close();
      }
    };
    const n = 32;
    await seed(store, owner.id, 0, n, keepOld);
    const small = await measure(n);
    await seed(store, owner.id, n, 10 * n, keepOld);
    const large = await measure(10 * n);
    assert.equal(
      large.vmSteps,
      small.vmSteps,
      `SQLite VM steps grew from ${small.vmSteps} to ${large.vmSteps}`,
    );
    for (const result of [small, large]) {
      assert.equal(result.fullScanRows, 0);
      assert.doesNotMatch(result.plan.join('\n'), /\bSCAN\b/i);
    }
  });
}
