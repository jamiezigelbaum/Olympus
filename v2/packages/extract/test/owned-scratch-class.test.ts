import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { createExtractRunner } from '../src/index.ts';

const modulePath = fileURLToPath(new URL('./fixtures/readers.ts', import.meta.url));
const tagName = 'CACHEDIR.TAG';
const generatedName = 'run-00000000000000000000000000000000';
const uuidName = 'run-00000000-0000-0000-0000-000000000000';
const callerBytes = Buffer.from('00ff0d0a', 'hex');

async function startupFixture(temp: string) {
  const work = await realpath(temp);
  const allowedRoot = join(work, 'inputs');
  const scratchRoot = join(work, 'scratch');
  await Promise.all([mkdir(allowedRoot), mkdir(scratchRoot)]);
  const input = join(allowedRoot, 'source.txt');
  const content = 'Synthetic scratch startup document.';
  await writeFile(input, content);
  const create = () =>
    createExtractRunner({
      allowedRoot,
      scratchRoot,
      searchPath: (process.env.PATH ?? '').split(':').filter((path) => path.startsWith('/')),
      limits: DEFAULT_LIMITS,
      readers: [
        {
          name: 'document',
          modulePath,
          exportName: 'goodReader',
          supportedMimeTypes: ['text/plain'],
        },
      ],
    });
  const scratch = create().doctor().scratchDir;
  const request = {
    item_id: 'scratch-startup',
    file_path: input,
    mime_type: 'text/plain',
    size_bytes: Buffer.byteLength(content),
  };
  return { create, scratch, request, content };
}

test('extract startup clears tagged run and probe leaves and an empty untagged generated leaf', async () => {
  await withTempDir('l9-owned-scratch-', async (temp) => {
    const { create, scratch, request, content } = await startupFixture(temp);
    const tag = await readFile(join(scratch, tagName));
    for (const name of [
      'run-11111111111111111111111111111111',
      'probe-22222222222222222222222222222222',
    ]) {
      const leaf = join(scratch, name);
      await mkdir(leaf, { mode: 0o700 });
      await writeFile(join(leaf, tagName), tag);
      await writeFile(join(leaf, 'staged.bin'), callerBytes);
    }
    await mkdir(join(scratch, generatedName), { mode: 0o700 });

    const runner = create();
    expect(await readdir(scratch)).toEqual([tagName]);
    const result = await runner.extract(request);
    if (result.status !== 'ready') throw new Error(JSON.stringify(result));
    expect(result.text).toBe(content);
    expect(await readdir(scratch)).toEqual([tagName]);
    expect(await readFile(join(scratch, tagName))).toEqual(tag);
  });
});

for (const { description, name, populated } of [
  { description: 'an empty UUID-shaped leaf', name: uuidName, populated: false },
  { description: 'a populated UUID-shaped leaf', name: uuidName, populated: true },
  { description: 'a populated untagged generated leaf', name: generatedName, populated: true },
]) {
  test(`extract startup refuses and preserves ${description}`, async () => {
    await withTempDir('l9-owned-scratch-refusal-', async (temp) => {
      const { create, scratch } = await startupFixture(temp);
      const tag = await readFile(join(scratch, tagName));
      const leaf = join(scratch, name);
      const staged = join(leaf, 'staged.bin');
      await mkdir(leaf, { mode: 0o700 });
      if (populated) await writeFile(staged, callerBytes);

      expect(create).toThrow(leaf);
      expect((await readdir(scratch)).sort()).toEqual([tagName, name].sort());
      expect(await readFile(join(scratch, tagName))).toEqual(tag);
      expect(await readdir(leaf)).toEqual(populated ? ['staged.bin'] : []);
      if (populated) expect(await readFile(staged)).toEqual(callerBytes);
    });
  });
}
