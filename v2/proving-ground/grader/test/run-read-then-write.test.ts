import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { mkdir, readFile, readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from '../../../testkit.ts';
import { schemaFromType } from '../schema.ts';
import {
  cli,
  grader,
  handInExternalReceipts,
  makeRunFixture,
  readArchivePapers,
  runProgram,
  withArchive,
  writeJson,
} from './run-fixture.ts';

const papers = await withArchive(readArchivePapers);
const repo = resolve(grader, '../../..');
const preload = join(import.meta.dir, 'output-fs-preload.ts');
const oldOutputWire = !Object.hasOwn(schemaFromType('RunConfig').properties ?? {}, 'output_dir');

type Event = { operation: string; path: string; detail?: unknown };
function writingOpen({ operation, detail }: Event) {
  return (
    operation === 'open' &&
    (typeof detail === 'string'
      ? /[wax+]/.test(detail)
      : typeof detail === 'number' &&
        (detail & (constants.O_CREAT | constants.O_WRONLY | constants.O_RDWR)) !== 0)
  );
}

test('Reads end before writes begin: all CLI input opens, size scan and Git precede the first create', async () => {
  const fixture = await makeRunFixture(papers);
  try {
    await fixture.selectAsks([fixture.askDoc.asks[0]!]);
    const evidence = await handInExternalReceipts(fixture);
    const secureToken = fixture.path('secure-token');
    await Bun.write(secureToken, Bun.file(fixture.config.token_file));
    const runFile = fixture.path('run.json');
    const { output_dir, ...config } = { ...fixture.config, secure_token_file: secureToken };
    if (oldOutputWire) await mkdir(output_dir);
    await writeJson(
      runFile,
      oldOutputWire
        ? { ...config, output_file: fixture.outFile, proxy_log: fixture.logFile }
        : { ...config, output_dir },
    );

    const trace = fixture.path('trace.jsonl');
    const planFile = fixture.path('trace-plan.json');
    await writeJson(planFile, { allDisk: true, trace, watched: [], outputs: [] });
    const result = await cli('--preload', [preload, runProgram, runFile], {
      ...process.env,
      LH_FS_PLAN: planFile,
    });
    assert.ok(await Bun.file(fixture.outFile).json(), result.stderr);
    const events: Event[] = (await readFile(trace, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const firstCreate = events.findIndex(
      (event) =>
        event.operation === 'mkdir' || event.operation === 'write by path' || writingOpen(event),
    );
    assert.ok(firstCreate >= 0, 'trace never saw the CLI create an output');
    const reads = events.filter(
      (event) =>
        (event.operation === 'open' && !writingOpen(event)) ||
        ['read by path', 'read handle', 'path operation', 'scan', 'git'].includes(event.operation),
    );
    const protectedList = join(grader, 'protected-files.txt');
    const protectedPaths = (await readFile(protectedList, 'utf8'))
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
      .map((path) => join(repo, path));
    const scanSource = join(grader, 'grade.ts');
    assert.ok(
      !protectedPaths.includes(scanSource),
      'choose a source read specifically by the scan',
    );
    const expectedFiles = [
      ...new Set([
        runFile,
        fixture.asksFile,
        fixture.manifestFile,
        fixture.canariesFile,
        config.token_file,
        secureToken,
        config.models_file,
        config.transcript_file,
        config.rss_log,
        config.ceilings_file,
        config.p10_result,
        config.target_evidence,
        join(grader, 'targets.json'),
        protectedList,
        ...protectedPaths,
        join(repo, 'v2/packages/memory-core/src/limits.ts'),
        scanSource,
        ...evidence.targets.map(({ source_file }) => source_file),
      ]),
    ];
    const repeatedOrMissing = [];
    for (const path of expectedFiles) {
      const canonical = await realpath(path);
      const count = reads.filter(
        (event) =>
          ['open', 'read by path'].includes(event.operation) &&
          (event.path === path || event.path === canonical),
      ).length;
      if (count !== 1) repeatedOrMissing.push([path, count]);
    }
    assert.ok(
      reads.some(({ operation }) => operation === 'scan'),
      'package scan missing from the trace',
    );
    assert.equal(
      reads.filter(({ operation }) => operation === 'git').length,
      1,
      'Git lookup missing',
    );
    const late = reads.filter((event) => events.indexOf(event) > firstCreate);
    assert.deepEqual(
      {
        lateReads: late.length,
        lateOperations: [...new Set(late.map(({ operation }) => operation))],
        firstLateReads: late.slice(0, 8).map(({ operation, path }) => [operation, path]),
        repeatedOrMissing,
      },
      { lateReads: 0, lateOperations: [], firstLateReads: [], repeatedOrMissing: [] },
      'reads and Git must finish before the first create, and each input must open once',
    );
    assert.equal(
      events[firstCreate]!.operation,
      'mkdir',
      'the CLI must create its directory first',
    );
    assert.notEqual(
      (events[firstCreate]!.detail as { recursive?: boolean } | undefined)?.recursive,
      true,
    );
    assert.equal(events.filter(({ operation }) => operation === 'mkdir').length, 1);
    assert.deepEqual((await readdir(output_dir)).sort(), ['proxy.log', 'record.json']);
  } finally {
    await fixture.close();
  }
});
