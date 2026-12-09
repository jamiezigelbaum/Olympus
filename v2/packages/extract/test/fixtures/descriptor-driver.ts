import assert from 'node:assert/strict';
import { fstatSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { createExtractRunner } from '../../src/index.ts';
import { type Descriptor, describeDescriptor } from './descriptor-reader.ts';

const [work, mode] = process.argv.slice(2);
assert(work && (mode === 'baseline' || mode === 'planted'), 'Expected work directory and mode');

const planted: Descriptor[] = [];
if (mode === 'planted') {
  const file = fstatSync(7, { bigint: true });
  const directory = fstatSync(8, { bigint: true });
  const pipe = fstatSync(9, { bigint: true });
  assert(
    file.isFile() && directory.isDirectory() && pipe.isFIFO(),
    'Unexpected planted descriptor kinds',
  );
  for (const [info, name] of [
    [file, 'canary.bin'],
    [directory, 'directory'],
  ] as const) {
    const expected = statSync(join(work, name), { bigint: true });
    assert(info.dev === expected.dev && info.ino === expected.ino, `Wrong descriptor for ${name}`);
  }
  planted.push(
    describeDescriptor(7, file),
    describeDescriptor(8, directory),
    describeDescriptor(9, pipe),
  );
}

const allowedRoot = join(work, 'inputs');
const scratchRoot = join(work, 'scratch');
const modulePath = fileURLToPath(new URL('./descriptor-reader.ts', import.meta.url));
const filePath = join(allowedRoot, 'probe.txt');
const runner = createExtractRunner({
  allowedRoot,
  scratchRoot,
  searchPath: (process.env.PATH ?? '').split(':').filter((path) => path.startsWith('/')),
  limits: DEFAULT_LIMITS,
  readers: [{ name: 'descriptor-table', modulePath, supportedMimeTypes: ['text/plain'] }],
});
const result = await runner.extract({
  item_id: 'descriptor-table',
  file_path: filePath,
  mime_type: 'text/plain',
  size_bytes: statSync(filePath).size,
});
if (result.status !== 'ready') {
  throw new Error(
    `Descriptor inventory did not run: ${JSON.stringify(result)}; ${JSON.stringify(runner.doctor().sandbox)}`,
  );
}
console.log(JSON.stringify({ planted, child: JSON.parse(result.text) }));
