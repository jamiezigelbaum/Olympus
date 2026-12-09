import assert from 'node:assert/strict';
import { chmod, mkdir, readdir, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { test, withTempDir } from '../../testkit.ts';
import { generateTestArchiveCli } from '../grader/test/archive-fixture.ts';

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
