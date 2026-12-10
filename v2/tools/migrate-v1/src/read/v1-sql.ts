import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statfsSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openOwnedDir, OwnedDirError, type OwnedDir } from '@olympus/memory-core/owned-dir';

export interface V1ReadOnlyDb {
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[];
  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | null;
  close(): void;
}

export interface V1StagedStoreReport {
  readonly path: string;
  readonly bytes: number;
}

export interface V1FrozenPlaces {
  readonly readRoots: readonly string[];
  readonly ownedDir: OwnedDir;
  readonly writeStageDir: string;
  readonly rawWorkDir: string;
  readonly rawStageDir: string;
  readonly v2DataDir: string;
}

export interface V1ReadContext {
  readonly places: V1FrozenPlaces;
  readonly onReadPath?: (absPath: string) => void;
  readonly stagedStores: V1StagedStoreReport[];
  readonly stagedSeen: Set<string>;
}

export interface V1ResolvedRoots {
  readonly primaryRoot: string;
  readonly configRoots: readonly string[];
  readonly whatsappLegacyDirs: readonly string[];
}

export interface V1ExtraRootDeps {
  readonly ownerConfigDir?: string | null;
  readonly homeDir?: string | null;
  readonly whatsappStateDir?: string | null;
}

export interface V1FrozenRootSet {
  readonly roots: readonly string[];
  readonly skippedRoots: readonly string[];
  readonly v2DataDir: string;
  readonly ownerConfigDir: string | null;
  readonly homeConfigRoots: readonly string[];
  readonly whatsappStateDir: string | null;
  readonly whatsappLegacyDirs: readonly string[];
  readonly byPrimary: ReadonlyMap<string, V1ResolvedRoots>;
}

const OWNER_ONLY_MASK = 0o077; // number-ok: POSIX group/other permission bits
export const V1_READ_PAGE_SIZE = 500; // number-ok: SQLite keyset page size
export const V1_BATCH_MAX_BYTES = 4_718_592; // number-ok: max UTF-8 payload bytes per yielded batch (4.5 MiB; holds one 2.2 MB item body + chunks)
const STAGE_DIR_NAME = 'olympus-v1-stage';
const STAGE_OWNER = '@olympus/migrate-v1';
const STAGE_LEAF_PREFIX = 'v1stage';
const STAGE_DB_FILES = Object.freeze([
  'db.sqlite',
  'db.sqlite-wal',
  'db.sqlite-journal',
  'db.sqlite-shm',
]);
const SQLITE_HEADER_BYTES = 20; // number-ok: SQLite header magic (16) + format versions (bytes 18..19)
const SQLITE_WAL_VERSION = 2; // number-ok: SQLite WAL format write/read version byte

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
  /(?:^|\/)messaging-capture\.(?!whatsapp\.json$)[^/]+\.json$/i,
  /(?:^|\/)(?:secrets\.enc|handles\.json)\.lock\.db/i,
  /(?:^|\/)(?:credential-broker-state\.json|zkapi-consult-state\.json)\.lock\.db/i,
];

function isForbiddenV1Path(absPath: string): boolean {
  const p = absPath.replace(/\\/g, '/');
  return (
    FORBIDDEN_BASENAMES.has(basename(p).toLowerCase()) || FORBIDDEN_PATTERNS.some((r) => r.test(p))
  );
}

export function assertAbsolutePath(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`v1_invalid_path: ${label} must be a non-empty absolute path`);
  }
  if (!isAbsolute(raw)) {
    throw new Error(`v1_relative_path_refused: ${label} must be an absolute path: ${raw}`);
  }
  return raw;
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

const pathsOverlap = (a: string, b: string): boolean =>
  isInsideRealDir(a, b) || isInsideRealDir(b, a);

function formatPathPair(rawPath: string, realPath: string): string {
  return rawPath === realPath ? realPath : `${rawPath} (${realPath})`;
}

function rethrowOwnedDirError(err: unknown, rawStageDir: string, realStageDir: string): never {
  if (err instanceof OwnedDirError) {
    const rawPath =
      err.path === realStageDir
        ? rawStageDir
        : err.path.startsWith(`${realStageDir}/`)
          ? join(rawStageDir, err.path.slice(realStageDir.length + 1))
          : err.path;
    throw new Error(`${err.code}: ${formatPathPair(rawPath, err.path)}`, { cause: err });
  }
  throw err;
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

function collectHomeSubdirs(
  realHome: string,
  standaloneLinux: boolean,
  configRoots: string[],
  whatsappLegacyDirs: string[],
  roots: string[],
  skippedRoots: string[],
): void {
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
      if (!bucket.includes(res.path)) bucket.push(res.path);
      if (!roots.includes(res.path)) roots.push(res.path);
    } else if (res.kind === 'skipped' && !skippedRoots.includes(res.path)) {
      skippedRoots.push(res.path);
    }
  }
}

/** Verifies none of the frozen v1 roots or work/stage dirs overlaps the required v2 data folder. */
export function assertNoV2Overlap(
  roots: readonly string[],
  workOrStageDirs: readonly string[],
  rawV2Dir: string,
): string {
  const realV2 = resolveRealTarget(resolve(assertAbsolutePath(rawV2Dir, 'v2DataDir')));
  const check = (dirs: readonly string[], code: string, label: string) => {
    for (const dir of dirs)
      if (pathsOverlap(dir, realV2))
        throw new Error(`${code}: ${label} ${dir} overlaps v2 data dir ${realV2}`);
  };
  check(roots, 'v1_root_overlaps_v2_data_dir', 'v1 root');
  check(workOrStageDirs, 'v1_work_dir_overlaps_v2_data_dir', 'work dir');
  return realV2;
}

function resolveOptionalRoot(
  raw: string | null | undefined,
  label: string,
  allRoots: string[],
): string | null {
  if (raw == null) return null;
  const real = resolveRealTarget(resolve(assertAbsolutePath(raw, label)));
  if (!allRoots.includes(real)) allRoots.push(real);
  return real;
}

/** Resolves all caller roots and auto-discovered real dirs once at reader creation and freezes them. */
export function resolveV1RootSet(
  callerRoots: readonly string[],
  rawV2Dir: string,
  extra: V1ExtraRootDeps = {},
): V1FrozenRootSet {
  assertAbsolutePath(rawV2Dir, 'v2DataDir');
  const allRoots: string[] = [];
  const allSkipped: string[] = [];
  const byPrimary = new Map<string, V1ResolvedRoots>();

  for (const rawRoot of callerRoots) {
    const primaryRoot = resolveRealTarget(resolve(assertAbsolutePath(rawRoot, 'v1Roots')));
    if (!allRoots.includes(primaryRoot)) allRoots.push(primaryRoot);
    const configRoots: string[] = [];
    const whatsappLegacyDirs: string[] = [];
    const inf = inferHomeFromV1DataDir(primaryRoot);
    if (inf)
      collectHomeSubdirs(
        resolveRealTarget(inf.home),
        inf.standaloneLinux,
        configRoots,
        whatsappLegacyDirs,
        allRoots,
        allSkipped,
      );
    if (!byPrimary.has(primaryRoot))
      byPrimary.set(
        primaryRoot,
        Object.freeze({
          primaryRoot,
          configRoots: Object.freeze(configRoots),
          whatsappLegacyDirs: Object.freeze(whatsappLegacyDirs),
        }),
      );
  }

  const ownerConfigDir = resolveOptionalRoot(extra.ownerConfigDir, 'ownerConfigDir', allRoots);
  const homeConfigRoots: string[] = [];
  const extraWhatsappDirs: string[] = [];
  if (extra.homeDir != null)
    collectHomeSubdirs(
      resolveRealTarget(resolve(assertAbsolutePath(extra.homeDir, 'homeDir'))),
      false,
      homeConfigRoots,
      extraWhatsappDirs,
      allRoots,
      allSkipped,
    );
  const whatsappStateDir = resolveOptionalRoot(
    extra.whatsappStateDir,
    'whatsappStateDir',
    allRoots,
  );
  const frozenRoots = Object.freeze(allRoots);
  return Object.freeze({
    roots: frozenRoots,
    skippedRoots: Object.freeze(allSkipped),
    v2DataDir: assertNoV2Overlap(frozenRoots, [], rawV2Dir),
    ownerConfigDir,
    homeConfigRoots: Object.freeze(homeConfigRoots),
    whatsappStateDir,
    whatsappLegacyDirs: Object.freeze(extraWhatsappDirs),
    byPrimary,
  });
}

/** Compares a target's real path directly against frozen read roots without re-resolving roots. */
export function resolveV1PathInRoots(targetPath: string, allowedRoots: readonly string[]): string {
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0)
    throw new Error('v1_roots_required: allowed roots allowlist is empty');
  const abs = resolve(targetPath);
  if (isForbiddenV1Path(abs)) throw new Error(`v1_forbidden_secret_path:${abs}`);
  const real = resolveRealTarget(abs);
  if (isForbiddenV1Path(real)) throw new Error(`v1_forbidden_secret_path:${real}`);
  if (!allowedRoots.some((r) => isInsideRealDir(real, r)))
    throw new Error(
      `v1_path_outside_root: target ${real} is outside allowed roots [${allowedRoots.join(', ')}]`,
    );
  return real;
}

function assertDirUnmoved(rawPath: string, expectedReal: string, label: string): void {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(rawPath);
  } catch {
    throw new Error(`v1_stage_path_changed: ${label} ${expectedReal} missing at ${rawPath}`);
  }
  const currentReal = resolveRealTarget(rawPath);
  if (st.isSymbolicLink() || !st.isDirectory() || currentReal !== expectedReal)
    throw new Error(
      `v1_stage_path_changed: ${label} changed from ${expectedReal} to ${currentReal}`,
    );
}

function verifyWriteStage(places: V1FrozenPlaces): void {
  assertDirUnmoved(places.rawWorkDir, dirname(places.writeStageDir), 'work dir');
  assertDirUnmoved(places.rawStageDir, places.writeStageDir, 'stage dir');
  try {
    places.ownedDir.verify();
  } catch (err) {
    rethrowOwnedDirError(err, places.rawStageDir, places.writeStageDir);
  }
}

/** Sole guard for every open and every create (Wall 5). */
export function assertV1PlaceAllowed(
  targetPath: string,
  mode: 'read' | 'write',
  places: V1FrozenPlaces,
): string {
  if (mode === 'read') return resolveV1PathInRoots(targetPath, places.readRoots);
  verifyWriteStage(places);
  const abs = resolve(targetPath);
  const parentReal = resolveRealTarget(dirname(abs));
  if (
    !isInsideRealDir(parentReal, places.writeStageDir) ||
    pathsOverlap(parentReal, places.v2DataDir)
  )
    throw new Error(
      `v1_stage_path_outside: write target parent ${parentReal} is outside stage dir ${places.writeStageDir}`,
    );
  const safeTarget = join(parentReal, basename(abs));
  const realTarget = resolveRealTarget(safeTarget);
  if (!isInsideRealDir(realTarget, places.writeStageDir))
    throw new Error(
      `v1_stage_path_outside: write target ${realTarget} escapes stage dir ${places.writeStageDir}`,
    );
  return safeTarget;
}

/** Validates workDir, opens its owned stage subdir, and removes only owned DB leaves by names. */
export function prepareV1WorkDir(
  rawWorkDir: string,
  frozenRoots: readonly string[],
  rawV2Dir: string,
): { readonly places: V1FrozenPlaces; readonly removedStagedCopies: readonly string[] } {
  const absWork = resolve(assertAbsolutePath(rawWorkDir, 'workDir'));
  assertAbsolutePath(rawV2Dir, 'v2DataDir');
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(absWork);
  } catch {
    throw new Error(`v1_work_dir_missing: workDir does not exist: ${absWork}`);
  }
  if (lst.isSymbolicLink() || !lst.isDirectory())
    throw new Error(`v1_work_dir_invalid: workDir must be a real directory: ${absWork}`);
  if ((lst.mode & OWNER_ONLY_MASK) !== 0)
    throw new Error(`v1_work_dir_not_owner_only: workDir must be owner-only (0700): ${absWork}`);
  const realWorkDir = realpathSync(absWork);
  for (const root of frozenRoots) {
    if (pathsOverlap(realWorkDir, root))
      throw new Error(
        `v1_work_dir_overlaps_v1_root: work dir ${realWorkDir} overlaps v1 root ${root}`,
      );
  }
  const realV2 = assertNoV2Overlap(frozenRoots, [realWorkDir], rawV2Dir);
  const rawStageDir = join(absWork, STAGE_DIR_NAME);
  let ownedDir: OwnedDir;
  try {
    ownedDir = openOwnedDir({ parent: absWork, name: STAGE_DIR_NAME, owner: STAGE_OWNER });
  } catch (err) {
    rethrowOwnedDirError(err, rawStageDir, join(realWorkDir, STAGE_DIR_NAME));
  }
  assertNoV2Overlap(frozenRoots, [realWorkDir, ownedDir.path], rawV2Dir);
  const places: V1FrozenPlaces = Object.freeze({
    readRoots: frozenRoots,
    ownedDir,
    writeStageDir: ownedDir.path,
    rawWorkDir: absWork,
    rawStageDir,
    v2DataDir: realV2,
  });
  const removedStagedCopies: string[] = [];
  for (const leaf of ownedDir.leaves()) {
    try {
      ownedDir.removeLeafFiles(leaf, STAGE_DB_FILES);
    } catch (err) {
      rethrowOwnedDirError(err, rawStageDir, ownedDir.path);
    }
    removedStagedCopies.push(leaf);
  }
  return { places, removedStagedCopies: Object.freeze(removedStagedCopies) };
}

export function assertAllowedV1Path(targetPath: string, ctx: V1ReadContext): string {
  const real = assertV1PlaceAllowed(targetPath, 'read', ctx.places);
  ctx.onReadPath?.(real);
  return real;
}

export const readV1TextFile = (filePath: string, ctx: V1ReadContext): string =>
  readFileSync(assertAllowedV1Path(filePath, ctx), 'utf8');

export const readV1FileBytes = (filePath: string, ctx: V1ReadContext): Buffer =>
  readFileSync(assertAllowedV1Path(filePath, ctx));

/** Checks free bytes on the staging directory's disk before staging a copy. */
export function assertStageSpace(stageDir: string, bytesNeeded: number): void {
  const fsStats = statfsSync(stageDir);
  const availBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
  if (availBytes < bytesNeeded) {
    throw new Error(
      `v1_stage_insufficient_space: need ${bytesNeeded} bytes in ${stageDir}, available ${availBytes} bytes`,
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
  const handle: V1ReadOnlyDb = {
    all: <T>(s: string, ...p: unknown[]) => db.query(s).all(...p) as T[],
    get: <T>(s: string, ...p: unknown[]) => (db.query(s).get(...p) as T | null) ?? null,
    close: () => db.close(false),
  };
  handle.get('SELECT 1 FROM sqlite_master LIMIT 1');
  return handle;
}

function isWalModeSqlite(filePath: string): boolean {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(SQLITE_HEADER_BYTES);
    const n = readSync(fd, buf, 0, SQLITE_HEADER_BYTES, 0);
    if (n < SQLITE_HEADER_BYTES) return false;
    return buf[18] === SQLITE_WAL_VERSION || buf[19] === SQLITE_WAL_VERSION;
  } finally {
    closeSync(fd);
  }
}

function stageAndOpen(
  real: string,
  sidecars: readonly { readonly suffix: string; readonly path: string }[],
  ctx: V1ReadContext,
): V1ReadOnlyDb {
  const totalBytes =
    statSync(real).size + sidecars.reduce((sum, s) => sum + statSync(s.path).size, 0);
  verifyWriteStage(ctx.places);
  assertStageSpace(ctx.places.writeStageDir, totalBytes);
  const stageLeaf = ctx.places.ownedDir.makeLeaf(STAGE_LEAF_PREFIX);
  try {
    const copyFlags = constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE;
    const staged = assertV1PlaceAllowed(join(stageLeaf, 'db.sqlite'), 'write', ctx.places);
    copyFileSync(real, staged, copyFlags);
    for (const s of sidecars) {
      const dest = assertV1PlaceAllowed(`${staged}${s.suffix}`, 'write', ctx.places);
      copyFileSync(s.path, dest, copyFlags);
    }
    if (!ctx.stagedSeen.has(real)) {
      ctx.stagedSeen.add(real);
      ctx.stagedStores.push({ path: real, bytes: totalBytes });
    }
    const db = openRaw(staged);
    return {
      all: db.all,
      get: db.get,
      close: () => {
        try {
          db.close();
        } finally {
          verifyWriteStage(ctx.places);
          ctx.places.ownedDir.removeLeafFiles(stageLeaf, STAGE_DB_FILES);
        }
      },
    };
  } catch (err) {
    ctx.places.ownedDir.removeLeafFiles(stageLeaf, STAGE_DB_FILES);
    throw err;
  }
}

export function openV1ReadOnly(dbPath: string, ctx: V1ReadContext): V1ReadOnlyDb {
  const real = assertAllowedV1Path(dbPath, ctx);
  if (!existsSync(real)) throw new Error(`sqlite_missing:${real}`);
  const sidecars = ['-wal', '-journal']
    .filter((suffix) => existsSync(`${real}${suffix}`))
    .map((suffix) => ({ suffix, path: assertAllowedV1Path(`${real}${suffix}`, ctx) }))
    .filter((s) => statSync(s.path).size > 0);
  if (sidecars.length > 0) {
    return stageAndOpen(real, sidecars, ctx);
  }
  try {
    return openRaw(`${pathToFileURL(real).href}?mode=ro&immutable=1`);
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code !== 'SQLITE_CANTOPEN') throw err;
    // Linux bun:sqlite builds without SQLITE_OPEN_URI: rollback-mode DBs open
    // directly with zero sidecar writes; WAL-mode DBs stage via CoW/copy into
    // workDir so v1 directories are never mutated (even when read-only).
    if (isWalModeSqlite(real)) {
      return stageAndOpen(real, [], ctx);
    }
    return openRaw(real);
  }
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
    .all<{ name: string }>('SELECT name FROM pragma_table_xinfo(?)', table)
    .some((r) => r.name === col);

/** Streams any v1 SQLite table or filtered slice in keyset pages bounded by V1_READ_PAGE_SIZE. */
export function* streamRowidPages<T, K = number>(
  db: V1ReadOnlyDb,
  fromClause: string,
  cols: string,
  whereSql = '',
  params: readonly unknown[] = [],
  pageSize = V1_READ_PAGE_SIZE,
  keyCol = 'rowid',
): Generator<(T & { _rowid: K })[], void, void> {
  const limit = Math.max(1, Math.min(pageSize, V1_READ_PAGE_SIZE));
  const firstSql = `SELECT ${keyCol} AS _rowid, ${cols} ${fromClause}${whereSql ? ` WHERE ${whereSql}` : ''} ORDER BY ${keyCol} ASC LIMIT ?`;
  const nextSql = `SELECT ${keyCol} AS _rowid, ${cols} ${fromClause} WHERE ${whereSql ? `${whereSql} AND ` : ''}${keyCol} > ? ORDER BY ${keyCol} ASC LIMIT ?`;
  let last: K | null = null;
  for (;;) {
    const rows: (T & { _rowid: K })[] =
      last === null
        ? db.all<T & { _rowid: K }>(firstSql, ...params, limit)
        : db.all<T & { _rowid: K }>(nextSql, ...params, last, limit);
    if (rows.length === 0) break;
    last = rows[rows.length - 1]!._rowid;
    yield rows;
    if (rows.length < limit) break;
  }
}

/** Visits every matching row of an IN-key lookup in bounded key slices and keyset row pages. */
export function forEachInRow<T, K = string>(
  db: V1ReadOnlyDb,
  fromClause: string,
  keyCol: string,
  cols: string,
  keys: readonly K[],
  onRow: (row: T) => void,
): void {
  for (let off = 0; off < keys.length; off += V1_READ_PAGE_SIZE) {
    const slice = keys.slice(off, off + V1_READ_PAGE_SIZE);
    const where = `${keyCol} IN (${slice.map(() => '?').join(',')})`;
    for (const page of streamRowidPages<T>(db, fromClause, cols, where, slice))
      for (const row of page) onRow(row);
  }
}
