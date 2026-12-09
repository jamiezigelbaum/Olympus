// Tagged scratch directory lifecycle for @olympus/extract (L9 third step, Audit Rule 7).
// Owns the single removal call in this package; never touches anything outside its tagged directory.

import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';

export const SCRATCH_OWNED_DIR = 'olympus-extract-scratch';
export const SCRATCH_TAG_FILE = 'CACHEDIR.TAG';
export const SCRATCH_TAG_CONTENT =
  'Signature: 8a477f597d28d172789f06886806bc55\n# Created by @olympus/extract\n';

const DIR_MODE = 0o700; // number-ok: POSIX owner-only directory mode
const FILE_MODE = 0o600; // number-ok: POSIX owner-only tag file mode
const SCRATCH_LEAF_RE =
  /^(?:run|probe)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

/** Asserts that a caller-supplied path is a non-empty absolute path. */
export function assertAbsolutePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || !isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path`);
  }
  return value;
}

/** Verifies that taggedDir is a real (non-symlink) directory carrying our exact tag file. */
export function verifyTaggedScratchDir(taggedDir: string): void {
  assertAbsolutePath(taggedDir, 'scratchDir');
  const st = lstatSync(taggedDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing non-directory or symlink scratch container: ${taggedDir}`);
  }
  if (realpathSync(taggedDir) !== taggedDir) {
    throw new Error(`Scratch container path changed on disk: ${taggedDir}`);
  }
  const tagPath = join(taggedDir, SCRATCH_TAG_FILE);
  let tagSt: ReturnType<typeof lstatSync>;
  try {
    tagSt = lstatSync(tagPath);
  } catch {
    throw new Error(
      `Refusing untagged scratch directory (missing ${SCRATCH_TAG_FILE}): ${taggedDir}`,
    );
  }
  if (tagSt.isSymbolicLink() || !tagSt.isFile()) {
    throw new Error(`Refusing scratch directory with invalid tag file: ${tagPath}`);
  }
  if (readFileSync(tagPath, 'utf8') !== SCRATCH_TAG_CONTENT) {
    throw new Error(`Refusing scratch directory with foreign tag file: ${tagPath}`);
  }
}

/** The single disk-removal site in @olympus/extract: removes only a generated leaf in a tagged dir. */
function removeScratchLeaf(taggedDir: string, leafPath: string): void {
  verifyTaggedScratchDir(taggedDir);
  assertAbsolutePath(leafPath, 'scratchLeaf');
  if (dirname(leafPath) !== taggedDir || !SCRATCH_LEAF_RE.test(basename(leafPath))) {
    throw new Error(`Refusing to remove non-generated scratch entry: ${leafPath}`);
  }
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(leafPath);
  } catch (err) {
    if (isEnoent(err)) return;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing to remove non-directory or symlink scratch leaf: ${leafPath}`);
  }
  rmSync(leafPath, { recursive: true, force: true });
}

/**
 * Prepares `<scratchRoot>/olympus-extract-scratch`, verifies or writes its tag file, refuses any
 * untagged directory or foreign entry without deleting anything, and clears leftover generated leaves.
 */
export function prepareTaggedScratchDir(scratchRoot: string): string {
  assertAbsolutePath(scratchRoot, 'scratchRoot');
  mkdirSync(scratchRoot, { recursive: true, mode: DIR_MODE });
  const realRoot = realpathSync(scratchRoot);
  if (!statSync(realRoot).isDirectory()) {
    throw new Error(`scratchRoot is not a directory: ${realRoot}`);
  }
  const ownedPath = join(realRoot, SCRATCH_OWNED_DIR);
  let existing: ReturnType<typeof lstatSync> | null = null;
  try {
    existing = lstatSync(ownedPath);
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
  if (!existing) {
    mkdirSync(ownedPath, { mode: DIR_MODE });
    writeFileSync(join(ownedPath, SCRATCH_TAG_FILE), SCRATCH_TAG_CONTENT, {
      encoding: 'utf8',
      mode: FILE_MODE,
      flag: 'wx',
    });
    return realpathSync(ownedPath);
  }
  if (existing.isSymbolicLink() || !existing.isDirectory()) {
    throw new Error(`Refusing untagged scratch path: ${ownedPath}`);
  }
  const realOwned = realpathSync(ownedPath);
  verifyTaggedScratchDir(realOwned);
  const leftovers: string[] = [];
  for (const entry of readdirSync(realOwned, { withFileTypes: true })) {
    if (entry.name === SCRATCH_TAG_FILE) continue;
    const entryPath = join(realOwned, entry.name);
    if (!SCRATCH_LEAF_RE.test(entry.name) || entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new Error(`Refusing unexpected entry in tagged scratch directory: ${entryPath}`);
    }
    leftovers.push(entryPath);
  }
  for (const leaf of leftovers) removeScratchLeaf(realOwned, leaf);
  return realOwned;
}

function createScratchLeaf(taggedDir: string, kind: 'run' | 'probe'): string {
  verifyTaggedScratchDir(taggedDir);
  const leafPath = join(taggedDir, `${kind}-${randomUUID()}`);
  mkdirSync(leafPath, { mode: DIR_MODE });
  const realLeaf = realpathSync(leafPath);
  if (dirname(realLeaf) !== taggedDir || !SCRATCH_LEAF_RE.test(basename(realLeaf))) {
    throw new Error(`Unexpected scratch leaf location: ${realLeaf}`);
  }
  return realLeaf;
}

/** Creates a generated run leaf inside taggedDir and always removes it on exit. */
export async function withScratchDir<T>(
  taggedDir: string,
  fn: (scratchDir: string) => Promise<T>,
): Promise<T> {
  const leaf = createScratchLeaf(taggedDir, 'run');
  try {
    return await fn(leaf);
  } finally {
    try {
      removeScratchLeaf(taggedDir, leaf);
    } catch {
      // Never mask extraction outcome if directory was externally altered; leaves remain untouched.
    }
  }
}

/** Synchronous generated probe leaf inside taggedDir, always removed on exit. */
export function withProbeScratchDir<T>(taggedDir: string, fn: (leafDir: string) => T): T {
  const leaf = createScratchLeaf(taggedDir, 'probe');
  try {
    return fn(leaf);
  } finally {
    try {
      removeScratchLeaf(taggedDir, leaf);
    } catch {
      // Never mask probe outcome if directory was externally altered.
    }
  }
}
