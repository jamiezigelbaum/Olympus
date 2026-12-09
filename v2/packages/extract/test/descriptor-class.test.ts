import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import type { Descriptor } from './fixtures/descriptor-reader.ts';

const driver = fileURLToPath(new URL('./fixtures/descriptor-driver.ts', import.meta.url));

interface DescriptorReport {
  highestFd: number;
  planted: Descriptor[];
  child: Descriptor[];
}

function runDriver(work: string, plantDescriptors: boolean): DescriptorReport {
  const script = plantDescriptors
    ? `
      exec 7<"$1" 8<"$2"
      shift 2
      # Keep the read end of a real pipe on fd 9, with no background process to reap.
      printf probe | (
        exec 9<&0 </dev/null
        exec "$@"
      )
    `
    : 'exec "$@" </dev/null';
  const plantedPaths = plantDescriptors ? [join(work, 'canary.bin'), join(work, 'directory')] : [];
  const mode = plantDescriptors ? 'planted' : 'baseline';
  const result = spawnSync(
    '/bin/sh',
    ['-ec', script, 'descriptor-probe', ...plantedPaths, process.execPath, driver, work, mode],
    { encoding: 'utf8' },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    fail(
      `Descriptor driver (${mode}) exited with ${result.status ?? result.signal}: ${result.stderr}`,
    );
  }
  return JSON.parse(result.stdout) as DescriptorReport;
}

test('wall 1(a) extract child drops planted descriptors and keeps the same descriptor table', async () => {
  await withTempDir('l9-descriptor-', async (work) => {
    await mkdir(join(work, 'inputs'));
    await mkdir(join(work, 'scratch'));
    await mkdir(join(work, 'directory'));
    await writeFile(join(work, 'canary.bin'), 'Synthetic descriptor canary.');
    await writeFile(join(work, 'inputs', 'probe.txt'), 'Synthetic descriptor probe.');

    const baseline = runDriver(work, false);
    const { highestFd, planted, child } = runDriver(work, true);
    expect(highestFd).toBeGreaterThanOrEqual(9); // number-ok: highest planted fd
    const inherited = planted.filter((parent) =>
      child.some(
        ({ fd, dev, ino }) => fd === parent.fd && dev === parent.dev && ino === parent.ino,
      ),
    );
    expect(inherited).toEqual([]);

    const numbersAndKinds = (table: Descriptor[]) => table.map(({ fd, kind }) => ({ fd, kind }));
    expect(numbersAndKinds(child)).toEqual(numbersAndKinds(baseline.child));
  });
});
