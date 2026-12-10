// Sole SQLite driver seam under v2/ (Plan 3.4, R37, M0 tests 1a/1b).
// Uses bun:sqlite on Bun and better-sqlite3 on Node (node:sqlite fallback if better-sqlite3 is absent).

import type { Limits } from '../limits.ts';

export type SqlParam = string | number | bigint | Uint8Array | null;

export interface SqlRunResult {
  readonly changes: number;
  readonly lastInsertRowid: number | bigint;
}

export interface SqliteStatement {
  run(...params: SqlParam[]): SqlRunResult;
  get<T = Record<string, unknown>>(...params: SqlParam[]): T | undefined;
  all<T = Record<string, unknown>>(maxRows: number, ...params: SqlParam[]): T[];
}

export function walkKeysetPages<T, C = number>(
  stmt: SqliteStatement,
  pageSize: number,
  initialCursor: C,
  nextCursor: (last: T) => C,
  buildParams: (cursor: C, limit: number) => readonly SqlParam[],
  visit: (rows: readonly T[]) => boolean | void,
): void {
  const limit = Math.max(1, pageSize);
  let cursor = initialCursor;
  for (;;) {
    const rows = stmt.all<T>(limit, ...buildParams(cursor, limit));
    if (rows.length === 0) break;
    if (visit(rows) === false) break;
    if (rows.length < limit) break;
    cursor = nextCursor(rows[rows.length - 1]!);
  }
}

export interface SqliteDatabase {
  readonly driver: 'bun:sqlite' | 'better-sqlite3' | 'node:sqlite';
  prepare(sql: string, name?: string): SqliteStatement;
  exec(sql: string): void;
  pragma(statement: string): unknown;
  transaction<T>(fn: () => T): () => T;
  runAsyncTransaction<T>(fn: () => Promise<T>): Promise<T>;
  close(): void;
}

export interface OpenDatabaseOptions {
  readonly limits: Limits;
  readonly readonly?: boolean;
  readonly onSlowSql?: (name: string, durationMs: number) => void;
}

interface RawStmt {
  run(...p: SqlParam[]): { changes?: number | bigint; lastInsertRowid?: number | bigint };
  get(...p: SqlParam[]): unknown;
  iterate(...p: SqlParam[]): IterableIterator<unknown>;
  finalize?: () => void;
}

interface RawDb {
  prepare(sql: string): RawStmt;
  exec(sql: string): void;
  close(): void;
  pragma?: (statement: string) => unknown;
  function?: (name: string, fn: (...args: unknown[]) => unknown) => unknown;
}

const foldSqlText = (val: unknown): string =>
  val == null ? '' : String(val).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

const utf16LenSql = (val: unknown): number => (val == null ? 0 : String(val).length);

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

function wrapDatabase(
  raw: RawDb,
  driver: SqliteDatabase['driver'],
  limits: Limits,
  onSlow?: (name: string, ms: number) => void,
): SqliteDatabase {
  let txDepth = 0;
  const stmtCache = new Map<string, RawStmt>();
  const slowMs = limits.SLOW_SQL_LOG_MS;
  const maxStmts = 256;

  const timed = <T>(name: string | undefined, fn: () => T): T => {
    if (!onSlow) return fn();
    const t0 = performance.now();
    try {
      return fn();
    } finally {
      const ms = performance.now() - t0;
      if (ms >= slowMs) onSlow(name ?? 'unnamed_sql', ms);
    }
  };

  const readBounded = <T>(
    st: RawStmt,
    maxRows: number,
    stmtName: string | undefined,
    norm: (r: unknown) => unknown,
    params: readonly SqlParam[],
  ): T[] => {
    const label = stmtName ?? 'unnamed_sql';
    if (typeof maxRows !== 'number' || !Number.isInteger(maxRows) || maxRows < 0) {
      throw new RangeError(`SQL statement "${label}" requires a non-negative integer row bound`);
    }
    if (typeof st.iterate !== 'function') {
      throw new Error(`SQL statement "${label}" requires a driver statement with iterate()`);
    }
    const out: T[] = [];
    for (const row of st.iterate(...params)) {
      if (out.length >= maxRows) {
        throw new RangeError(`SQL statement "${label}" exceeded row bound ${maxRows}`);
      }
      out.push(norm(row) as T);
    }
    return out;
  };

  const pragma = (s: string): unknown => {
    if (s.includes('=')) {
      raw.exec(`PRAGMA ${s.trim()}`);
      return undefined;
    }
    const st = raw.prepare(`PRAGMA ${s.trim()}`);
    try {
      return readBounded(st, 1, `pragma:${s.trim()}`, (r) => r, []);
    } finally {
      st.finalize?.();
    }
  };

  const prepare = (sql: string, name?: string): SqliteStatement => {
    let st = stmtCache.get(sql);
    if (!st) {
      if (stmtCache.size >= maxStmts) stmtCache.clear();
      st = raw.prepare(sql);
      stmtCache.set(sql, st);
    }
    const bound = st;
    const norm =
      driver === 'node:sqlite'
        ? (r: unknown) => (r && typeof r === 'object' ? Object.assign({}, r) : r)
        : (r: unknown) => r;
    return {
      run: (...p) => {
        const r = timed(name, () => bound.run(...p));
        return { changes: Number(r?.changes ?? 0), lastInsertRowid: r?.lastInsertRowid ?? 0 };
      },
      get: <T = Record<string, unknown>>(...p: SqlParam[]): T | undefined => {
        const r = timed(name, () => bound.get(...p));
        return r == null ? undefined : (norm(r) as T);
      },
      all: <T = Record<string, unknown>>(maxRows: number, ...p: SqlParam[]): T[] =>
        timed(name, () => readBounded<T>(bound, maxRows, name, norm, p)),
    };
  };

  const abortTransaction = (): void => {
    try {
      raw.exec('ROLLBACK');
    } catch {
      // Rollback failure after an earlier error should not mask the original error.
    }
    txDepth = 0;
  };

  const transaction =
    <T>(fn: () => T): (() => T) =>
    () => {
      const outer = txDepth === 0;
      const sp = `sp_${txDepth}`;
      raw.exec(outer ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
      txDepth += 1;
      try {
        const res = fn();
        raw.exec(outer ? 'COMMIT' : `RELEASE SAVEPOINT ${sp}`);
        txDepth = outer ? 0 : txDepth - 1;
        return res;
      } catch (err) {
        if (outer) {
          abortTransaction();
        } else {
          try {
            raw.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
            txDepth -= 1;
          } catch {
            abortTransaction();
          }
        }
        throw err;
      }
    };

  const runAsyncTransaction = async <T>(fn: () => Promise<T>): Promise<T> => {
    const outer = txDepth === 0;
    const sp = `sp_${txDepth}`;
    raw.exec(outer ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
    txDepth += 1;
    try {
      const res = await fn();
      raw.exec(outer ? 'COMMIT' : `RELEASE SAVEPOINT ${sp}`);
      txDepth = outer ? 0 : txDepth - 1;
      return res;
    } catch (err) {
      if (outer) {
        abortTransaction();
      } else {
        try {
          raw.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
          txDepth -= 1;
        } catch {
          abortTransaction();
        }
      }
      throw err;
    }
  };

  return {
    driver,
    prepare,
    exec: (sql) => raw.exec(sql),
    pragma,
    transaction,
    runAsyncTransaction,
    close: () => {
      for (const st of stmtCache.values()) st.finalize?.();
      stmtCache.clear();
      raw.close();
    },
  };
}

export async function openDatabase(
  dbPath: string,
  opts: OpenDatabaseOptions,
): Promise<SqliteDatabase> {
  const { limits } = opts;
  const readonly = Boolean(opts.readonly);
  let raw: RawDb;
  let driver: SqliteDatabase['driver'];
  if (isBun) {
    // @ts-ignore bun:sqlite is built-in on Bun without @types/bun
    const bunSqlite = (await import('bun:sqlite')) as {
      Database: new (p: string, o?: { readonly?: boolean; create?: boolean }) => RawDb;
    };
    raw = new bunSqlite.Database(dbPath, readonly ? { readonly: true } : { create: true });
    driver = 'bun:sqlite';
  } else {
    try {
      // @ts-ignore better-sqlite3 is optional until L0 adds it to memory-core/package.json
      const mod = (await import('better-sqlite3')) as {
        default?: new (p: string, o?: { readonly?: boolean }) => RawDb;
      };
      const Ctor =
        mod.default ?? (mod as unknown as new (p: string, o?: { readonly?: boolean }) => RawDb);
      raw = new Ctor(dbPath, readonly ? { readonly: true } : undefined);
      driver = 'better-sqlite3';
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') throw err;
      const nodeSqlite = await import('node:sqlite');
      raw = new nodeSqlite.DatabaseSync(dbPath, { readOnly: readonly }) as unknown as RawDb;
      driver = 'node:sqlite';
    }
  }
  raw.function?.('fold_text', foldSqlText);
  raw.function?.('utf16_len', utf16LenSql);
  const db = wrapDatabase(raw, driver, limits, opts.onSlowSql);
  db.pragma(`busy_timeout = ${limits.DB_BUSY_TIMEOUT_MS}`);
  db.pragma('foreign_keys = ON');
  db.pragma('cache_size = -65536'); // 64 MiB page cache keeps hot B-tree/FTS5 pages warm
  if (readonly) {
    db.pragma('query_only = ON');
  } else {
    // WAL + synchronous = FULL ensures every acknowledged write survives kill -9 and crash (P21).
    // secure_delete = ON zeroes freed pages/cells immediately so Secret purges leave 0 raw bytes (P10).
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    db.pragma('secure_delete = ON');
    db.pragma('temp_store = MEMORY');
  }
  return db;
}
