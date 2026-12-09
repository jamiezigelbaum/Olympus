import { mkdir, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import { createExtractRunner } from '../src/index.ts';

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));

test('extract child cannot read a canary on a descriptor held open by its parent', async () => {
  await withTempDir('l9-descriptor-', async (work) => {
    const allowedRoot = join(work, 'inputs');
    const scratchRoot = join(work, 'scratch');
    const modulePath = join(work, 'reader.ts');
    const input = join(allowedRoot, 'descriptor.json');
    const canary = join(work, 'canary.bin');
    await mkdir(allowedRoot);
    await mkdir(scratchRoot);
    await writeFile(canary, 'synthetic descriptor canary');
    await writeFile(
      modulePath,
      `
      import { fstatSync, readSync } from 'node:fs';
      import { open, readFile } from 'node:fs/promises';
      import { runReaderChildIfMain } from ${JSON.stringify(entry)};
      runReaderChildIfMain(import.meta.url, async (req) => {
        const { fd, dev, ino } = JSON.parse(await readFile(req.file_path, 'utf8'));
        let canaryReadable = false;
        try {
          const info = fstatSync(fd);
          // Bun can reuse the number for an unrelated runtime descriptor.
          if (info.dev === dev && info.ino === ino) {
            canaryReadable = readSync(fd, Buffer.alloc(1), 0, 1, 0) > 0;
          }
        } catch (error) {
          if (!['EBADF', 'EACCES', 'EPERM'].includes(error.code)) throw error;
        }
        let descriptorDirectoryReadable = false;
        if (process.platform === 'darwin') {
          try {
            const directory = await open('/dev/fd', 'r');
            await directory.close();
            descriptorDirectoryReadable = true;
          } catch (error) {
            if (!['EACCES', 'EPERM', 'ENOENT'].includes(error.code)) throw error;
          }
        }
        return {
          status: 'ready',
          partial: false,
          text: JSON.stringify({ canaryReadable, descriptorDirectoryReadable }),
        };
      });
    `,
    );
    const parentHandle = await open(canary, 'r');
    try {
      const { dev, ino } = await parentHandle.stat();
      const request = JSON.stringify({ fd: parentHandle.fd, dev, ino });
      await writeFile(input, request);
      const paths = { scratchRoot, allowedRoot, searchPath: [] as readonly string[] };
      const runner = createExtractRunner({
        ...paths,
        limits: DEFAULT_LIMITS,
        readers: [{ name: 'descriptor', modulePath, supportedMimeTypes: ['application/json'] }],
      });
      const result = await runner.extract({
        item_id: 'descriptor',
        file_path: input,
        mime_type: 'application/json',
        size_bytes: request.length,
      });
      if (result.status !== 'ready')
        fail(`Descriptor probe did not run: ${JSON.stringify(result)}`);
      const report = JSON.parse(result.text);
      expect(report.canaryReadable).toBe(false);
      expect(report.descriptorDirectoryReadable).toBe(false);
    } finally {
      await parentHandle.close();
    }
  });
});
