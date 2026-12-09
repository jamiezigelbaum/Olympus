// Strictly read-only plain SQLite and file opener for v1 roots (Plan 12, R24d, Wall 3, Wall 4).
// Roots are resolved once into frozen real-path values, work-folder staging never uses system
// scratch directories, v2 overlap and secret/session paths are refused, and v1 is never mutated.

import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statfsSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface V1ReadOnlyDb {
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[];
  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | null;
  close(): void;
}

export interface V1StagedStoreReport {
  readonly path: string;
  readonly bytes: number;
}

export interface V1ReadContext {
  readonly roots: readonly string[];
  readonly workDir: string;
  readonly onReadPath?: (absPath: string) => void;
  readonly stagedStores: V1StagedStoreReport[];
  readonly stagedSeen: Set<string>;
}

export interface V1ResolvedRoots {
  readonly primaryRoot: string;
  readonly roots: readonly string[];
  readonly skippedRoots: readonly string[];
  readonly configRoots: readonly string[];
  readonly whatsappLegacyDirs: readonly string[];
  readonly standaloneLinux: boolean;
}

export interface V1FrozenRootSet {
  readonly roots: readonly string[];
  readonly skippedRoots: readonly string[];
  readonly byPrimary: ReadonlyMap<string, V1ResolvedRoots>;
}

const OWNER_ONLY_MASK = 0o077; // number-ok: POSIX group/other permission bits
const OWNER_DIR_MODE = 0o700; // number-ok: owner-only directory mode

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

function isForbiddenV1Path(absPath: string): boolean {
  const p = absPath.replace(/\\/g, '/');
  return (
    FORBIDDEN_BASENAMES.has(basename(p).toLowerCase()) || FORBIDDEN_PATTERNS.some((r) => r.test(p))
  );
}

export function resolveRealTarget(absPath: string): string {
  try {
    return realpathSync(absPath);
  } catch {
    const parent = dirname(absPath);
    return parent === absPath ? absPath : join(resolveRealTarget(parent), basename(absPath));
  }
}

export function isInsideRealDir(child: string, parent: string): boolean {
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

/** Verifies none of the frozen v1 roots or work dir overlaps the v2 data folder. */
export function assertNoV2Overlap(
  roots: readonly string[],
  workDir: string | null,
  rawV2Dir: string | undefined,
): void {
  const effectiveV2 = rawV2Dir ?? process.env.OLYMPUS_DATA_DIR;
  if (!effectiveV2?.trim()) return;
  const realV2 = resolveRealTarget(resolve(effectiveV2));
  for (const root of roots) {
    if (isInsideRealDir(root, realV2) || isInsideRealDir(realV2, root)) {
      throw new Error(
        `v1_root_overlaps_v2_data_dir: v1 root ${root} overlaps v2 data dir ${realV2}`,
      );
    }
  }
  if (workDir && (isInsideRealDir(workDir, realV2) || isInsideRealDir(realV2, workDir))) {
    throw new Error(
      `v1_work_dir_overlaps_v2_data_dir: work dir ${workDir} overlaps v2 data dir ${realV2}`,
    );
  }
}

/** Resolves all caller roots and auto-discovered real dirs once at reader creation and freezes them. */
export function resolveV1RootSet(
  callerRoots: readonly string[],
  options: { readonly v2DataDir?: string } = {},
): V1FrozenRootSet {
  const allRoots: string[] = [];
  const allSkipped: string[] = [];
  const byPrimary = new Map<string, V1ResolvedRoots>();

  for (const rawRoot of callerRoots) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) {
      throw new Error('v1_invalid_root: each caller root must be a non-empty path string');
    }
    const primaryRoot = resolveRealTarget(resolve(rawRoot));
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
    for (const r of roots) if (!allRoots.includes(r)) allRoots.push(r);
    for (const s of skippedRoots) if (!allSkipped.includes(s)) allSkipped.push(s);
    if (!byPrimary.has(primaryRoot)) {
      byPrimary.set(
        primaryRoot,
        Object.freeze({
          primaryRoot,
          roots: Object.freeze(roots),
          skippedRoots: Object.freeze(skippedRoots),
          configRoots: Object.freeze(configRoots),
          whatsappLegacyDirs: Object.freeze(whatsappLegacyDirs),
          standaloneLinux,
        }),
      );
    }
  }

  const frozenRoots = Object.freeze(allRoots);
  assertNoV2Overlap(frozenRoots, null, options.v2DataDir);
  return Object.freeze({
    roots: frozenRoots,
    skippedRoots: Object.freeze(allSkipped),
    byPrimary,
  });
}

/** Validates an owner-only work folder outside all v1 roots and v2 data dir, and cleans leftovers. */
export function prepareV1WorkDir(
  rawWorkDir: string,
  frozenRoots: readonly string[],
  v2DataDir?: string,
): { readonly workDir: string; readonly removedStagedCopies: readonly string[] } {
  if (typeof rawWorkDir !== 'string' || !rawWorkDir.trim()) {
    throw new Error('v1_work_dir_required: workDir must be a non-empty directory path');
  }
  const absWork = resolve(rawWorkDir);
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(absWork);
  } catch {
    throw new Error(`v1_work_dir_missing: workDir does not exist: ${absWork}`);
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new Error(`v1_work_dir_invalid: workDir must be a real directory: ${absWork}`);
  }
  if ((lst.mode & OWNER_ONLY_MASK) !== 0) {
    throw new Error(
      `v1_work_dir_not_owner_only: workDir must have owner-only permissions (0700): ${absWork}`,
    );
  }
  const workDir = realpathSync(absWork);
  for (const root of frozenRoots) {
    if (isInsideRealDir(workDir, root) || isInsideRealDir(root, workDir)) {
      throw new Error(`v1_work_dir_overlaps_v1_root: work dir ${workDir} overlaps v1 root ${root}`);
    }
  }
  assertNoV2Overlap(frozenRoots, workDir, v2DataDir);

  const removedStagedCopies: string[] = [];
  for (const entry of readdirSync(workDir).sort()) {
    const full = join(workDir, entry);
    rmSync(full, { recursive: true, force: true });
    removedStagedCopies.push(full);
  }
  return { workDir, removedStagedCopies: Object.freeze(removedStagedCopies) };
}

/** Compares a target's real path directly against already-frozen root strings without re-resolving roots. */
export function resolveV1PathInRoots(targetPath: string, allowedRoots: readonly string[]): string {
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
    throw new Error('v1_roots_required: allowed roots allowlist is empty');
  }
  const abs = resolve(targetPath);
  if (isForbiddenV1Path(abs)) throw new Error(`v1_forbidden_secret_path:${abs}`);
  const real = resolveRealTarget(abs);
  if (isForbiddenV1Path(real)) throw new Error(`v1_forbidden_secret_path:${real}`);
  if (!allowedRoots.some((r) => isInsideRealDir(real, r))) {
    throw new Error(
      `v1_path_outside_root: target ${real} is outside allowed roots [${allowedRoots.join(', ')}]`,
    );
  }
  return real;
}

export function assertAllowedV1Path(targetPath: string, ctx: V1ReadContext): string {
  const real = resolveV1PathInRoots(targetPath, ctx.roots);
  ctx.onReadPath?.(real);
  return real;
}

export const readV1TextFile = (filePath: string, ctx: V1ReadContext): string =>
  readFileSync(assertAllowedV1Path(filePath, ctx), 'utf8');

/** Checks free bytes on the work folder's disk before staging a copy. */
export function assertStageSpace(workDir: string, bytesNeeded: number): void {
  const fsStats = statfsSync(workDir);
  const availBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
  if (availBytes < bytesNeeded) {
    throw new Error(
      `v1_stage_insufficient_space: need ${bytesNeeded} bytes in ${workDir}, available ${availBytes} bytes`,
    );
  }
}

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

export function openV1ReadOnly(dbPath: string, ctx: V1ReadContext): V1ReadOnlyDb {
  const real = assertAllowedV1Path(dbPath, ctx);
  if (!existsSync(real)) throw new Error(`sqlite_missing:${real}`);
  const sidecars = ['-wal', '-journal']
    .filter((suffix) => existsSync(`${real}${suffix}`))
    .map((suffix) => ({ suffix, path: assertAllowedV1Path(`${real}${suffix}`, ctx) }))
    .filter((s) => statSync(s.path).size > 0);
  if (sidecars.length > 0) {
    const totalBytes =
      statSync(real).size + sidecars.reduce((sum, s) => sum + statSync(s.path).size, 0);
    assertStageSpace(ctx.workDir, totalBytes);
    const stageDir = mkdtempSync(join(ctx.workDir, 'v1-stage-'));
    chmodSync(stageDir, OWNER_DIR_MODE);
    try {
      const staged = join(stageDir, 'db.sqlite');
      copyFileSync(real, staged);
      for (const s of sidecars) copyFileSync(s.path, `${staged}${s.suffix}`);
      if (!ctx.stagedSeen.has(real)) {
        ctx.stagedSeen.add(real);
        ctx.stagedStores.push({ path: real, bytes: totalBytes });
      }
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

export function withV1Db<T>(dbPath: string, ctx: V1ReadContext, fn: (db: V1ReadOnlyDb) => T): T {
  const db = openV1ReadOnly(dbPath, ctx);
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
