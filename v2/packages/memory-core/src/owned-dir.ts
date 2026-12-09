import { randomBytes } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';

export interface OwnedDirSpec {
  /** An existing directory the caller was given, absolute. Never created, removed, renamed or walked here. */
  readonly parent: string;
  /** The fixed name of the one directory this program makes inside it, e.g. 'olympus-v1-stage'. */
  readonly name: string;
  /** Who owns it, e.g. '@olympus/migrate-v1'. Written into the tag. */
  readonly owner: string;
}

export interface OwnedRemoval {
  /** Every path removed by this call, in order. */
  readonly removed: readonly string[];
}

export interface OwnedDir {
  /** The real path of the tagged directory. */
  readonly path: string;
  /** Still a real directory at that path, still carrying this owner's tag. Throws otherwise. */
  verify(): void;
  /** Makes `<prefix>-<32 hex>` inside, owner-only, and writes its tag. Returns its real path. */
  makeLeaf(prefix: string): string;
  /** The tagged leaves found inside, from this or an earlier run. */
  leaves(): readonly string[];
  /** Removes exactly these files from a leaf, then its tag, then the empty leaf. */
  removeLeafFiles(leaf: string, names: readonly string[]): OwnedRemoval;
  /** Removes a leaf and everything in it, by this module's own walk. */
  removeLeafTree(leaf: string): OwnedRemoval;
}

export type OwnedDirErrorCode =
  | 'owned_dir_not_absolute'
  | 'owned_dir_parent_missing'
  | 'owned_dir_not_ours'
  | 'owned_dir_stranger'
  | 'owned_dir_moved'
  | 'owned_dir_leaf_not_ours'
  | 'owned_dir_leaf_stranger'
  | 'owned_dir_other_device';

export class OwnedDirError extends Error {
  readonly code: OwnedDirErrorCode;
  readonly path: string;

  constructor(code: OwnedDirErrorCode, path: string) {
    super(`${code}: ${path}`);
    this.name = 'OwnedDirError';
    this.code = code;
    this.path = path;
  }
}

const TAG_NAME = 'CACHEDIR.TAG';
const TAG_SIGNATURE = 'Signature: 8a477f597d28d172789f06886806bc55';
const DIR_MODE = 0o700; // number-ok: owner-only POSIX directory permissions
const TAG_MODE = 0o600; // number-ok: owner-only POSIX tag file permissions
const NON_OWNER_MASK = 0o077; // number-ok: POSIX group and other permission bits
const RANDOM_NAME_BYTES = 16; // number-ok: 16 random bytes = 32 lowercase hex chars
const PREFIX_RE = /^[a-z0-9]{1,16}$/;
const GENERATED_NAME_RE = /^[a-z0-9]{1,16}-[a-f0-9]{32}$/;

function buildTagBytes(owner: string): Buffer {
  return Buffer.from(`${TAG_SIGNATURE}\n# Created by ${owner}\n`, 'utf8');
}

function isSingleEntryName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0')
  );
}

function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

type TagState = 'exact' | 'partial' | 'missing' | 'other';

function readTagState(dirPath: string, expectedTag: Buffer): TagState {
  const tagPath = join(dirPath, TAG_NAME);
  const stat = lstatSync(tagPath, { throwIfNoEntry: false });
  if (!stat) return 'missing';
  if (!stat.isFile()) return 'other';
  if (stat.size === expectedTag.length) {
    return Buffer.compare(readFileSync(tagPath), expectedTag) === 0 ? 'exact' : 'other';
  }
  if (stat.size > expectedTag.length) return 'other';
  const uid = currentUid();
  if (uid !== null && stat.uid !== uid) return 'other';
  if ((stat.mode & NON_OWNER_MASK) !== 0) return 'other';
  const bytes = readFileSync(tagPath);
  return Buffer.compare(bytes, expectedTag.subarray(0, bytes.length)) === 0 ? 'partial' : 'other';
}

function hasExactTag(dirPath: string, expectedTag: Buffer): boolean {
  return readTagState(dirPath, expectedTag) === 'exact';
}

function isOwnedDirStructure(
  dirPath: string,
  expectedRealPath: string,
  expectedIdentity: { readonly dev: number; readonly ino: number } | null,
): { readonly dev: number; readonly ino: number } | null {
  const stat = lstatSync(dirPath, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory()) return null;
  if (
    expectedIdentity &&
    (stat.dev !== expectedIdentity.dev || stat.ino !== expectedIdentity.ino)
  ) {
    return null;
  }
  const uid = currentUid();
  if (uid !== null && stat.uid !== uid) return null;
  if ((stat.mode & NON_OWNER_MASK) !== 0) return null;
  if (realpathSync(dirPath) !== expectedRealPath) return null;
  return { dev: stat.dev, ino: stat.ino };
}

function isOwnedRealDir(
  dirPath: string,
  expectedRealPath: string,
  expectedTag: Buffer,
  expectedIdentity: { readonly dev: number; readonly ino: number } | null,
): { readonly dev: number; readonly ino: number } | null {
  const identity = isOwnedDirStructure(dirPath, expectedRealPath, expectedIdentity);
  if (!identity || !hasExactTag(dirPath, expectedTag)) return null;
  return identity;
}

function withRemoved(error: unknown, removed: readonly string[]): Error {
  const snapshot = [...removed];
  if (error instanceof Error) {
    try {
      Object.defineProperty(error, 'removed', {
        value: snapshot,
        enumerable: true,
        configurable: true,
      });
      return error;
    } catch {
      // Fall through to a wrapper if the thrown error is not extensible.
    }
  }
  const wrapped = new Error(error instanceof Error ? error.message : String(error), {
    cause: error,
  });
  Object.defineProperty(wrapped, 'removed', {
    value: snapshot,
    enumerable: true,
    configurable: true,
  });
  return wrapped;
}

interface TreeStep {
  readonly path: string;
  readonly kind: 'unlink' | 'rmdir';
}

function planTreeRemoval(
  dirPath: string,
  rootDev: number,
  isLeafRoot: boolean,
  steps: TreeStep[],
): void {
  const names = readdirSync(dirPath).sort();
  for (const name of names) {
    if (isLeafRoot && name === TAG_NAME) continue;
    const childPath = join(dirPath, name);
    const stat = lstatSync(childPath);
    if (stat.dev !== rootDev) {
      throw new OwnedDirError('owned_dir_other_device', childPath);
    }
    if (stat.isDirectory()) {
      planTreeRemoval(childPath, rootDev, false, steps);
      steps.push({ path: childPath, kind: 'rmdir' });
    } else {
      steps.push({ path: childPath, kind: 'unlink' });
    }
  }
}

export function openOwnedDir(spec: OwnedDirSpec): OwnedDir {
  if (!isAbsolute(spec.parent)) {
    throw new OwnedDirError('owned_dir_not_absolute', spec.parent);
  }
  const cleanParent = spec.parent.length > 1 ? spec.parent.replace(/\/+$/, '') : spec.parent;
  const parentStat = lstatSync(cleanParent, { throwIfNoEntry: false });
  if (!parentStat || !parentStat.isDirectory()) {
    throw new OwnedDirError('owned_dir_parent_missing', spec.parent);
  }

  const realParent = realpathSync(cleanParent);
  const target = join(realParent, spec.name);
  if (!isSingleEntryName(spec.name) || spec.owner.length === 0 || /[\r\n]/.test(spec.owner)) {
    throw new OwnedDirError('owned_dir_not_ours', target);
  }

  const expectedTag = buildTagBytes(spec.owner);
  let identity: { readonly dev: number; readonly ino: number } | null;

  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing === undefined) {
    mkdirSync(target, { mode: DIR_MODE });
    writeFileSync(join(target, TAG_NAME), expectedTag, { flag: 'wx', mode: TAG_MODE });
    identity = isOwnedRealDir(target, target, expectedTag, null);
    if (!identity) {
      throw new OwnedDirError('owned_dir_not_ours', target);
    }
  } else {
    identity = isOwnedRealDir(target, target, expectedTag, null);
    if (!identity) {
      const struct = isOwnedDirStructure(target, target, null);
      if (!struct) throw new OwnedDirError('owned_dir_not_ours', target);
      const entries = readdirSync(target);
      const tagPath = join(target, TAG_NAME);
      if (entries.length === 0) {
        writeFileSync(tagPath, expectedTag, { flag: 'wx', mode: TAG_MODE });
      } else if (
        entries.length === 1 &&
        entries[0] === TAG_NAME &&
        readTagState(target, expectedTag) === 'partial'
      ) {
        writeFileSync(tagPath, expectedTag, { mode: TAG_MODE });
      } else {
        throw new OwnedDirError('owned_dir_not_ours', target);
      }
      identity = isOwnedRealDir(target, target, expectedTag, struct);
      if (!identity) throw new OwnedDirError('owned_dir_not_ours', target);
    }
  }

  const ownedPath = target;
  const ownedIdentity = identity;

  // Rule 5: check every entry before reaping empty or mid-tag-write interrupted leaves.
  const orphans: Array<{ readonly path: string; readonly unlinkTag: boolean }> = [];
  for (const name of readdirSync(ownedPath).sort()) {
    if (name === TAG_NAME) continue;
    const entryPath = join(ownedPath, name);
    const stat = lstatSync(entryPath);
    if (!GENERATED_NAME_RE.test(name) || !stat.isDirectory()) {
      throw new OwnedDirError('owned_dir_stranger', entryPath);
    }
    if (stat.dev !== ownedIdentity.dev) {
      throw new OwnedDirError('owned_dir_other_device', entryPath);
    }
    const tagState = readTagState(entryPath, expectedTag);
    if (tagState === 'exact') continue;
    const leafEntries = readdirSync(entryPath);
    if (leafEntries.length === 0) {
      orphans.push({ path: entryPath, unlinkTag: false });
      continue;
    }
    if (leafEntries.length === 1 && leafEntries[0] === TAG_NAME && tagState === 'partial') {
      orphans.push({ path: entryPath, unlinkTag: true });
      continue;
    }
    throw new OwnedDirError('owned_dir_stranger', entryPath);
  }
  for (const orphan of orphans) {
    if (orphan.unlinkTag) unlinkSync(join(orphan.path, TAG_NAME));
    rmdirSync(orphan.path);
  }

  const verify = (): void => {
    if (!isOwnedRealDir(ownedPath, ownedPath, expectedTag, ownedIdentity)) {
      throw new OwnedDirError('owned_dir_moved', ownedPath);
    }
  };

  const validateLeaf = (leaf: string): { readonly dev: number } => {
    if (!isAbsolute(leaf) || dirname(leaf) !== ownedPath) {
      throw new OwnedDirError('owned_dir_leaf_not_ours', leaf);
    }
    const leafName = basename(leaf);
    if (leaf !== join(ownedPath, leafName) || !GENERATED_NAME_RE.test(leafName)) {
      throw new OwnedDirError('owned_dir_leaf_not_ours', leaf);
    }
    const stat = lstatSync(leaf, { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory()) {
      throw new OwnedDirError('owned_dir_leaf_not_ours', leaf);
    }
    if (realpathSync(leaf) !== leaf) {
      throw new OwnedDirError('owned_dir_leaf_not_ours', leaf);
    }
    if (stat.dev !== ownedIdentity.dev) {
      throw new OwnedDirError('owned_dir_other_device', leaf);
    }
    if (!hasExactTag(leaf, expectedTag)) {
      throw new OwnedDirError('owned_dir_leaf_not_ours', leaf);
    }
    return { dev: stat.dev };
  };

  return {
    path: ownedPath,

    verify,

    makeLeaf(prefix: string): string {
      verify();
      if (!PREFIX_RE.test(prefix)) {
        throw new OwnedDirError('owned_dir_leaf_not_ours', join(ownedPath, prefix));
      }
      const leafPath = join(
        ownedPath,
        `${prefix}-${randomBytes(RANDOM_NAME_BYTES).toString('hex')}`,
      );
      mkdirSync(leafPath, { mode: DIR_MODE });
      writeFileSync(join(leafPath, TAG_NAME), expectedTag, { flag: 'wx', mode: TAG_MODE });
      return realpathSync(leafPath);
    },

    leaves(): readonly string[] {
      verify();
      const result: string[] = [];
      for (const name of readdirSync(ownedPath).sort()) {
        if (name === TAG_NAME || !GENERATED_NAME_RE.test(name)) continue;
        const entryPath = join(ownedPath, name);
        const stat = lstatSync(entryPath, { throwIfNoEntry: false });
        if (stat?.isDirectory() && hasExactTag(entryPath, expectedTag)) {
          result.push(entryPath);
        }
      }
      return result;
    },

    removeLeafFiles(leaf: string, names: readonly string[]): OwnedRemoval {
      verify();
      const leafStat = validateLeaf(leaf);

      const allowed = new Set<string>();
      const orderedUnique: string[] = [];
      for (const name of names) {
        if (!isSingleEntryName(name) || name === TAG_NAME) {
          throw new OwnedDirError('owned_dir_leaf_stranger', join(leaf, name));
        }
        if (!allowed.has(name)) {
          allowed.add(name);
          orderedUnique.push(name);
        }
      }

      const entries = readdirSync(leaf);
      const present = new Set<string>();
      for (const entry of entries) {
        if (entry === TAG_NAME) continue;
        const entryPath = join(leaf, entry);
        if (!allowed.has(entry)) {
          throw new OwnedDirError('owned_dir_leaf_stranger', entryPath);
        }
        const stat = lstatSync(entryPath);
        if (stat.dev !== leafStat.dev) {
          throw new OwnedDirError('owned_dir_other_device', entryPath);
        }
        if (!stat.isFile()) {
          throw new OwnedDirError('owned_dir_leaf_stranger', entryPath);
        }
        present.add(entry);
      }

      const removed: string[] = [];
      try {
        for (const name of orderedUnique) {
          if (!present.has(name)) continue;
          const filePath = join(leaf, name);
          unlinkSync(filePath);
          removed.push(filePath);
        }
        const tagPath = join(leaf, TAG_NAME);
        unlinkSync(tagPath);
        removed.push(tagPath);
        rmdirSync(leaf);
        removed.push(leaf);
      } catch (error) {
        throw withRemoved(error, removed);
      }
      return { removed };
    },

    removeLeafTree(leaf: string): OwnedRemoval {
      verify();
      const leafStat = validateLeaf(leaf);

      const steps: TreeStep[] = [];
      const removed: string[] = [];
      try {
        planTreeRemoval(leaf, leafStat.dev, true, steps);
        steps.push({ path: join(leaf, TAG_NAME), kind: 'unlink' });
        steps.push({ path: leaf, kind: 'rmdir' });
        for (const step of steps) {
          if (step.kind === 'unlink') unlinkSync(step.path);
          else rmdirSync(step.path);
          removed.push(step.path);
        }
      } catch (error) {
        if (error instanceof OwnedDirError) throw error;
        throw withRemoved(error, removed);
      }
      return { removed };
    },
  };
}
