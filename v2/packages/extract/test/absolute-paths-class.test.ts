import { spawnSync } from 'node:child_process';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { createExtractRunner } from '../src/index.ts';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));

for (const field of ['input', 'allowedRoot', 'scratchRoot', 'modulePath'] as const) {
  test(`extract refuses an existing relative ${field} path`, async () => {
    await withTempDir('l9-relative-', async (work) => {
      const paths = {
        allowedRoot: join(work, 'inputs'),
        scratchRoot: join(work, 'scratch'),
        modulePath: join(work, 'reader.ts'),
        input: join(work, 'inputs', 'document.txt'),
      };
      await mkdir(paths.allowedRoot);
      await mkdir(paths.scratchRoot);
      await writeFile(paths.input, 'synthetic relative path control');
      await writeFile(
        paths.modulePath,
        `
        import { runReaderChildIfMain } from ${JSON.stringify(entry)};
        runReaderChildIfMain(import.meta.url, () => ({
          status: 'ready', text: 'synthetic reader ran', partial: false,
        }));
      `,
      );
      const bytes = (await stat(paths.input)).size;
      const read = async (fixture: typeof paths) => {
        const { input, ...options } = fixture;
        return createExtractRunner({
          ...options,
          searchPath: [],
          limits: DEFAULT_LIMITS,
          readers: [
            {
              name: 'document',
              modulePath: options.modulePath,
              supportedMimeTypes: ['text/plain'],
            },
          ],
        }).extract({
          item_id: 'relative-path',
          file_path: input,
          mime_type: 'text/plain',
          size_bytes: bytes,
        });
      };
      const control = await read(paths);
      if (control.status !== 'ready')
        fail(`Absolute-path control failed: ${JSON.stringify(control)}`);

      let refused: boolean;
      try {
        const result = await read({ ...paths, [field]: relative(process.cwd(), paths[field]) });
        refused = result.status === 'failed';
      } catch {
        // The factory can reject invalid configuration before extract starts.
        refused = true;
      }
      expect(refused).toBe(true);
    });
  });
}

test('reader child refuses an existing relative entry path', async () => {
  await withTempDir('l9-relative-entry-', async (work) => {
    const scratchDir = join(work, 'scratch');
    await mkdir(scratchDir);
    const script = join(scratchDir, 'entry.ts');
    const marker = 'synthetic entry handler ran';
    await writeFile(
      script,
      `
      import { runReaderChildIfMain } from ${JSON.stringify(entry)};
      if (process.argv.includes('--relative-entry')) process.argv[1] = 'entry.ts';
      runReaderChildIfMain(import.meta.url, () => ({
        status: 'ready', text: ${JSON.stringify(marker)}, partial: false,
      }));
    `,
    );
    const run = (flags: string[]) =>
      spawnSync(process.execPath, [script, '--olympus-extract-child', ...flags], {
        cwd: scratchDir,
        input: JSON.stringify({ scratchDir, req: {} }),
        encoding: 'utf8',
      });
    const control = run([]);
    if (control.error || control.status !== 0) fail(control.error?.message ?? control.stderr);
    expect(control.stdout).toContain(marker);
    const relativeEntry = run(['--relative-entry']);
    if (relativeEntry.error) throw relativeEntry.error;
    expect(relativeEntry.stdout).not.toContain(marker);
  });
});
