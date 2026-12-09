import assert from 'node:assert/strict';
import { readFile, realpath, stat, utimes } from 'node:fs/promises';
import { beforeAll, test } from '../../../testkit.ts';
import * as schema from '../schema.ts';
import {
  cli,
  makeRunFixture,
  readArchivePapers,
  runProgram,
  withArchive,
  writeJson,
} from './run-fixture.ts';

const configInputFiles = [
  'token_file',
  'secure_token_file',
  'models_file',
  'transcript_file',
  'rss_log',
  'ceilings_file',
  'p10_result',
  'target_evidence',
] as const;
const otherConfigInputs = [
  'run_id',
  'engine_url',
  'archive_dir',
  'poll_max_attempts',
  'poll_interval_ms',
];
const outputFields = ['output_file', 'proxy_log'] as const;
const destinations = [
  ...configInputFiles,
  'run file',
  'asks',
  'manifest',
  'canaries',
  'unrelated file',
] as const;
const oldTime = new Date('2000-01-01T00:00:00Z');

async function snapshot(path: string) {
  return {
    bytes: await readFile(path),
    mtime: (await stat(path, { bigint: true })).mtimeNs,
  };
}

test('grader schema exports exactly the run-config fields the grader writes', () => {
  // A missing export must fail this assertion without preventing the CLI cases from running.
  const outputs = 'RUN_OUTPUT_FIELDS' in schema ? schema.RUN_OUTPUT_FIELDS : undefined;
  assert.deepEqual(
    Array.isArray(outputs) ? [...outputs].sort() : outputs,
    [...outputFields].sort(),
    'RUN_OUTPUT_FIELDS must contain exactly output_file and proxy_log',
  );
});

test('every run-config field is accounted for as an input or a tested output', () => {
  assert.deepEqual(
    [...configInputFiles, ...otherConfigInputs, ...outputFields].sort(),
    Object.keys(schema.schemaFromType('RunConfig').properties ?? {}).sort(),
  );
});

let papers: Awaited<ReturnType<typeof readArchivePapers>>;
beforeAll(async () => {
  papers = await withArchive(readArchivePapers);
});

for (const output of outputFields) {
  for (const destination of destinations) {
    const collision = `${output} onto ${destination}`;
    test(`grader CLI refuses ${collision} without changing any input`, async () => {
      const fixture = await makeRunFixture(papers);
      try {
        await fixture.selectAsks([fixture.askDoc.asks[0]!]);
        const runFile = fixture.path('run.json');
        const unrelated = fixture.path('existing.txt');
        const secureToken = fixture.path('secure-token');
        await Bun.write(secureToken, await readFile(fixture.config.token_file));
        await writeJson(fixture.evidenceFile, { targets: [] });
        await Bun.write(unrelated, 'unrelated fixture content\n');
        const config = { ...fixture.config, secure_token_file: secureToken };
        const paths: Record<string, string> = {
          ...Object.fromEntries(configInputFiles.map((field) => [field, config[field]])),
          'run file': runFile,
          asks: fixture.asksFile,
          manifest: fixture.manifestFile,
          canaries: fixture.canariesFile,
          'unrelated file': unrelated,
        };
        const path = paths[destination]!;
        await writeJson(runFile, { ...config, [output]: path });
        const canonicalPath = await realpath(path);
        const files = Object.values(paths);
        const before = await Promise.all(
          files.map(async (file) => {
            await utimes(file, oldTime, oldTime);
            return snapshot(file);
          }),
        );

        const result = await cli(runProgram, [runFile]);

        for (const [i, file] of files.entries()) {
          const after = await snapshot(file);
          assert.ok(
            after.bytes.equals(before[i]!.bytes),
            `${collision} changed the bytes of ${file}`,
          );
          assert.equal(after.mtime, before[i]!.mtime, `${collision} changed the mtime of ${file}`);
        }
        assert.notEqual(result.code, 0, collision);
        assert.ok(
          result.stderr.includes(path) || result.stderr.includes(canonicalPath),
          `${collision} must name ${path} in the error. Stderr: ${result.stderr}`,
        );
      } finally {
        await fixture.close();
      }
    });
  }
}
