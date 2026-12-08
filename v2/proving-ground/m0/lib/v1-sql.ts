/**
 * Plain read-only SQLite opener for v1 stores.
 *
 * NEVER calls v1 store code (which migrates databases on open).
 * Sets PRAGMA query_only = ON and falls back to URI ?mode=ro&immutable=1
 * if the data directory itself is read-only (e.g., a read-only btrfs snapshot).
 */
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';

export function openV1ReadOnly(dbPath: string): Database {
  if (!existsSync(dbPath)) {
    throw new Error(`sqlite_missing:${dbPath}`);
  }
  try {
    const db = new Database(dbPath, { readonly: true, create: false });
    db.exec('PRAGMA query_only = ON;');
    // Touch sqlite_master to confirm read works (catches WAL-on-RO-dir errors early).
    db.query('SELECT 1 FROM sqlite_master LIMIT 1').get();
    return db;
  } catch {
    // Fallback for read-only snapshot directories where SQLite cannot create -shm.
    const encoded = encodeURI(dbPath).replace(/\?/g, '%3F').replace(/#/g, '%23');
    const db = new Database(`file:${encoded}?mode=ro&immutable=1`, { readonly: true, create: false });
    db.exec('PRAGMA query_only = ON;');
    db.query('SELECT 1 FROM sqlite_master LIMIT 1').get();
    return db;
  }
}

export function tableExists(db: Database, tableName: string): boolean {
  const row = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name?: string } | null;
  return Boolean(row?.name);
}

export function columnExists(db: Database, tableName: string, columnName: string): boolean {
  const rows = db.query(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  return rows.some((r) => r.name === columnName);
}
