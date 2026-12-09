import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from '../../../testkit.ts';
import type { MilestoneRecord } from '../record.ts';
import { schemaFromType } from '../schema.ts';
import { diskTree } from './disk-tree.ts';
import {
  cli,
  handInExternalReceipts,
  makeRunFixture,
  readArchivePapers,
  runProgram,
  withArchive,
  writeJson,
} from './run-fixture.ts';

const papers = await withArchive(readArchivePapers);
// Replay the old destination strings only while that wire format exists.
// Once replaced, exercise the same relationship through output_dir.
const oldOutputWire = !Object.hasOwn(schemaFromType('RunConfig').properties ?? {}, 'output_dir');
type Fixture = Awaited<ReturnType<typeof makeRunFixture>>;
const exists = async (path: string) =>
  !!(await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  }));

async function withFixture(check: (fixture: Fixture) => Promise<void>) {
  const fixture = await makeRunFixture(papers);
  try {
    const ask = fixture.askDoc.asks.find(
      ({ expected_first_tool, follow_up, paginate }) =>
        expected_first_tool === 'olympus_list' && !follow_up && !paginate,
    )!;
    // Disk behavior does not need all four timing targets or replayed model calls.
    await fixture.selectAsks([ask]);
    await handInExternalReceipts(fixture);
    await check(fixture);
  } finally {
    await fixture.close();
  }
}

function wire(fixture: Fixture, outputDir: string, record: string, log: string) {
  const { output_dir: _, ...config } = fixture.config;
  return oldOutputWire
    ? { ...config, output_file: record, proxy_log: log }
    : { ...config, output_dir: outputDir };
}

for (const field of ['secure_token_file', 'target_evidence'] as const) {
  test('Audit: an absent ' + field + ' cannot be created by the run', () =>
    withFixture(async (fixture) => {
      const shared = oldOutputWire ? fixture.path('absent-input') : fixture.outFile;
      const alias = fixture.path('linked-parent');
      if (field === 'target_evidence') await symlink(fixture.path('.'), alias);
      const input =
        field === 'target_evidence'
          ? join(alias, oldOutputWire ? 'absent-input' : 'output/record.json')
          : shared;
      const runFile = fixture.path('run.json');
      await writeJson(runFile, {
        ...wire(fixture, fixture.outputDir, shared, fixture.path('audit.log')),
        [field]: input,
      });
      const before = await diskTree(fixture.path('.'));
      const result = await cli(runProgram, [runFile]);
      assert.equal(await exists(shared), false, 'the grader created its own ' + field);
      assert.deepEqual(await diskTree(fixture.path('.')), before);
      assert.equal(result.code, 2, result.stderr);
    }),
  );
}

test('Audit: an output inside a measured package creates no TypeScript and cannot change the measured lines', () =>
  withFixture(async (fixture) => {
    const scratch = await mkdtemp(join(import.meta.dir, 'audit-measured-'));
    try {
      const run = async (name: string) => {
        const output = join(scratch, name);
        const record = oldOutputWire ? fixture.path(name + '.json') : join(output, 'record.json');
        const log = oldOutputWire ? join(scratch, name + '.ts') : join(output, 'proxy.log');
        const result = await fixture.positional(wire(fixture, output, record, log));
        assert.equal(result.code, 2, result.stderr);
        const saved = (await Bun.file(record).json()) as MilestoneRecord | null;
        assert.ok(saved?.package_lines, result.stderr);
        return saved.package_lines;
      };
      const first = await run('first');
      const second = await run('second');
      const sourceFiles = (await readdir(scratch, { recursive: true })).filter((name) =>
        name.endsWith('.ts'),
      );
      assert.deepEqual({ sourceFiles, second }, { sourceFiles: [], second: first });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }));

for (const location of ['accounts/made-up/originals', 'media-cache']) {
  test('Audit: output near synthetic ' + location + ' stays inside a fresh directory', () =>
    withFixture(async (fixture) => {
      const parent = fixture.path(location);
      await mkdir(parent, { recursive: true });
      const original = join(parent, 'existing-data');
      await Bun.write(original, 'made-up existing bytes\n');
      const output = join(parent, 'fresh-output');
      const before = await diskTree(original);
      let requests = 0;
      fixture.setBeforeEngine(async () => {
        requests++;
      });
      const record = oldOutputWire
        ? join(parent, 'arbitrary-record.json')
        : join(output, 'record.json');
      const result = await fixture.positional(
        wire(fixture, output, record, join(parent, 'arbitrary-proxy.log')),
      );
      assert.deepEqual(await diskTree(original), before);
      assert.equal(result.code, 2, result.stderr);
      if (!(await exists(record))) {
        assert.equal(requests, 0, result.stderr);
        assert.deepEqual(await readdir(parent), ['existing-data']);
      } else {
        assert.ok(await Bun.file(record).json(), result.stderr);
        assert.deepEqual((await readdir(parent)).sort(), ['existing-data', 'fresh-output']);
        assert.deepEqual((await readdir(output)).sort(), ['proxy.log', 'record.json']);
      }
    }),
  );
}
