import { strict as assert } from 'node:assert';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, withTempDir } from '../../../../testkit.ts';
import { accountHelperFolder, accountOriginalPath } from '../../src/account-files.ts';
import type { Store, StoreDeps, UpsertItemInput } from '../../src/contracts/store.ts';
import { openStore } from '../../src/store/index.ts';
import { Database } from './sqlite-recorder.ts';
import { account, deps } from './stepback-fixtures.ts';

interface NativeStatement {
  all(): unknown[];
  get(...args: unknown[]): unknown;
}
interface NativeConnection {
  readonly filename: string;
  readonly inTransaction: boolean;
  close(): void;
  exec(sql: string): void;
  prepare(sql: string): NativeStatement;
}

const busy = { code: 'SQLITE_BUSY' };

async function openObservedStore(
  dir: string,
  options: StoreDeps,
  beforeExec?: (sql: string) => void,
) {
  const path = join(dir, 'olympus.db');
  const exec = Database.prototype.exec;
  let connection: NativeConnection | undefined;
  Database.prototype.exec = function (this: NativeConnection, sql: string) {
    if (this.filename === path) {
      connection = this;
      Database.prototype.exec = exec;
      this.exec = (statement) => {
        beforeExec?.(statement);
        exec.call(this, statement);
      };
      return this.exec(sql);
    }
    return exec.call(this, sql);
  };

  try {
    const store = await openStore(dir, options);
    if (!connection) {
      await store.close();
      assert.fail('could not observe the SQLite connection opened by openStore');
    }
    return { store, connection };
  } finally {
    Database.prototype.exec = exec;
  }
}

function canWrite(other: NativeConnection): boolean {
  try {
    other.exec('BEGIN IMMEDIATE');
  } catch (error) {
    assert.match((error as NodeJS.ErrnoException).code ?? '', /^SQLITE_BUSY$/);
    return false;
  }
  other.exec('ROLLBACK');
  return true;
}

function itemInput(accountId: string, key: string): UpsertItemInput {
  return {
    account_id: accountId,
    source: 'synthetic',
    external_id: key,
    media_kind: 'text',
    body_text: key,
    body_hash: key,
    extract_status: 'ready',
  };
}

function observedOptions(duringScreen: (body: string | null) => void): StoreDeps {
  return {
    ...deps,
    limits: { ...deps.limits, DB_BUSY_TIMEOUT_MS: 0, SLOW_SQL_LOG_MS: 0 },
    secretScreen: {
      ...deps.secretScreen,
      screen(input) {
        duringScreen(input.body_text);
        return deps.secretScreen.screen(input);
      },
    },
  };
}

test('a write refused at busy BEGIN takes the immediate lock on retry', async () => {
  await withTempDir('l1-busy-write-', async (dir) => {
    let contenderCouldWrite: boolean | undefined;
    const store = await openStore(
      dir,
      observedOptions((body) => {
        if (body === 'busy-retry') contenderCouldWrite = canWrite(other);
      }),
    );
    const other: NativeConnection = new Database(join(dir, 'olympus.db'));
    try {
      const owner = await account(store);
      const input = itemInput(owner.id, 'busy-retry');
      other.exec('BEGIN IMMEDIATE');
      try {
        await assert.rejects(store.upsertItem(input), busy);
        assert.equal(contenderCouldWrite, undefined, 'the refused write reached its body');
      } finally {
        other.exec('ROLLBACK');
      }
      assert.equal((await store.upsertItem(input)).created, true);
      assert.equal(contenderCouldWrite, false, 'retry let the contender take the write lock');
    } finally {
      other.close();
      await store.close();
    }
  });
});

test('placeOriginal keeps the immediate lock from its item check to rename after busy', async () => {
  await withTempDir('l1-busy-original-', async (dir) => {
    const { store, connection } = await openObservedStore(dir, deps);
    const other: NativeConnection = new Database(join(dir, 'olympus.db'));
    try {
      const owner = await account(store);
      const item = await store.upsertItem({
        ...itemInput(owner.id, 'staged-original'),
        original: { kind: 'local', mime_type: 'text/plain' },
      });
      const stage = accountHelperFolder(dir, owner.id);
      const helperRel = 'staged.txt';
      const stagedPath = join(stage, helperRel);
      const originalPath = accountOriginalPath(dir, owner.id, item.item_id);
      const input = { item_id: item.item_id, helper_rel: helperRel };
      await mkdir(stage, { recursive: true });
      await writeFile(stagedPath, 'synthetic staged bytes');

      // Observe after SQLite returns the eligibility row, while the file is still staged.
      const placeChecks: { staged: boolean; placed: boolean; contenderCouldWrite: boolean }[] = [];
      const prepare = connection.prepare.bind(connection);
      connection.prepare = (sql) => {
        const statement = prepare(sql);
        if (!sql.includes('SELECT account_id, status, tier, original FROM items')) return statement;
        const get = statement.get.bind(statement);
        statement.get = (...args) => {
          const row = get(...args);
          placeChecks.push({
            staged: existsSync(stagedPath),
            placed: existsSync(originalPath),
            contenderCouldWrite: canWrite(other),
          });
          return row;
        };
        return statement;
      };

      other.exec('BEGIN IMMEDIATE');
      try {
        assert.equal(await store.placeOriginal(input), 'failed');
        assert.deepEqual(placeChecks, []);
        assert.equal(await readFile(stagedPath, 'utf8'), 'synthetic staged bytes');
        assert.equal(existsSync(originalPath), false);
      } finally {
        other.exec('ROLLBACK');
      }

      assert.equal(await store.placeOriginal(input), 'placed');
      assert.equal(await readFile(originalPath, 'utf8'), 'synthetic staged bytes');
      assert.equal(existsSync(stagedPath), false);
      assert.deepEqual(placeChecks, [{ staged: true, placed: false, contenderCouldWrite: false }]);
    } finally {
      other.close();
      await store.close();
    }
  });
});

for (const depth of ['outer', 'nested'] as const) {
  for (const phase of ['start', 'body', 'end'] as const) {
    test(`${depth} transaction recovers after failure at ${phase}`, async () => {
      await withTempDir('l1-tx-recovery-', async (dir) => {
        const fault = new Error(`fixture ${depth} ${phase}`);
        const realBusy = depth === 'outer' && phase === 'start';
        if (phase === 'start') Object.assign(fault, busy);
        let contenderCouldWrite: boolean | undefined;
        let insideNested = false;
        let nestedWrite: ReturnType<Store['upsertItem']> | undefined;
        let afterItem: (() => void) | undefined;
        let beforeExec: ((sql: string) => void) | undefined;
        const { store, connection } = await openObservedStore(
          dir,
          {
            ...observedOptions((body) => {
              if (body === 'recovery') contenderCouldWrite = canWrite(other);
            }),
            onSlowSql(name) {
              if (name === 'write_upsert_item') afterItem?.();
            },
          },
          (sql) => beforeExec?.(sql),
        );
        const other: NativeConnection = new Database(join(dir, 'olympus.db'));
        try {
          const owner = await account(store);
          const folder = await store.upsertFolder({
            account_id: owner.id,
            external_id: 'transaction-fixture',
            name: 'Transaction fixture',
          });
          const write = (key: string) =>
            store.upsertItem({ ...itemInput(owner.id, key), folder_ids: [folder.id] });

          // A nested SAVEPOINT shares the outer writer lock, so another writer can't
          // force it busy. Inject SAVEPOINT, COMMIT and RELEASE throws at SQLite's
          // exec seam, since the Store API has no transaction-control hook.
          const statement =
            phase === 'start'
              ? /^SAVEPOINT\b/i
              : depth === 'outer'
                ? /^COMMIT\b/i
                : /^RELEASE(?:\s+SAVEPOINT)?\b/i;
          beforeExec = (sql) => {
            if (phase !== 'body' && !realBusy && insideNested === (depth === 'nested')) {
              if (statement.test(sql)) {
                beforeExec = undefined;
                throw fault;
              }
            }
          };
          afterItem = () => {
            if (insideNested || depth === 'outer') {
              if (phase === 'body') throw fault;
              return;
            }
            // The public write executes synchronously inside its Promise. Re-enter
            // after the outer item INSERT, then let the outer write finish.
            insideNested = true;
            try {
              nestedWrite = write('failed');
              void nestedWrite.catch(() => {});
            } finally {
              insideNested = false;
            }
          };

          if (realBusy) {
            other.exec('BEGIN IMMEDIATE');
            try {
              await assert.rejects(write('failed'), busy);
            } finally {
              other.exec('ROLLBACK');
            }
          } else if (depth === 'outer') {
            await assert.rejects(write('failed'), (error) => error === fault);
          } else {
            await write('outer');
            assert.ok(nestedWrite, 'outer write did not enter the nested store write');
            await assert.rejects(nestedWrite, (error) => error === fault);
          }
          beforeExec = undefined;
          afterItem = undefined;

          const openAfterFault = connection.inTransaction;
          await write('recovery');
          assert.equal(openAfterFault, false, 'SQLite still had a transaction after the fault');
          assert.equal(
            connection.inTransaction,
            false,
            'SQLite still had a transaction after retry',
          );
          const rows = other
            .prepare(
              `SELECT external_id, folder_id FROM items
               LEFT JOIN item_folders ON item_folders.item_id = items.id ORDER BY external_id`,
            )
            .all();
          const keys = depth === 'outer' ? ['recovery'] : ['outer', 'recovery'];
          assert.deepEqual(
            rows,
            keys.map((key) => ({ external_id: key, folder_id: folder.id })),
          );
          assert.equal(
            contenderCouldWrite,
            false,
            'recovery write did not take the immediate lock',
          );
          assert.equal(canWrite(other), true, 'retry still held the writer lock after returning');
        } finally {
          other.close();
          await store.close();
        }
      });
    });
  }
}
