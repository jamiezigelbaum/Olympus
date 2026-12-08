// Strictly read-only plain SQLite and file opener for v1 roots (Plan 12, R24d, Wall 3).
// Decides all v1 roots once at start by real path, skips symlinked auto-discovered dirs,
// refuses overlap with the v2 data folder, refuses secret/session files, and never mutates v1.

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface V1ReadOnlyDb {
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[];
  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | null;
  close(): void;
}

export interface V1ResolvedRoots {
  readonly primaryRoot: string;
  readonly roots: readonly string[];
  readonly skippedRoots: readonly string[];
  readonly configRoots: readonly string[];
  readonly whatsappLegacyDirs: readonly string[];
  readonly standaloneLinux: boolean;
}

const FORBIDDEN_BASENAMES = new Set([
  'secrets.enc',
  'secrets.key',
  'worker.env',
  'dashboard-session.secret',
  'handles.json',
  'handles.json.grant-epoch.json',
  'handles.json.unpaired',
  'backup-key.json',
  'zkapi-consult-state.json',
  'credential-broker-state.json',
  'remote-connections.sqlite',
  'install-key.pem',
  'relay-secret',
  'session.db',
  'qr.txt',
  'qr.png',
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

export function withV1AllowedRoots<T>(roots: readonly string[] | undefined, fn: () => T): T {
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
  const p = absPath.replace(/\\/g, '/');
  return (
    FORBIDDEN_BASENAMES.has(basename(p).toLowerCase()) || FORBIDDEN_PATTERNS.some((r) => r.test(p))
  );
}

function resolveRealTarget(absPath: string): string {
  try {
    return realpathSync(absPath);
  } catch {
    const parent = dirname(absPath);
    return parent === absPath ? absPath : join(resolveRealTarget(parent), basename(absPath));
  }
}

function isInsideRealDir(child: string, parent: string): boolean {
  const rel = relative(parent, child).replace(/\\/g, '/');
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('/'));
}

export function inferHomeFromV1DataDir(
  dataDir: string,
): { readonly home: string; readonly standaloneLinux: boolean } | null {
  const p = resolve(dataDir).replace(/\\/g, '/').replace(/\/+$/, '');
  if (p.endsWith('/.local/share/openclaw/olympus'))
    return { home: resolve(dataDir, '../../../..'), standaloneLinux: false };
  if (p.endsWith('/.local/share/olympus'))
    return { home: resolve(dataDir, '../../..'), standaloneLinux: true };
  return null;
}

function inspectDiscoveredDir(realHome: string, segs: readonly string[]) {
  const candidate = join(realHome, ...segs);
  let cur = realHome;
  for (const seg of segs) {
    cur = join(cur, seg);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch {
      return { kind: 'missing' as const };
    }
    if (st.isSymbolicLink() || !st.isDirectory())
      return { kind: 'skipped' as const, path: candidate };
  }
  return { kind: 'real' as const, path: realpathSync(candidate) };
}

/** Resolves caller root (may be a symlink) and auto-discovered real dirs once at start. */
export function resolveV1Roots(
  dataDir: string,
  options: { readonly v2DataDir?: string } = {},
): V1ResolvedRoots {
  const primaryRoot = resolveRealTarget(resolve(dataDir));
  const roots = [primaryRoot];
  const skippedRoots: string[] = [];
  const configRoots: string[] = [];
  const whatsappLegacyDirs: string[] = [];
  const inf = inferHomeFromV1DataDir(primaryRoot);
  const standaloneLinux = inf?.standaloneLinux ?? false;
  if (inf) {
    const realHome = resolveRealTarget(inf.home);
    const specs: ReadonlyArray<readonly [readonly string[], string[]]> = standaloneLinux
      ? [
          [['.config', 'olympus'], configRoots],
          [['.olympus'], configRoots],
        ]
      : [
          [['.olympus'], configRoots],
          [['.config', 'olympus'], configRoots],
          [['.local', 'share', 'olympus', 'whatsapp-live'], whatsappLegacyDirs],
        ];
    for (const [segs, bucket] of specs) {
      const res = inspectDiscoveredDir(realHome, segs);
      if (res.kind === 'real') {
        bucket.push(res.path);
        if (!roots.includes(res.path)) roots.push(res.path);
      } else if (res.kind === 'skipped' && !skippedRoots.includes(res.path)) {
        skippedRoots.push(res.path);
      }
    }
  }
  const rawV2Dir = options.v2DataDir ?? process.env.OLYMPUS_DATA_DIR;
  if (rawV2Dir?.trim()) {
    const realV2 = resolveRealTarget(resolve(rawV2Dir));
    for (const root of roots) {
      if (isInsideRealDir(root, realV2) || isInsideRealDir(realV2, root)) {
        throw new Error(
          `v1_root_overlaps_v2_data_dir: v1 root ${root} overlaps v2 data dir ${realV2}`,
        );
      }
    }
  }
  return { primaryRoot, roots, skippedRoots, configRoots, whatsappLegacyDirs, standaloneLinux };
}

export function resolveV1PathInRoots(targetPath: string, allowedRoots?: readonly string[]): string {
  const abs = resolve(targetPath);
  if (isForbiddenV1Path(abs)) throw new Error(`v1_forbidden_secret_path:${abs}`);
  const real = resolveRealTarget(abs);
  if (isForbiddenV1Path(real)) throw new Error(`v1_forbidden_secret_path:${real}`);
  const roots = allowedRoots ?? activeAllowedRoots;
  if (roots !== null && !roots.some((r) => isInsideRealDir(real, resolveRealTarget(resolve(r))))) {
    throw new Error(`v1_path_outside_root:${real}`);
  }
  return real;
}

export function assertAllowedV1Path(targetPath: string, allowedRoots?: readonly string[]): string {
  const real = resolveV1PathInRoots(targetPath, allowedRoots);
  activeReadObserver?.(real);
  return real;
}

export const readV1TextFile = (filePath: string): string =>
  readFileSync(assertAllowedV1Path(filePath), 'utf8');

// @ts-expect-error -- bun:sqlite is provided by the Bun runtime
const { Database: BunSqlite } = (await import('bun:sqlite')) as {
  Database: new (
    p: string,
    o: { readonly: boolean; create: boolean },
  ) => {
    exec(s: string): void;
    query(s: string): { all(...p: unknown[]): unknown[]; get(...p: unknown[]): unknown };
    close(t?: boolean): void;
  };
};

function openRaw(target: string): V1ReadOnlyDb {
  const db = new BunSqlite(target, { readonly: true, create: false });
  db.exec('PRAGMA query_only = ON;');
  return {
    all: <T>(s: string, ...p: unknown[]) => db.query(s).all(...p) as T[],
    get: <T>(s: string, ...p: unknown[]) => (db.query(s).get(...p) as T | null) ?? null,
    close: () => db.close(false),
  };
}

export function openV1ReadOnly(dbPath: string): V1ReadOnlyDb {
  const real = assertAllowedV1Path(dbPath);
  if (!existsSync(real)) throw new Error(`sqlite_missing:${real}`);
  const sidecars = ['-wal', '-journal']
    .filter((suffix) => existsSync(`${real}${suffix}`))
    .map((suffix) => ({ suffix, path: assertAllowedV1Path(`${real}${suffix}`) }))
    .filter((s) => statSync(s.path).size > 0);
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

export const readV1QueryOnlyFlag = (db: V1ReadOnlyDb): number =>
  db.get<{ query_only?: number }>('PRAGMA query_only')?.query_only ?? 0;

export const tableExists = (db: V1ReadOnlyDb, name: string): boolean =>
  Boolean(
    db.get<{ name?: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      name,
    )?.name,
  );

export const columnExists = (db: V1ReadOnlyDb, table: string, col: string): boolean =>
  db
    .all<{ name: string }>('SELECT name FROM pragma_table_info(?)', table)
    .some((r) => r.name === col);
