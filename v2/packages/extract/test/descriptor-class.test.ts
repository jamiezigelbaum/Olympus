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

// Skip unless Linux: /proc/self/fd enumerates descriptors without relying on a /dev/fd sandbox grant.
if (process.platform === 'linux') {
  test('wall 1(a) extract child has exactly three open pipes', async () => {
    await withTempDir('l9-descriptor-table-', async (temp) => {
      const allowedRoot = join(temp, 'inputs');
      const scratchRoot = join(temp, 'scratch');
      const modulePath = join(temp, 'reader.ts');
      const input = join(allowedRoot, 'probe.txt');
      const content = 'Synthetic descriptor probe.';
      await Promise.all([mkdir(allowedRoot), mkdir(scratchRoot)]);
      await writeFile(input, content);
      await writeFile(
        modulePath,
        `
        import { fstatSync, readdirSync } from 'node:fs';
        import { runReaderChildIfMain } from ${JSON.stringify(entry)};
        runReaderChildIfMain(import.meta.url, async () => {
          const descriptors = [];
          // readdirSync closes its own directory descriptor before returning.
          for (const name of readdirSync('/proc/self/fd')) {
            const fd = Number(name);
            try {
              fstatSync(fd);
            } catch (error) {
              if (error.code === 'EBADF') continue;
              throw error;
            }
            descriptors.push(fd);
          }
          descriptors.sort((a, b) => a - b);
          return { status: 'ready', partial: false, text: JSON.stringify(descriptors) };
        });
        `,
      );
      const runner = createExtractRunner({
        allowedRoot,
        scratchRoot,
        searchPath: (process.env.PATH ?? '').split(':').filter((path) => path.startsWith('/')),
        limits: DEFAULT_LIMITS,
        readers: [{ name: 'descriptor-table', modulePath, supportedMimeTypes: ['text/plain'] }],
      });
      const result = await runner.extract({
        item_id: 'descriptor-table',
        file_path: input,
        mime_type: 'text/plain',
        size_bytes: Buffer.byteLength(content),
      });
      if (result.status !== 'ready')
        fail(`Descriptor inventory did not run: ${JSON.stringify(result)}`);
      expect(JSON.parse(result.text)).toEqual([0, 1, 2]);
    });
  });
}

// Skip unless macOS: there is no /proc/self/fd, so the reader probes descriptor numbers directly.
if (process.platform === 'darwin') {
  test('wall 1(a) macOS extract child inherits only standard descriptors', async () => {
    await withTempDir('l9-macos-descriptor-table-', async (temp) => {
      const allowedRoot = join(temp, 'inputs');
      const scratchRoot = join(temp, 'scratch');
      const modulePath = join(temp, 'reader.ts');
      const input = join(allowedRoot, 'probe.txt');
      const canary = join(temp, 'canary.bin');
      const content = 'Synthetic descriptor probe.';
      const descriptorCeiling = 1024; // number-ok: probe every descriptor from 0 through 1023
      await Promise.all([mkdir(allowedRoot), mkdir(scratchRoot)]);
      await writeFile(input, content);
      await writeFile(canary, 'synthetic descriptor canary');
      await writeFile(
        modulePath,
        `
        import { fstatSync } from 'node:fs';
        import { runReaderChildIfMain } from ${JSON.stringify(entry)};
        runReaderChildIfMain(import.meta.url, async () => {
          const descriptors = [];
          for (let fd = 0; fd < ${descriptorCeiling}; fd++) {
            try {
              const info = fstatSync(fd, { bigint: true });
              // Darwin reports the anonymous kqueue's mode as FIFO.
              const anonymousKqueue =
                info.mode === 0o010000n && info.dev === 0n && info.ino === 0n;
              descriptors.push({
                fd,
                dev: String(info.dev),
                ino: String(info.ino),
                forbiddenKind:
                  info.isFile() || info.isDirectory() || info.isSocket() ||
                  (info.isFIFO() && !anonymousKqueue),
              });
            } catch (error) {
              if (error.code === 'EBADF') continue;
              throw error;
            }
          }
          return { status: 'ready', partial: false, text: JSON.stringify(descriptors) };
        });
        `,
      );
      const runner = createExtractRunner({
        allowedRoot,
        scratchRoot,
        searchPath: (process.env.PATH ?? '').split(':').filter((path) => path.startsWith('/')),
        limits: DEFAULT_LIMITS,
        readers: [{ name: 'descriptor-table', modulePath, supportedMimeTypes: ['text/plain'] }],
      });
      const parentHandle = await open(canary, 'r');
      try {
        expect(parentHandle.fd).toBeGreaterThan(2);
        expect(parentHandle.fd).toBeLessThan(descriptorCeiling);
        const canaryInfo = await parentHandle.stat({ bigint: true });
        const result = await runner.extract({
          item_id: 'descriptor-table',
          file_path: input,
          mime_type: 'text/plain',
          size_bytes: Buffer.byteLength(content),
        });
        if (result.status !== 'ready')
          fail(`Descriptor inventory did not run: ${JSON.stringify(result)}`);
        const descriptors: { fd: number; dev: string; ino: string; forbiddenKind: boolean }[] =
          JSON.parse(result.text);
        const standardDescriptors = descriptors.filter(({ fd }) => fd <= 2);
        expect(standardDescriptors.map(({ fd }) => fd)).toEqual([0, 1, 2]);
        for (const { fd, dev, ino, forbiddenKind } of descriptors) {
          if (dev === String(canaryInfo.dev) && ino === String(canaryInfo.ino)) {
            fail(`Child fd ${fd} matches the parent's open canary`);
          }
          if (fd <= 2) continue;
          const standardMatch = standardDescriptors.find(
            (standard) => standard.dev === dev && standard.ino === ino,
          );
          if (standardMatch) fail(`Child fd ${fd} duplicates standard fd ${standardMatch.fd}`);
          if (forbiddenKind)
            fail(`Unexpected file, directory, socket, pipe or FIFO on child fd ${fd}`);
        }
      } finally {
        await parentHandle.close();
      }
    });
  });
}
