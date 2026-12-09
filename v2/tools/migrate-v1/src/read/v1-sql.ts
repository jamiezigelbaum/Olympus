// Strictly read-only plain SQLite and file opener for v1 roots (Plan 12, R24d, Walls 3-5).
// Roots and the reader's own tagged staging directory are frozen into real-path values at
// construction; one guard checks every open/create; one cleanup function removes only owned copies.

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statfsSync,
  statSync,
  type Stats,
  writeFileSync,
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

export interface V1FrozenPlaces {
  readonly readRoots: readonly string[];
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
  readonly roots: readonly string[];
  readonly skippedRoots: readonly string[];
  readonly configRoots: readonly string[];
  readonly whatsappLegacyDirs: readonly string[];
  readonly standaloneLinux: boolean;
}

export interface V1FrozenRootSet {
  readonly roots: readonly string[];
  readonly skippedRoots: readonly string[];
  readonly v2DataDir: string;
  readonly byPrimary: ReadonlyMap<string, V1ResolvedRoots>;
}

const OWNER_ONLY_MASK = 0o077; // number-ok: POSIX group/other permission bits
const OWNER_DIR_MODE = 0o700; // number-ok: owner-only directory mode
const OWNER_FILE_MODE = 0o600; // number-ok: owner-only file mode
const STAGE_ID_BYTES = 8; // number-ok: 64-bit random staged-copy suffix
const STAGE_DIR_NAME = 'olympus-v1-stage';
const STAGE_TAG_FILE = 'CACHEDIR.TAG';
const STAGE_TAG_CONTENT =
  'Signature: 8a477f597d28d172789f06886806bc55\n# Created by Olympus v1 reader staging.\n';
const OWNED_STAGE_ENTRY_RE = /^v1-stage-[0-9a-f]{16}$/;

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

function formatPathPair(rawPath: string, realPath: string): string {
  return rawPath === realPath ? realPath : `${rawPath} (${realPath})`;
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

/** Verifies none of the frozen v1 roots or work/stage dirs overlaps the required v2 data folder. */
export function assertNoV2Overlap(
  roots: readonly string[],
  workOrStageDirs: readonly string[],
  rawV2Dir: string,
): string {
  if (typeof rawV2Dir !== 'string' || !rawV2Dir.trim()) {
    throw new Error('v1_v2_data_dir_required: v2DataDir must be a non-empty path string');
  }
  const realV2 = resolveRealTarget(resolve(rawV2Dir));
  for (const root of roots) {
    if (isInsideRealDir(root, realV2) || isInsideRealDir(realV2, root)) {
      throw new Error(
        `v1_root_overlaps_v2_data_dir: v1 root ${root} overlaps v2 data dir ${realV2}`,
      );
    }
  }
  for (const dir of workOrStageDirs) {
    if (isInsideRealDir(dir, realV2) || isInsideRealDir(realV2, dir)) {
      throw new Error(
        `v1_work_dir_overlaps_v2_data_dir: work dir ${dir} overlaps v2 data dir ${realV2}`,
      );
    }
  }
  return realV2;
}

/** Resolves all caller roots and auto-discovered real dirs once at reader creation and freezes them. */
export function resolveV1RootSet(
  callerRoots: readonly string[],
  rawV2Dir: string,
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
  const v2DataDir = assertNoV2Overlap(frozenRoots, [], rawV2Dir);
  return Object.freeze({
    roots: frozenRoots,
    skippedRoots: Object.freeze(allSkipped),
    v2DataDir,
    byPrimary,
  });
}

function hasValidStageTag(stageDir: string): boolean {
  const tagPath = join(stageDir, STAGE_TAG_FILE);
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(tagPath);
  } catch {
    return false;
  }
  if (st.isSymbolicLink() || !st.isFile()) return false;
  try {
    return readFileSync(tagPath, 'utf8') === STAGE_TAG_CONTENT;
  } catch {
    return false;
  }
}

/** Sole guard for every open and every create (Wall 5). */
export function assertV1PlaceAllowed(
  targetPath: string,
  mode: 'read' | 'write',
  places: V1FrozenPlaces,
): string {
  if (mode === 'read') {
    if (!Array.isArray(places.readRoots) || places.readRoots.length === 0) {
      throw new Error('v1_roots_required: allowed roots allowlist is empty');
    }
    const abs = resolve(targetPath);
    if (isForbiddenV1Path(abs)) throw new Error(`v1_forbidden_secret_path:${abs}`);
    const real = resolveRealTarget(abs);
    if (isForbiddenV1Path(real)) throw new Error(`v1_forbidden_secret_path:${real}`);
    if (!places.readRoots.some((r) => isInsideRealDir(real, r))) {
      throw new Error(
        `v1_path_outside_root: target ${real} is outside allowed roots [${places.readRoots.join(', ')}]`,
      );
    }
    return real;
  }

  const expectedWorkReal = dirname(places.writeStageDir);
  let workSt: ReturnType<typeof lstatSync>;
  try {
    workSt = lstatSync(places.rawWorkDir);
  } catch {
    throw new Error(
      `v1_stage_path_changed: work dir ${expectedWorkReal} is no longer present at ${places.rawWorkDir}`,
    );
  }
  const currentWorkReal = resolveRealTarget(places.rawWorkDir);
  if (workSt.isSymbolicLink() || !workSt.isDirectory() || currentWorkReal !== expectedWorkReal) {
    throw new Error(
      `v1_stage_path_changed: work dir changed from ${expectedWorkReal} to ${currentWorkReal}`,
    );
  }

  let stageSt: ReturnType<typeof lstatSync>;
  try {
    stageSt = lstatSync(places.rawStageDir);
  } catch {
    throw new Error(
      `v1_stage_path_changed: stage dir ${places.writeStageDir} is no longer present at ${places.rawStageDir}`,
    );
  }
  const currentStageReal = resolveRealTarget(places.rawStageDir);
  if (
    stageSt.isSymbolicLink() ||
    !stageSt.isDirectory() ||
    (stageSt.mode & OWNER_ONLY_MASK) !== 0 ||
    currentStageReal !== places.writeStageDir
  ) {
    throw new Error(
      `v1_stage_path_changed: stage dir changed from ${places.writeStageDir} to ${currentStageReal}`,
    );
  }
  if (!hasValidStageTag(places.writeStageDir)) {
    throw new Error(
      `v1_stage_untagged: stage dir ${places.writeStageDir} lost its tag file; refusing write`,
    );
  }

  const abs = resolve(targetPath);
  const parentReal = resolveRealTarget(dirname(abs));
  if (
    !isInsideRealDir(parentReal, places.writeStageDir) ||
    isInsideRealDir(parentReal, places.v2DataDir) ||
    isInsideRealDir(places.v2DataDir, parentReal)
  ) {
    throw new Error(
      `v1_stage_path_outside: write target parent ${parentReal} is outside stage dir ${places.writeStageDir}`,
    );
  }
  const safeTarget = join(parentReal, basename(abs));
  const realTarget = resolveRealTarget(safeTarget);
  if (!isInsideRealDir(realTarget, places.writeStageDir)) {
    throw new Error(
      `v1_stage_path_outside: write target ${realTarget} escapes stage dir ${places.writeStageDir}`,
    );
  }
  return safeTarget;
}

/** Sole removal function in the migrator: deletes only a reader-generated copy inside its tagged dir. */
function removeOwnedStagedCopy(places: V1FrozenPlaces, entryName: string): string {
  if (!OWNED_STAGE_ENTRY_RE.test(entryName)) {
    throw new Error(
      `v1_stage_unknown_entry: refusing to remove non-owned entry ${join(places.rawStageDir, entryName)}`,
    );
  }
  const target = assertV1PlaceAllowed(join(places.writeStageDir, entryName), 'write', places);
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(target);
  } catch {
    return target;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(
      `v1_stage_unknown_entry: refusing to remove non-directory entry ${join(places.rawStageDir, entryName)}`,
    );
  }
  rmSync(target, { recursive: true, force: true });
  return target;
}

/** Validates workDir, creates or verifies its tagged stage subdir, and removes only owned leftovers. */
export function prepareV1WorkDir(
  rawWorkDir: string,
  frozenRoots: readonly string[],
  rawV2Dir: string,
): { readonly places: V1FrozenPlaces; readonly removedStagedCopies: readonly string[] } {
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
  const realWorkDir = realpathSync(absWork);
  for (const root of frozenRoots) {
    if (isInsideRealDir(realWorkDir, root) || isInsideRealDir(root, realWorkDir)) {
      throw new Error(
        `v1_work_dir_overlaps_v1_root: work dir ${realWorkDir} overlaps v1 root ${root}`,
      );
    }
  }
  const realV2 = assertNoV2Overlap(frozenRoots, [realWorkDir], rawV2Dir);

  const rawStageDir = join(absWork, STAGE_DIR_NAME);
  const expectedStageDir = join(realWorkDir, STAGE_DIR_NAME);
  let stageSt: Stats | null = null;
  try {
    stageSt = lstatSync(rawStageDir);
  } catch {
    stageSt = null;
  }

  if (stageSt === null) {
    mkdirSync(expectedStageDir, { mode: OWNER_DIR_MODE });
    chmodSync(expectedStageDir, OWNER_DIR_MODE);
    writeFileSync(join(expectedStageDir, STAGE_TAG_FILE), STAGE_TAG_CONTENT, {
      mode: OWNER_FILE_MODE,
      flag: 'wx',
    });
  } else {
    if (
      stageSt.isSymbolicLink() ||
      !stageSt.isDirectory() ||
      (stageSt.mode & OWNER_ONLY_MASK) !== 0
    ) {
      throw new Error(
        `v1_stage_untagged: stage directory ${formatPathPair(rawStageDir, expectedStageDir)} is not an owner-only real directory; nothing removed`,
      );
    }
    if (!hasValidStageTag(expectedStageDir)) {
      throw new Error(
        `v1_stage_untagged: stage directory ${formatPathPair(rawStageDir, expectedStageDir)} lacks the reader tag; nothing removed`,
      );
    }
  }

  const writeStageDir = realpathSync(expectedStageDir);
  assertNoV2Overlap(frozenRoots, [realWorkDir, writeStageDir], rawV2Dir);
  const places: V1FrozenPlaces = Object.freeze({
    readRoots: frozenRoots,
    writeStageDir,
    rawWorkDir: absWork,
    rawStageDir,
    v2DataDir: realV2,
  });

  // Verify every entry in the tagged directory BEFORE removing any owned leftover.
  const entries = readdirSync(writeStageDir).sort();
  const ownedToRemove: string[] = [];
  for (const entry of entries) {
    if (entry === STAGE_TAG_FILE) continue;
    const rawEntry = join(rawStageDir, entry);
    const realEntry = join(writeStageDir, entry);
    let entrySt: ReturnType<typeof lstatSync>;
    try {
      entrySt = lstatSync(realEntry);
    } catch {
      throw new Error(
        `v1_stage_unknown_entry: unexpected entry ${formatPathPair(rawEntry, realEntry)}; nothing removed`,
      );
    }
    if (!OWNED_STAGE_ENTRY_RE.test(entry) || entrySt.isSymbolicLink() || !entrySt.isDirectory()) {
      throw new Error(
        `v1_stage_unknown_entry: foreign entry ${formatPathPair(rawEntry, realEntry)} inside tagged stage dir; nothing removed`,
      );
    }
    ownedToRemove.push(entry);
  }

  const removedStagedCopies: string[] = [];
  for (const entry of ownedToRemove) {
    removedStagedCopies.push(removeOwnedStagedCopy(places, entry));
  }
  return { places, removedStagedCopies: Object.freeze(removedStagedCopies) };
}

/** Compares a target's real path directly against frozen read roots without re-resolving roots. */
export function resolveV1PathInRoots(targetPath: string, allowedRoots: readonly string[]): string {
  return assertV1PlaceAllowed(targetPath, 'read', {
    readRoots: allowedRoots,
    writeStageDir: '',
    rawWorkDir: '',
    rawStageDir: '',
    v2DataDir: '',
  });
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
    const entryName = `v1-stage-${randomBytes(STAGE_ID_BYTES).toString('hex')}`;
    const stageDir = assertV1PlaceAllowed(
      join(ctx.places.writeStageDir, entryName),
      'write',
      ctx.places,
    );
    assertStageSpace(ctx.places.writeStageDir, totalBytes);
    mkdirSync(stageDir, { mode: OWNER_DIR_MODE });
    chmodSync(stageDir, OWNER_DIR_MODE);
    try {
      const staged = assertV1PlaceAllowed(join(stageDir, 'db.sqlite'), 'write', ctx.places);
      copyFileSync(real, staged, constants.COPYFILE_EXCL);
      for (const s of sidecars) {
        const dest = assertV1PlaceAllowed(`${staged}${s.suffix}`, 'write', ctx.places);
        copyFileSync(s.path, dest, constants.COPYFILE_EXCL);
      }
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
            removeOwnedStagedCopy(ctx.places, entryName);
          }
        },
      };
    } catch (err) {
      removeOwnedStagedCopy(ctx.places, entryName);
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
