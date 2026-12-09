import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, withTempDir } from '../../../testkit.ts';

test('scratch startup clears owned run and probe leaves and preserves populated tagless leaves', async () => {
  await withTempDir('l9-owned-scratch-', async (temp) => {
    const parent = join(await realpath(temp), 'extract-scratch');
    await mkdir(parent);

    const { openOwnedDir } = await import('@olympus/memory-core/owned-dir');
    const spec = { parent, name: 'olympus-extract-scratch', owner: '@olympus/extract' };
    const scratch = openOwnedDir(spec);
    const run = scratch.makeLeaf('run');
    const probe = scratch.makeLeaf('probe');
    await writeFile(join(run, 'run.bin'), 'synthetic run content');
    await writeFile(join(probe, 'probe.bin'), 'synthetic probe content');

    const orphan = join(scratch.path, 'run-00000000000000000000000000000000');
    await mkdir(orphan);
    const reopened = openOwnedDir(spec);
    expect([...reopened.leaves()].sort()).toEqual([run, probe].sort());
    for (const leaf of reopened.leaves()) reopened.removeLeafTree(leaf);
    expect(await readdir(scratch.path)).toEqual(['CACHEDIR.TAG']);

    await mkdir(orphan);
    const callerFile = join(orphan, 'caller.bin');
    const bytes = 'synthetic caller content';
    await writeFile(callerFile, bytes);
    expect(() => openOwnedDir(spec)).toThrow(orphan);
    expect(await readFile(callerFile, 'utf8')).toBe(bytes);
  });
});
