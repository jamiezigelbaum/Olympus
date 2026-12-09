import { strict as assert } from 'node:assert';
import { join } from 'node:path';
// @ts-ignore Bun's built-in SQLite types are not installed in this package.
import { Database } from 'bun:sqlite';
import type { StoreDeps } from '../../src/contracts/store.ts';
import { openStore } from '../../src/store/index.ts';

export { Database };

interface NativeStatement {
  all(...args: unknown[]): unknown[];
  get(...args: unknown[]): unknown;
  iterate(...args: unknown[]): IterableIterator<unknown>;
}

interface NativeConnection {
  readonly filename: string;
  prepare(sql: string): NativeStatement;
}

export interface SqliteRead {
  readonly sql: string;
  readonly method: 'all' | 'get' | 'iterate';
  rows: number;
}

export async function openRecordedStore(dir: string, deps: StoreDeps) {
  const reads: SqliteRead[] = [];
  const path = join(dir, deps.dbFilename ?? 'olympus.db');
  const prepare = Database.prototype.prepare;
  let attached = false;
  Database.prototype.prepare = function (this: NativeConnection, sql: string) {
    if (this.filename !== path) return prepare.call(this, sql);
    Database.prototype.prepare = prepare;
    attached = true;
    this.prepare = (query) => {
      const statement: NativeStatement = prepare.call(this, query);
      const { all, get, iterate } = statement;
      statement.all = (...args) => {
        const rows = all.apply(statement, args);
        reads.push({ sql: query, method: 'all', rows: rows.length });
        return rows;
      };
      statement.get = (...args) => {
        const row = get.apply(statement, args);
        reads.push({ sql: query, method: 'get', rows: row == null ? 0 : 1 });
        return row;
      };
      if (iterate) {
        statement.iterate = function* (...args) {
          const read: SqliteRead = { sql: query, method: 'iterate', rows: 0 };
          reads.push(read);
          for (const row of iterate.apply(statement, args)) {
            read.rows += 1;
            yield row;
          }
        };
      }
      return statement;
    };
    return this.prepare(sql);
  };

  try {
    const store = await openStore(dir, deps);
    if (!attached) {
      await store.close();
      assert.fail('SQLite recorder did not attach to the openStore connection');
    }
    reads.length = 0;
    return { store, reads };
  } finally {
    Database.prototype.prepare = prepare;
  }
}
