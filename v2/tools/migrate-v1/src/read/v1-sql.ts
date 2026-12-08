// Strictly read-only plain SQLite and file opener for v1 roots (Plan 12, R24d).
// Resolves real paths inside allowed v1 roots, refuses secret/session files, and never mutates v1.

import {
  copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface V1ReadOnlyDb {
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[];
  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | null;
  close(): void;
}

const FORBIDDEN_BASENAMES = new Set([
  'secrets.enc', 'secrets.key', 'worker.env', 'dashboard-session.secret',
  'handles.json', 'handles.json.grant-epoch.json', 'handles.json.unpaired',
  'backup-key.json', 'zkapi-consult-state.json', 'credential-broker-state.json',
  'remote-connections.sqlite', 'install-key.pem', 'relay-secret',
  'session.db', 'qr.txt', 'qr.png',
]);

const FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:session|connect-relay|pending-oauth)(?:\/|$)/i,
  /(?:^|\/)telegram[^/]*\.session(?:-journal|-wal|-shm)?$/i,
  /(?:^|\/)messaging-capture\.[^/]+\.json$/i,
  /(?:^|\/)(?:secrets\.enc|handles\.json)\.lock\.db/i,
  /(?:^|\/)(?:credential-broker-state\.json|zkapi-consult-state\.json)\.lock\.db/i,
];

let activeReadObserver: ((absPath: string) => void) | null = null;
let activeAllowedRoots: readonly string[] | null = null;

export function withV1ReadObserver<T>(
  observer: ((absPath: string) => void) | undefined,
  fn: () => T,
): T {
  if (!observer) return fn();
  const prev = activeReadObserver;
  activeReadObserver = observer;
  try {
    return fn();
  } finally {
    activeReadObserver = prev;
  }
}

export function withV1AllowedRoots<T>(
  roots: readonly string[] | undefined,
  fn: () => T,
): T {
  if (!roots) return fn();
  const prev = activeAllowedRoots;
  activeAllowedRoots = roots;
  try {
    return fn();
  } finally {
    activeAllowedRoots = prev;
  }
}

function isForbiddenV1Path(absPath: string): boolean {
  const posix = absPath.replace(/\\/g, '/');
  if (FORBIDDEN_BASENAMES.has(basename(posix).toLowerCase())) return true;
  return FORBIDDEN_PATTERNS.some((re) => re.test(posix));
}

function resolveRealTarget(absPath: string): string {
  if (existsSync(absPath)) return realpathSync(absPath);
  const parent = dirname(absPath);
  if (parent === absPath) return absPath;
  return join(resolveRealTarget(parent), basename(absPath));
}

function isInsideRealDir(child: string, parent: string): boolean {
  const rel = relative(parent, child).replace(/\\/g, '/');
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('/'));
}

export function resolveV1PathInRoots(
  targetPath: string,
  allowedRoots?: readonly string[],
): string {
  const abs = resolve(targetPath);
  if (isForbiddenV1Path(abs)) throw new Error(`v1_forbidden_secret_path:${abs}`);
  const real = resolveRealTarget(abs);
  if (isForbiddenV1Path(real)) throw new Error(`v1_forbidden_secret_path:${real}`);
  const roots = allowedRoots ?? activeAllowedRoots;
  if (roots !== null) {
    const inside = roots.some((r) => isInsideRealDir(real, resolveRealTarget(resolve(r))));
    if (!inside) throw new Error(`v1_path_outside_root:${real}`);
  }
  return real;
}

export function assertAllowedV1Path(
  targetPath: string,
  allowedRoots?: readonly string[],
): string {
  const real = resolveV1PathInRoots(targetPath, allowedRoots);
  activeReadObserver?.(real);
  return real;
}

export function readV1TextFile(filePath: string): string {
  return readFileSync(assertAllowedV1Path(filePath), 'utf8');
}

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

async function loadOpenRaw(): Promise<(target: string) => V1ReadOnlyDb> {
  // @ts-expect-error -- bun:sqlite is provided by the Bun runtime
  const mod = (isBun ? await import('bun:sqlite') : await import('node:sqlite')) as Record<
    string,
    unknown
  >;
  if (isBun) {
    const Database = mod.Database as new (p: string, o: { readonly: boolean; create: boolean }) => {
      exec(s: string): void;
      query(s: string): { all(...p: unknown[]): unknown[]; get(...p: unknown[]): unknown };
      close(t?: boolean): void;
    };
    return (target) => {
      const db = new Database(target, { readonly: true, create: false });
      db.exec('PRAGMA query_only = ON;');
      return {
        all: <T>(s: string, ...p: unknown[]) => db.query(s).all(...p) as T[],
        get: <T>(s: string, ...p: unknown[]) => (db.query(s).get(...p) as T | null) ?? null,
        close: () => db.close(false),
      };
    };
  }
  const DatabaseSync = mod.DatabaseSync as new (p: string, o: { readOnly: boolean }) => {
    exec(s: string): void;
    prepare(s: string): { all(...p: unknown[]): unknown[]; get(...p: unknown[]): unknown };
    close(): void;
  };
  return (target) => {
    const db = new DatabaseSync(target, { readOnly: true });
    db.exec('PRAGMA query_only = ON;');
    return {
      all: <T>(s: string, ...p: unknown[]) => db.prepare(s).all(...p) as T[],
      get: <T>(s: string, ...p: unknown[]) => (db.prepare(s).get(...p) as T | undefined) ?? null,
      close: () => db.close(),
    };
  };
}

const openRaw = await loadOpenRaw();

export function openV1ReadOnly(dbPath: string): V1ReadOnlyDb {
  const real = assertAllowedV1Path(dbPath);
  if (!existsSync(real)) throw new Error(`sqlite_missing:${real}`);
  const sidecars: { suffix: string; path: string }[] = [];
  for (const suffix of ['-wal', '-journal']) {
    const cand = `${real}${suffix}`;
    if (!existsSync(cand)) continue;
    const realSide = assertAllowedV1Path(cand);
    if (statSync(realSide).size > 0) sidecars.push({ suffix, path: realSide });
  }
  if (sidecars.length > 0) {
    const stageDir = mkdtempSync(join(tmpdir(), 'olympus-v1-ro-'));
    try {
      const staged = join(stageDir, 'db.sqlite');
      copyFileSync(real, staged);
      for (const s of sidecars) copyFileSync(s.path, `${staged}${s.suffix}`);
      const db = openRaw(staged);
      db.get('SELECT 1 FROM sqlite_master LIMIT 1');
      return {
        all: db.all,
        get: db.get,
        close: () => {
          try {
            db.close();
          } finally {
            rmSync(stageDir, { recursive: true, force: true });
          }
        },
      };
    } catch (err) {
      rmSync(stageDir, { recursive: true, force: true });
      throw err;
    }
  }
  const db = openRaw(`${pathToFileURL(real).href}?mode=ro&immutable=1`);
  db.get('SELECT 1 FROM sqlite_master LIMIT 1');
  return db;
}

export function withV1Db<T>(dbPath: string, fn: (db: V1ReadOnlyDb) => T): T {
  const db = openV1ReadOnly(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function tableExists(db: V1ReadOnlyDb, name: string): boolean {
  const sql = "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?";
  return Boolean(db.get<{ name?: string }>(sql, name)?.name);
}

export function columnExists(db: V1ReadOnlyDb, table: string, col: string): boolean {
  const rows = db.all<{ name: string }>('SELECT name FROM pragma_table_info(?)', table);
  return rows.some((r) => r.name === col);
}
