import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import type { OwnedDir, OwnedDirSpec, OwnedRemoval } from '@olympus/memory-core/owned-dir';
import { describe, expect, fail, test, withTempDir } from '../../../testkit.ts';

const tag = 'CACHEDIR.TAG';
const signature = 'Signature: 8a477f597d28d172789f06886806bc55';
const owner = '@fixture/staging';
const payload = Buffer.from([0, 255, 13, 10, 128]);
const strangerText = 'made-up caller bytes that must never appear in an error';

function tagText(tagOwner = owner): string {
  return `${signature}\n# Created by ${tagOwner}\n`;
}

function writeTag(dir: string, contents: string | Buffer = tagText()): void {
  writeFileSync(join(dir, tag), contents, { flag: 'wx', mode: 0o600 });
}

function generatedName(prefix = 'piece'): string {
  return `${prefix}-${randomBytes(16).toString('hex')}`;
}

function makeDir(path: string): string {
  mkdirSync(path, { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

function taggedDir(path: string): string {
  makeDir(path);
  writeTag(path);
  return path;
}

function sorted(paths: readonly string[]): string[] {
  return [...paths].sort();
}

// Walk with lstat so a snapshot records a link itself. All its targets live in
// the same temporary fixture and are snapshotted at their independent paths.
function disk(path: string, omit?: string): unknown {
  const stat = lstatSync(path);
  const identity = { mode: stat.mode, uid: stat.uid, ino: stat.ino, dev: stat.dev };
  if (stat.isSymbolicLink()) return { ...identity, link: readlinkSync(path) };
  if (stat.isFile()) return { ...identity, bytes: readFileSync(path) };
  if (!stat.isDirectory()) return identity;
  const entries = sorted(readdirSync(path)).flatMap((name) => {
    const child = join(path, name);
    return child === omit ? [] : [[name, disk(child, omit)]];
  });
  return { ...identity, entries };
}

function assertMissing(path: string): void {
  expect(lstatSync(path, { throwIfNoEntry: false })).toBeUndefined();
}

type Code =
  | 'owned_dir_not_absolute'
  | 'owned_dir_parent_missing'
  | 'owned_dir_not_ours'
  | 'owned_dir_stranger'
  | 'owned_dir_moved'
  | 'owned_dir_leaf_not_ours'
  | 'owned_dir_leaf_stranger'
  | 'owned_dir_other_device';

function assertRefusal(root: string, code: Code, path: string, action: () => unknown): void {
  const before = disk(root);
  let thrown: unknown;
  try {
    action();
  } catch (error) {
    thrown = error;
  }
  expect(disk(root)).toEqual(before);
  if (!(thrown instanceof Error)) fail(`Expected ${code} for ${path}`);
  const error = thrown as Error & { code?: string; path?: string };
  if (error.code === undefined) {
    expect(error.message.split(/[\s:]/u, 1)[0]).toBe(code);
  } else {
    expect(error.code).toBe(code);
  }
  if (error.path === undefined) {
    expect(error.message).toContain(path);
  } else {
    expect(error.path).toBe(path);
  }
  expect(error.message).not.toContain(strangerText);
}

interface Fixture {
  root: string;
  spec: OwnedDirSpec;
  owned: string;
  file: string;
  folder: string;
  open: (spec?: OwnedDirSpec) => OwnedDir;
}

function fixtureTest(name: string, run: (fixture: Fixture) => void): void {
  test(name, async () => {
    // Defer resolution so the tests-first run records the missing export for each case.
    const { openOwnedDir } = await import('@olympus/memory-core/owned-dir');
    await withTempDir('owned-dir-test-', (temp) => {
      const root = realpathSync(temp);
      const parent = makeDir(join(root, 'given'));
      const file = join(parent, 'caller-file');
      const folder = makeDir(join(parent, 'caller-folder'));
      writeFileSync(file, strangerText);
      writeFileSync(join(folder, 'caller-child'), payload);
      symlinkSync(file, join(parent, 'caller-file-link'));
      symlinkSync(folder, join(parent, 'caller-folder-link'));
      const spec: OwnedDirSpec = { parent, name: 'work', owner };
      run({
        root,
        spec,
        owned: join(parent, spec.name),
        file,
        folder,
        open: (input = spec) => openOwnedDir(input),
      });
    });
  });
}

type Plant = (path: string, fixture: Fixture) => void;

const plantFile: Plant = (path) => {
  writeFileSync(path, strangerText);
};
const plantDir: Plant = (path) => {
  makeDir(path);
  writeFileSync(join(path, 'kept'), payload);
};
const linkFile: Plant = (path, { file }) => symlinkSync(file, path);
const linkDir: Plant = (path, { folder }) => symlinkSync(folder, path);

const strangerKinds: readonly (readonly [string, Plant])[] = [
  ['file', plantFile],
  ['directory', plantDir],
  ['file link', linkFile],
  ['directory link', linkDir],
];

describe('1. open checks the given parent', () => {
  fixtureTest('relative parent', ({ root, spec, open }) => {
    const parent = 'relative-fixture-parent';
    assertRefusal(root, 'owned_dir_not_absolute', parent, () => open({ ...spec, parent }));
  });

  fixtureTest('absent parent', ({ root, spec, open }) => {
    const parent = join(root, 'missing');
    assertRefusal(root, 'owned_dir_parent_missing', parent, () => open({ ...spec, parent }));
  });

  fixtureTest('file parent', ({ root, spec, file, open }) => {
    assertRefusal(root, 'owned_dir_parent_missing', file, () => open({ ...spec, parent: file }));
  });

  fixtureTest('symlink parent', ({ root, spec, open }) => {
    const parent = join(root, 'given-link');
    symlinkSync(spec.parent, parent);
    assertRefusal(root, 'owned_dir_parent_missing', parent, () => open({ ...spec, parent }));
  });
});

describe('2. open creates or adopts one owner-only directory', () => {
  fixtureTest('create, use both removal doors, and reopen without touching caller entries', (f) => {
    const before = disk(f.root);
    const names = readdirSync(f.spec.parent);
    const dir = f.open();
    expect(dir.path).toBe(f.owned);
    expect(lstatSync(dir.path).mode & 0o777).toBe(0o700);
    expect(lstatSync(dir.path).uid).toBe(lstatSync(f.file).uid);
    expect(disk(f.root, f.owned)).toEqual(before);

    const named = dir.makeLeaf('stage');
    const whole = dir.makeLeaf('scratch');
    writeFileSync(join(named, 'declared'), payload);
    writeFileSync(join(whole, 'unlisted'), payload);
    expect(disk(f.root, f.owned)).toEqual(before);
    dir.removeLeafFiles(named, ['declared']);
    expect(disk(f.root, f.owned)).toEqual(before);
    dir.removeLeafTree(whole);
    expect(disk(f.root, f.owned)).toEqual(before);

    const installed = disk(f.root);
    expect(f.open().leaves()).toEqual([]);
    expect(disk(f.root)).toEqual(installed);
    expect(sorted(readdirSync(f.spec.parent))).toEqual(sorted([...names, f.spec.name]));
  });

  const rejected: readonly (readonly [string, Plant])[] = [
    ['file at owned name', plantFile],
    [
      'link to another tagged directory',
      (path, { root }) => symlinkSync(taggedDir(join(root, 'elsewhere')), path),
    ],
    ['untagged owner directory with a caller file', plantDir],
    ['directory readable by another user', (path) => chmodSync(taggedDir(path), 0o744)],
  ];
  for (const [name, plant] of rejected) {
    fixtureTest(name, (f) => {
      plant(f.owned, f);
      assertRefusal(f.root, 'owned_dir_not_ours', f.owned, f.open);
    });
  }
});

describe('3. open checks the exact tag bytes', () => {
  fixtureTest('writes a regular tag with the cache signature and owner', ({ open }) => {
    const path = join(open().path, tag);
    expect(lstatSync(path).isFile()).toBe(true);
    expect(readFileSync(path)).toEqual(Buffer.from(tagText()));
  });

  const wrongTags = [
    ['other owner', tagText('@fixture/other')],
    ['extra bytes', `${tagText()}${strangerText}\n`],
  ] as const;
  for (const [name, contents] of wrongTags) {
    fixtureTest(name, ({ root, owned, open }) => {
      writeTag(makeDir(owned), contents);
      assertRefusal(root, 'owned_dir_not_ours', owned, open);
    });
  }

  fixtureTest('tag is a directory', ({ root, owned, open }) => {
    makeDir(join(makeDir(owned), tag));
    assertRefusal(root, 'owned_dir_not_ours', owned, open);
  });

  fixtureTest('tag is a link to exact tag bytes', ({ root, owned, open }) => {
    const elsewhere = taggedDir(join(root, 'elsewhere'));
    symlinkSync(join(elsewhere, tag), join(makeDir(owned), tag));
    assertRefusal(root, 'owned_dir_not_ours', owned, open);
  });
});

describe('4. makeLeaf and leaves require generated names and tags', () => {
  fixtureTest('both prefix bounds and independent names survive reopening', ({ open }) => {
    const dir = open();
    const prefixes = ['a', 'a0123456789bcdef', 'a'];
    const leaves = prefixes.map((prefix) => {
      const leaf = dir.makeLeaf(prefix);
      expect(basename(leaf)).toMatch(new RegExp(`^${prefix}-[a-f0-9]{32}$`, 'u'));
      expect(leaf).toBe(join(dir.path, basename(leaf)));
      expect(lstatSync(leaf).mode & 0o777).toBe(0o700);
      expect(readFileSync(join(leaf, tag), 'utf8')).toBe(tagText());
      return leaf;
    });
    expect(new Set(leaves).size).toBe(prefixes.length);
    expect(sorted(dir.leaves())).toEqual(sorted(leaves));
    expect(sorted(open().leaves())).toEqual(sorted(leaves));
  });

  for (const prefix of ['', 'Mixed', 'two-part', 'a0123456789bcdef0', '../caller-folder']) {
    fixtureTest(`makeLeaf rejects prefix ${JSON.stringify(prefix)} without changes`, (f) => {
      const dir = f.open();
      const before = disk(f.root);
      expect(() => dir.makeLeaf(prefix)).toThrow('owned_dir_leaf_not_ours');
      expect(disk(f.root)).toEqual(before);
    });
  }

  fixtureTest('open refuses a tagged directory with a non-generated name', (f) => {
    const path = taggedDir(join(f.open().path, 'manual-leaf'));
    assertRefusal(f.root, 'owned_dir_stranger', path, f.open);
  });

  fixtureTest('open refuses a generated name linking to a tagged directory', (f) => {
    const path = join(f.open().path, generatedName());
    symlinkSync(taggedDir(join(f.root, 'elsewhere')), path);
    assertRefusal(f.root, 'owned_dir_stranger', path, f.open);
  });

  fixtureTest('both removals refuse a tagged leaf outside the owned directory', (f) => {
    const dir = f.open();
    const outside = taggedDir(join(f.folder, generatedName()));
    writeFileSync(join(outside, 'declared'), payload);
    assertRefusal(f.root, 'owned_dir_leaf_not_ours', outside, () =>
      dir.removeLeafFiles(outside, ['declared']),
    );
    assertRefusal(f.root, 'owned_dir_leaf_not_ours', outside, () => dir.removeLeafTree(outside));
  });

  fixtureTest('both removals refuse a generated leaf whose tag disappeared', (f) => {
    const dir = f.open();
    const leaf = makeDir(join(dir.path, generatedName()));
    writeFileSync(join(leaf, 'declared'), payload);
    assertRefusal(f.root, 'owned_dir_leaf_not_ours', leaf, () =>
      dir.removeLeafFiles(leaf, ['declared']),
    );
    assertRefusal(f.root, 'owned_dir_leaf_not_ours', leaf, () => dir.removeLeafTree(leaf));
  });

  fixtureTest('both removals refuse a generated leaf replaced by a link', (f) => {
    const dir = f.open();
    const leaf = dir.makeLeaf('piece');
    const parked = join(f.root, basename(leaf));
    renameSync(leaf, parked);
    writeFileSync(join(parked, 'declared'), payload);
    symlinkSync(parked, leaf);
    assertRefusal(f.root, 'owned_dir_leaf_not_ours', leaf, () =>
      dir.removeLeafFiles(leaf, ['declared']),
    );
    assertRefusal(f.root, 'owned_dir_leaf_not_ours', leaf, () => dir.removeLeafTree(leaf));
  });
});

describe('5. reopen handles generated interruption states', () => {
  const fullTag = Buffer.from(tagText());
  const partialTag = fullTag.subarray(0, fullTag.length - 1);
  const interruptedTags = [
    ['before writing its tag', undefined],
    ['after creating a zero-byte tag', Buffer.alloc(0)],
    ['part way through writing its tag', partialTag],
  ] as const;

  for (const [stage, contents] of interruptedTags) {
    fixtureTest(`open finishes the fixed directory interrupted ${stage}`, (f) => {
      const before = disk(f.root);
      makeDir(f.owned);
      if (contents !== undefined) writeTag(f.owned, contents);
      const original = lstatSync(f.owned);

      const dir = f.open();
      expect(dir.path).toBe(f.owned);
      expect(lstatSync(f.owned).ino).toBe(original.ino);
      expect(readFileSync(join(f.owned, tag))).toEqual(fullTag);
      expect(readdirSync(f.owned)).toEqual([tag]);
      expect(disk(f.root, f.owned)).toEqual(before);
    });

    fixtureTest(`open removes a generated leaf interrupted ${stage}`, (f) => {
      const dir = f.open();
      const kept = dir.makeLeaf('keep');
      writeFileSync(join(kept, 'sentinel'), payload);
      const before = disk(f.root);
      const interrupted = makeDir(join(dir.path, generatedName()));
      if (contents !== undefined) writeTag(interrupted, contents);

      f.open();
      assertMissing(interrupted);
      expect(disk(f.root)).toEqual(before);
    });
  }

  fixtureTest('open refuses a fixed directory with a tag prefix and a caller file', (f) => {
    plantDir(f.owned, f);
    writeTag(f.owned, partialTag);
    assertRefusal(f.root, 'owned_dir_not_ours', f.owned, f.open);
  });

  fixtureTest('open refuses a generated leaf with a tag prefix and a caller file', (f) => {
    const leaf = join(f.open().path, generatedName());
    plantDir(leaf, f);
    writeTag(leaf, partialTag);
    assertRefusal(f.root, 'owned_dir_stranger', leaf, f.open);
  });

  for (const [name, plant] of strangerKinds) {
    fixtureTest(`open refuses a stranger ${name} before removing an empty orphan`, (f) => {
      f.open();
      makeDir(join(f.owned, generatedName('a')));
      const stranger = join(f.owned, 'z-stranger');
      plant(stranger, f);
      assertRefusal(f.root, 'owned_dir_stranger', stranger, f.open);
    });
  }

  fixtureTest('open refuses an empty directory with an ordinary name', (f) => {
    const stranger = makeDir(join(f.open().path, 'manual'));
    assertRefusal(f.root, 'owned_dir_stranger', stranger, f.open);
  });

  fixtureTest('open preserves a nonempty generated directory before its tag write', (f) => {
    const stranger = join(f.open().path, generatedName());
    plantDir(stranger, f);
    assertRefusal(f.root, 'owned_dir_stranger', stranger, f.open);
  });

  fixtureTest('open preserves a generated directory with a different owner tag', (f) => {
    const stranger = makeDir(join(f.open().path, generatedName()));
    writeTag(stranger, tagText('@fixture/other'));
    assertRefusal(f.root, 'owned_dir_stranger', stranger, f.open);
  });

  fixtureTest('open reaps an empty generated leaf after its tag is unlinked', (f) => {
    const dir = f.open();
    const kept = dir.makeLeaf('keep');
    writeFileSync(join(kept, 'sentinel'), payload);
    const expected = disk(f.root);
    const interruptedRemoval = dir.makeLeaf('used');
    unlinkSync(join(interruptedRemoval, tag));
    const reopened = f.open();
    expect(reopened.leaves()).toEqual([kept]);
    assertMissing(interruptedRemoval);
    expect(disk(f.root)).toEqual(expected);
  });

  for (const count of [2, 1, 0]) {
    fixtureTest(`reopen and resume by name with ${count} payload files still present`, (f) => {
      const dir = f.open();
      const expected = disk(f.root);
      const leaf = dir.makeLeaf('stage');
      const original = ['first', 'second'];
      for (const name of original) writeFileSync(join(leaf, name), payload);
      for (const name of original.slice(0, original.length - count)) unlinkSync(join(leaf, name));
      const interrupted = disk(f.root);
      const reopened = f.open();
      expect(reopened.leaves()).toEqual([leaf]);
      expect(disk(f.root)).toEqual(interrupted);
      reopened.removeLeafFiles(leaf, original.slice(original.length - count));
      expect(disk(f.root)).toEqual(expected);
    });
  }

  for (const state of ['populated', 'file-unlinked', 'child-removed'] as const) {
    fixtureTest(`reopen and resume whole leaf with ${state}`, (f) => {
      const dir = f.open();
      const expected = disk(f.root);
      const leaf = dir.makeLeaf('scratch');
      const child = makeDir(join(leaf, 'child'));
      const nested = join(child, 'nested-file');
      writeFileSync(nested, payload);
      symlinkSync(f.file, join(leaf, 'file-link'));
      if (state !== 'populated') unlinkSync(nested);
      if (state === 'child-removed') rmdirSync(child);
      const interrupted = disk(f.root);
      const reopened = f.open();
      expect(reopened.leaves()).toEqual([leaf]);
      expect(disk(f.root)).toEqual(interrupted);
      reopened.removeLeafTree(leaf);
      expect(disk(f.root)).toEqual(expected);
    });
  }
});

describe('6. removeLeafFiles checks every entry before unlinking', () => {
  for (const [name, plant] of strangerKinds) {
    fixtureTest(`undeclared ${name} leaves the declared file and tag intact`, (f) => {
      const dir = f.open();
      const leaf = dir.makeLeaf('stage');
      writeFileSync(join(leaf, 'a-declared'), payload);
      const stranger = join(leaf, 'z-stranger');
      plant(stranger, f);
      assertRefusal(f.root, 'owned_dir_leaf_stranger', stranger, () =>
        dir.removeLeafFiles(leaf, ['a-declared']),
      );
    });
  }

  const nonFiles: readonly (readonly [string, Plant])[] = [
    ['directory', plantDir],
    ['file link', linkFile],
    ['directory link', linkDir],
  ];
  for (const [name, plant] of nonFiles) {
    fixtureTest(`declared ${name} leaves the other declared file and tag intact`, (f) => {
      const dir = f.open();
      const leaf = dir.makeLeaf('stage');
      writeFileSync(join(leaf, 'a-declared'), payload);
      const stranger = join(leaf, 'z-declared');
      plant(stranger, f);
      assertRefusal(f.root, 'owned_dir_leaf_stranger', stranger, () =>
        dir.removeLeafFiles(leaf, ['a-declared', 'z-declared']),
      );
    });
  }
});

describe('7. removeLeafTree walks the leaf and never follows links', () => {
  fixtureTest('whole leaf with nested files, live links, a dangling link and a loop', (f) => {
    const dir = f.open();
    const expected = disk(f.root);
    const leaf = dir.makeLeaf('scratch');
    const child = makeDir(join(leaf, 'child'));
    writeFileSync(join(child, 'bytes'), payload);
    linkSync(f.file, join(child, 'hard-link'));
    symlinkSync(f.file, join(child, 'file-link'));
    symlinkSync(f.folder, join(child, 'directory-link'));
    symlinkSync(join(f.root, 'missing'), join(child, 'dangling'));
    symlinkSync(leaf, join(child, 'loop'));
    makeDir(join(child, 'empty'));
    dir.removeLeafTree(leaf);
    assertMissing(leaf);
    expect(disk(f.root)).toEqual(expected);
  });

  fixtureTest('reopen refuses a tagless whole leaf with payload still inside', (f) => {
    const leaf = f.open().makeLeaf('scratch');
    writeFileSync(join(leaf, 'still-here'), payload);
    symlinkSync(f.folder, join(leaf, 'directory-link'));
    unlinkSync(join(leaf, tag));
    assertRefusal(f.root, 'owned_dir_stranger', leaf, f.open);
  });
});

describe('8. every method re-verifies the owned directory', () => {
  const doors: readonly (readonly [string, (dir: OwnedDir, leaf: string) => unknown])[] = [
    ['verify', (dir) => dir.verify()],
    ['makeLeaf', (dir) => dir.makeLeaf('fresh')],
    ['leaves', (dir) => dir.leaves()],
    ['removeLeafFiles', (dir, leaf) => dir.removeLeafFiles(leaf, ['declared'])],
    ['removeLeafTree', (dir, leaf) => dir.removeLeafTree(leaf)],
  ];
  for (const [name, call] of doors) {
    fixtureTest(`${name} refuses an owned directory swapped for a link`, (f) => {
      const dir = f.open();
      const leaf = dir.makeLeaf('stage');
      const elsewhere = taggedDir(join(f.root, 'replacement'));
      const parked = join(f.root, 'parked');
      writeFileSync(join(leaf, 'declared'), payload);
      const decoy = taggedDir(join(elsewhere, basename(leaf)));
      writeFileSync(join(decoy, 'declared'), strangerText);
      renameSync(dir.path, parked);
      symlinkSync(elsewhere, dir.path);
      assertRefusal(f.root, 'owned_dir_moved', dir.path, () => call(dir, leaf));
    });
  }

  fixtureTest('verify refuses when the owner tag changes in place', (f) => {
    const dir = f.open();
    writeFileSync(join(dir.path, tag), tagText('@fixture/other'));
    assertRefusal(f.root, 'owned_dir_moved', dir.path, () => dir.verify());
  });
});

function assertReport(result: OwnedRemoval, expected: readonly string[]): void {
  expect(sorted(result.removed)).toEqual(sorted(expected));
  for (const path of result.removed) assertMissing(path);
}

function leafPaths(path: string): string[] {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) return [path];
  return [path, ...readdirSync(path).flatMap((name) => leafPaths(join(path, name)))];
}

function assertFailedRemoval(
  leaf: string,
  blocked: string,
  remove: () => OwnedRemoval,
): readonly string[] {
  const before = leafPaths(leaf);
  let thrown: unknown;
  try {
    remove();
  } catch (error) {
    thrown = error;
  }
  if (!(thrown instanceof Error)) fail('Expected removal to throw');
  const after = leafPaths(leaf);
  expect(after).toContain(blocked);
  const removed = (thrown as Error & Partial<OwnedRemoval>).removed;
  if (!Array.isArray(removed)) fail('Expected the error to carry its removed paths');
  expect(after.filter((path) => !before.includes(path))).toEqual([]);
  assertReport(
    { removed },
    before.filter((path) => !after.includes(path)),
  );
  return removed;
}

describe('9. removal throws on failure and reports completed work', () => {
  fixtureTest('whole-tree removal reports partial progress and can finish on retry', (f) => {
    const dir = f.open();
    const expected = disk(f.root);
    const leaf = dir.makeLeaf('scratch');
    writeFileSync(join(leaf, 'a-first'), payload);
    const blockedDir = makeDir(join(leaf, 'z-blocked'));
    const blockedFile = join(blockedDir, 'kept');
    writeFileSync(blockedFile, payload);
    writeFileSync(join(leaf, 'b-second'), payload);

    chmodSync(blockedDir, 0o500);
    try {
      const removed = assertFailedRemoval(leaf, blockedFile, () => dir.removeLeafTree(leaf));
      expect(removed.length).toBeGreaterThan(0);
      expect(readFileSync(blockedFile)).toEqual(payload);
    } finally {
      if (lstatSync(blockedDir, { throwIfNoEntry: false })) chmodSync(blockedDir, 0o700);
    }

    const remaining = leafPaths(leaf);
    assertReport(dir.removeLeafTree(leaf), remaining);
    expect(disk(f.root)).toEqual(expected);
  });

  fixtureTest('by-name removal reports failure and can finish on retry', (f) => {
    const dir = f.open();
    const expected = disk(f.root);
    const leaf = dir.makeLeaf('stage');
    const names = ['a-first', 'z-blocked'];
    const first = join(leaf, 'a-first');
    const blocked = join(leaf, 'z-blocked');
    writeFileSync(first, payload);
    writeFileSync(blocked, payload);

    // macOS can deny unlink for one regular file. A read-only parent is
    // the POSIX permission failure on the Linux runner.
    const protect = (enabled: boolean) => {
      if (process.platform === 'darwin') {
        execFileSync('/usr/bin/chflags', [enabled ? 'uchg' : 'nouchg', blocked]);
      } else {
        chmodSync(leaf, enabled ? 0o500 : 0o700);
      }
    };
    protect(true);
    try {
      const removed = assertFailedRemoval(leaf, blocked, () => dir.removeLeafFiles(leaf, names));
      expect(removed).toEqual(process.platform === 'darwin' ? [first] : []);
      expect(readFileSync(blocked)).toEqual(payload);
    } finally {
      if (lstatSync(blocked, { throwIfNoEntry: false })) protect(false);
    }

    const remaining = leafPaths(leaf);
    const remainingNames = names.filter((name) => remaining.includes(join(leaf, name)));
    assertReport(dir.removeLeafFiles(leaf, remainingNames), remaining);
    expect(disk(f.root)).toEqual(expected);
  });
});

describe('10. removal reports match disk paths and refusals report codes and paths', () => {
  fixtureTest('by-name report lists files, tag and empty leaf in removal order', (f) => {
    const dir = f.open();
    const expected = disk(f.root);
    const leaf = dir.makeLeaf('stage');
    const names = ['b-file', 'a-file'];
    const paths = names.map((name) => join(leaf, name));
    for (const path of paths) writeFileSync(path, payload);
    const result = dir.removeLeafFiles(leaf, names);
    assertReport(result, [...paths, join(leaf, tag), leaf]);
    expect(sorted(result.removed.slice(0, paths.length))).toEqual(sorted(paths));
    expect(result.removed.slice(paths.length)).toEqual([join(leaf, tag), leaf]);
    expect(disk(f.root)).toEqual(expected);
  });

  fixtureTest(
    'whole-tree report lists each disappeared path once, children before parents',
    (f) => {
      const dir = f.open();
      const expected = disk(f.root);
      const leaf = dir.makeLeaf('scratch');
      const child = makeDir(join(leaf, 'child'));
      const bytes = join(child, 'bytes');
      const link = join(child, 'link');
      const marker = join(leaf, tag);
      writeFileSync(bytes, payload);
      symlinkSync(f.folder, link);

      const result = dir.removeLeafTree(leaf);
      assertReport(result, [bytes, link, child, marker, leaf]);
      expect(result.removed.indexOf(bytes)).toBeLessThan(result.removed.indexOf(child));
      expect(result.removed.indexOf(link)).toBeLessThan(result.removed.indexOf(child));
      expect(result.removed.at(-1)).toBe(leaf);
      expect(disk(f.root)).toEqual(expected);
    },
  );
});
