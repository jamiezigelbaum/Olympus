import { lstatSync } from 'node:fs';
import { chmod, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import { createExtractRunner } from '../src/index.ts';

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));

test('extract surfaces the owned-dir removal error when a ready reader leaves an unremovable leaf', async () => {
  await withTempDir('l9-scratch-cleanup-', async (temp) => {
    const work = await realpath(temp);
    const scratchRoot = join(work, 'scratch');
    const allowedRoot = join(work, 'inputs');
    await Promise.all([mkdir(scratchRoot), mkdir(allowedRoot)]);
    const input = join(allowedRoot, 'document.txt');
    const content = 'synthetic document content';
    await writeFile(input, content);
    const modulePath = join(work, 'reader.ts');
    await writeFile(
      modulePath,
      `
      import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
      import { join } from 'node:path';
      import { runReaderChildIfMain } from ${JSON.stringify(entry)};
      runReaderChildIfMain(import.meta.url, async (req, { scratchDir }) => {
        const text = await readFile(req.file_path, 'utf8');
        const locked = join(scratchDir, 'locked');
        await mkdir(locked);
        await writeFile(join(locked, 'decoded.txt'), text);
        await chmod(locked, 0o500);
        return { status: 'ready', text, partial: false };
      });
      `,
    );

    const runner = createExtractRunner({
      allowedRoot,
      scratchRoot,
      searchPath: (process.env.PATH ?? '').split(':').filter((path) => path.startsWith('/')),
      limits: DEFAULT_LIMITS,
      readers: [{ name: 'document', modulePath, supportedMimeTypes: ['text/plain'] }],
    });
    const owned = runner.doctor().scratchDir;
    const outcome = await runner
      .extract({
        item_id: 'scratch-cleanup',
        file_path: input,
        mime_type: 'text/plain',
        size_bytes: Buffer.byteLength(content),
      })
      .then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );

    const leaves = (await readdir(owned, { withFileTypes: true })).filter((dir) =>
      dir.isDirectory(),
    );
    const locked = leaves[0] && join(owned, leaves[0].name, 'locked');
    try {
      if (!locked)
        fail(`Expected the leaf left behind by the failed removal, got ${JSON.stringify(outcome)}`);
      expect(await readFile(join(locked, 'decoded.txt'), 'utf8')).toBe(content);
      if ('result' in outcome) fail(`Cleanup returned ${JSON.stringify(outcome.result)}`);
      if (!(outcome.error instanceof Error)) fail('Expected the owned-dir removal error');
      const error = outcome.error as Error & {
        readonly path?: string;
        readonly removed?: readonly string[];
      };
      expect(error.path ?? error.message).toContain(locked);
      if (!Array.isArray(error.removed)) fail('Removal error did not report progress');
      for (const removed of error.removed) {
        expect(lstatSync(removed, { throwIfNoEntry: false })).toBeUndefined();
      }
    } finally {
      if (locked) await chmod(locked, 0o700);
    }
  });
});
