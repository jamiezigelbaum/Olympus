import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openOwnedDir } from '../../../packages/memory-core/src/owned-dir.ts';
import { expect, test, withTempDir } from '../../../testkit.ts';

const tag = 'CACHEDIR.TAG';
const spec = (parent: string, name: string) => ({ parent, name, owner: 'made-up L7 fixture' });

for (const state of ['empty', 'tag prefix'] as const) {
  test(`(a) the spine finishes a fixed make interrupted with ${state}`, async () => {
    await withTempDir('l7-owned-fixed-', async (parent) => {
      const expected = await readFile(join(openOwnedDir(spec(parent, 'example')).path, tag));
      const target = join(parent, 'spool');
      await mkdir(target, { mode: 0o700 });
      if (state === 'tag prefix') {
        await writeFile(join(target, tag), expected.subarray(0, 12), { mode: 0o600 });
      }
      const reopened = openOwnedDir(spec(parent, 'spool'));
      reopened.verify();
      expect(await readFile(join(reopened.path, tag))).toEqual(expected);
    });
  });
}

test('(a) the spine reaps a generated leaf interrupted during tag creation', async () => {
  await withTempDir('l7-owned-generated-', async (parent) => {
    const owned = openOwnedDir(spec(parent, 'spool'));
    const intact = owned.makeLeaf('batch');
    const interrupted = owned.makeLeaf('batch');
    const expected = await readFile(join(intact, tag));
    await writeFile(join(interrupted, tag), expected.subarray(0, 12));
    const reopened = openOwnedDir(spec(parent, 'spool'));
    expect(reopened.leaves()).toEqual([intact]);
    expect(await readdir(reopened.path)).toHaveLength(2);
  });
});
