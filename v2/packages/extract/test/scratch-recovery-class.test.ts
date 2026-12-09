import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, watch } from 'node:fs';
import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { makeMultiPagePdf } from '../../../proving-ground/archive/formats.ts';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import { taggedWav } from './fixtures/media-boundary.ts';
import { untaggedPng } from './fixtures/decoded-media.ts';
import { type CrashCase, crashReceipt, crashRunner } from './fixtures/scratch-crash.ts';

const worker = fileURLToPath(new URL('./fixtures/scratch-crash.ts', import.meta.url));
const readerEntry = fileURLToPath(new URL('../src/index.ts', import.meta.url));

const inputs = [
  {
    kind: 'audio',
    mime: 'audio/wav',
    make: (marker: string) => Buffer.concat([taggedWav(1), Buffer.from(marker)]),
    steps: ['decode', 'encode'],
  },
  {
    kind: 'image',
    mime: 'image/png',
    make: (marker: string) => Buffer.concat([untaggedPng(0), Buffer.from(marker)]),
    steps: ['decode', 'encode'],
  },
  {
    kind: 'document',
    mime: 'application/pdf',
    make: (marker: string) => makeMultiPagePdf([[marker]]),
    steps: ['read'],
  },
];

function waitForReceipt(scratch: string, signal: AbortSignal): Promise<number> {
  const receiptPath = join(scratch, crashReceipt);
  return new Promise<number>((resolve, reject) => {
    signal.throwIfAborted();
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    const watcher = watch(scratch, { signal }, check);
    watcher.on('error', reject);
    watcher.once('close', () => signal.removeEventListener('abort', stop));
    check();

    function check() {
      try {
        const receipt = readFileSync(receiptPath, 'utf8');
        resolve((JSON.parse(receipt) as { pid: number }).pid);
        watcher.close();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        reject(error);
        watcher.close();
      }
    }
  });
}

async function markerFiles(root: string, marker: string): Promise<string[]> {
  const matches: string[] = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    if ((await readFile(path)).includes(marker)) matches.push(relative(root, path));
  }
  return matches;
}

for (const fixture of inputs) {
  for (const [index, stage] of fixture.steps.entries()) {
    test(`scratch recovery after killing the ${fixture.kind} ${stage} child and its runner`, async () => {
      await withTempDir('l9-scratch-recovery-', async (temp) => {
        const work = await realpath(temp);
        const allowedRoot = join(work, 'inputs');
        const scratchRoot = join(work, 'extract-scratch');
        const oldTemp = join(work, 'system-temp');
        await Promise.all([allowedRoot, scratchRoot, oldTemp].map((path) => mkdir(path)));
        const marker = `synthetic-${fixture.kind}-${stage}-scratch-content`;
        const bytes = fixture.make(marker);
        const spec: CrashCase = {
          input: join(allowedRoot, fixture.kind),
          mime: fixture.mime,
          bytes: bytes.length,
          allowedRoot,
          scratchRoot,
          modulePath: join(work, 'document-reader.ts'),
          step: index + 1,
          marker,
        };
        await writeFile(spec.input, bytes);
        await writeFile(
          spec.modulePath,
          `
          import { readFile } from 'node:fs/promises';
          import { runReaderChildIfMain } from ${JSON.stringify(readerEntry)};
          runReaderChildIfMain(import.meta.url, async (req) => ({
            status: 'ready', partial: false, text: await readFile(req.file_path, 'utf8'),
          }));
        `,
        );
        const canary = join(scratchRoot, 'neighbor.bin');
        const canaryBytes = Buffer.from([0, 255, 13, 10]); // number-ok: binary canary bytes
        await writeFile(canary, canaryBytes);
        const owner = fork(worker, [JSON.stringify(spec)], {
          execPath: process.execPath,
          cwd: work,
          env: { ...process.env, TMPDIR: oldTemp },
          stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        });
        const exited = once(owner, 'exit');
        const signal = AbortSignal.timeout(DEFAULT_LIMITS.EXTRACT_CHILD_STALL_MS);
        let scratch: string;
        let childPid: number | undefined;
        try {
          const message = await Promise.race([
            once(owner, 'message', { signal }).then(([message]) => message as { scratch?: string }),
            exited.then(() => fail('Runner exited before the selected child step')),
          ]);
          if (!message.scratch) fail(`Selected step did not run: ${JSON.stringify(message)}`);
          scratch = message.scratch;
          childPid = await waitForReceipt(scratch, signal);
          expect(await readFile(join(scratch, 'prepared.bin'), 'utf8')).toBe(marker);
        } finally {
          // Stop the runner first so it cannot execute its normal finally cleanup.
          owner.kill('SIGKILL');
          await exited;
          // Bubblewrap kills its namespace when the runner dies. Its receipt PID is local to that namespace.
          if (process.platform === 'darwin' && childPid !== undefined) {
            process.kill(childPid, 'SIGKILL');
          }
        }

        crashRunner(spec);
        expect(await readFile(canary)).toEqual(canaryBytes);
        expect(await markerFiles(scratchRoot, marker)).toEqual([]);
        expect(await markerFiles(oldTemp, marker)).toEqual([]);
        // The per-run leaf belongs underneath the runner's tagged directory.
        const leaf = relative(scratchRoot, scratch).split(sep);
        expect(leaf[0]).not.toBe('..');
        expect(leaf.length).toBe(2);
      });
    });
  }
}
