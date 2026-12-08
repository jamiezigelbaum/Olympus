// Strictly read-only plain SQLite opener for v1 databases (Plan 12, R24d).
// Never calls v1 store code. Dual-runtime: `bun:sqlite` on Bun, `node:sqlite` on Node.

import { existsSync } from 'node:fs';

export interface V1ReadOnlyDb {
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[];
  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | null;
  close(): void;
}

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

async function loadOpenRaw(): Promise<(target: string) => V1ReadOnlyDb> {
  const spec = isBun ? 'bun:sqlite' : 'node:sqlite';
  const mod = (await import(spec)) as Record<string, unknown>;
  if (isBun) {
    const Database = mod.Database as new (p: string, o: { readonly: boolean; create: boolean }) => {
      exec(s: string): void; query(s: string): { all(...p: unknown[]): unknown[]; get(...p: unknown[]): unknown }; close(t?: boolean): void;
    };
    return (target) => {
      const db = new Database(target, { readonly: true, create: false });
      db.exec('PRAGMA query_only = ON;');
      return { all: <T>(s: string, ...p: unknown[]) => db.query(s).all(...p) as T[], get: <T>(s: string, ...p: unknown[]) => (db.query(s).get(...p) as T | null) ?? null, close: () => db.close(false) };
    };
  }
  const DatabaseSync = mod.DatabaseSync as new (p: string, o: { readOnly: boolean }) => {
    exec(s: string): void; prepare(s: string): { all(...p: unknown[]): unknown[]; get(...p: unknown[]): unknown }; close(): void;
  };
  return (target) => {
    const db = new DatabaseSync(target, { readOnly: true });
    db.exec('PRAGMA query_only = ON;');
    return { all: <T>(s: string, ...p: unknown[]) => db.prepare(s).all(...p) as T[], get: <T>(s: string, ...p: unknown[]) => (db.prepare(s).get(...p) as T | undefined) ?? null, close: () => db.close() };
  };
}

const openRaw = await loadOpenRaw();

export function openV1ReadOnly(dbPath: string): V1ReadOnlyDb {
  if (!existsSync(dbPath)) throw new Error(`sqlite_missing:${dbPath}`);
  try {
    const db = openRaw(dbPath); db.get('SELECT 1 FROM sqlite_master LIMIT 1'); return db;
  } catch {
    const encoded = encodeURI(dbPath).replace(/\?/g, '%3F').replace(/#/g, '%23');
    const db = openRaw(`file:${encoded}?mode=ro&immutable=1`); db.get('SELECT 1 FROM sqlite_master LIMIT 1'); return db;
  }
}

export function withV1Db<T>(dbPath: string, fn: (db: V1ReadOnlyDb) => T): T {
  const db = openV1ReadOnly(dbPath);
  try { return fn(db); } finally { db.close(); }
}

export const tableExists = (db: V1ReadOnlyDb, name: string): boolean =>
  Boolean(db.get<{ name?: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", name)?.name);

export const columnExists = (db: V1ReadOnlyDb, table: string, col: string): boolean =>
  db.all<{ name: string }>(`PRAGMA table_info(${table})`).some((r) => r.name === col);
