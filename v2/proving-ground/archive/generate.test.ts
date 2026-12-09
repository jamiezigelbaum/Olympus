import assert from 'node:assert/strict';
import { chmod, mkdir, readdir, stat, symlink, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { test, withTempDir } from '../../testkit.ts';
import { generateTestArchiveCli } from '../grader/test/archive-fixture.ts';
import { diskTree } from '../grader/test/disk-tree.ts';

test('Rule 7: archive CLI refuses a pre-existing empty output directory', () =>
  withTempDir('olympus-lh-existing-output-', async (root) => {
    const output = join(root, 'archive');
    await mkdir(output);
    const oldTime = new Date('2000-01-01T00:00:00Z');
    await utimes(output, oldTime, oldTime);
    const before = await stat(output);

    const speechProgram = join(root, 'speech-program');
    await Bun.write(speechProgram, '#!/bin/sh\nexit 1\n');
    await chmod(speechProgram, 0o700);
    const result = generateTestArchiveCli(output, speechProgram);

    assert.notEqual(result.exitCode, 0);
    assert.ok(result.stderr.toString().includes(output), result.stderr.toString());
    assert.deepEqual(await readdir(output), []);
    const after = await stat(output);
    assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs]);
  }));

test('Rule 6: archive CLI refuses a missing output parent without creating ancestors', () =>
  withTempDir('olympus-lh-archive-parent-', async (root) => {
    const speechProgram = join(root, 'speech-program');
    await Bun.write(speechProgram, '#!/bin/sh\nexit 1\n');
    await chmod(speechProgram, 0o700);
    const output = join(root, 'missing-parent', 'nested', 'archive');
    const before = await readdir(root);

    const result = generateTestArchiveCli(output, speechProgram);

    assert.deepEqual(await readdir(root), before, 'archive CLI created a missing ancestor');
    assert.notEqual(result.exitCode, 0);
    assert.ok(result.stderr.toString().includes(output), result.stderr.toString());
  }));

for (const kind of ['file', 'populated directory', 'directory link', 'dangling link'] as const) {
  test('Rule 6: archive CLI refuses an existing output ' + kind, () =>
    withTempDir('olympus-lh-archive-existing-', async (root) => {
      const speechProgram = join(root, 'speech-program');
      await Bun.write(speechProgram, '#!/bin/sh\nexit 1\n');
      await chmod(speechProgram, 0o700);
      const output = join(root, 'archive');
      const target = join(root, 'other');
      if (kind === 'file') await Bun.write(output, 'made-up existing bytes\n');
      if (kind === 'populated directory' || kind === 'directory link') {
        const directory = kind === 'directory link' ? target : output;
        await mkdir(directory);
        await Bun.write(join(directory, 'owned-by-caller'), 'made-up existing bytes\n');
      }
      if (kind === 'directory link' || kind === 'dangling link') await symlink(target, output);
      const before = await diskTree(root);

      const result = generateTestArchiveCli(output, speechProgram);

      assert.notEqual(result.exitCode, 0);
      assert.ok(result.stderr.toString().includes(output), result.stderr.toString());
      assert.deepEqual(await diskTree(root), before);
    }),
  );
}

test('Rule 6: archive CLI generates into one fresh directory under an existing parent', () =>
  withTempDir('olympus-lh-archive-fresh-', async (root) => {
    const output = join(root, 'archive');

    const result = generateTestArchiveCli(output);

    assert.equal(result.exitCode, 0, result.stderr.toString());
    assert.deepEqual(await readdir(root), ['archive']);
    assert.ok(await Bun.file(join(output, 'manifest.json')).exists());
  }));
