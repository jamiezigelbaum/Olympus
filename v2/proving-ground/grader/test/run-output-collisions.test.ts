import assert from 'node:assert/strict';
import { readFile, realpath, stat, utimes } from 'node:fs/promises';
import { test } from '../../../testkit.ts';
import { RUN_OUTPUT_FIELDS, schemaFromType } from '../schema.ts';
import {
  cli,
  makeRunFixture,
  readArchivePapers,
  rssSamples,
  runProgram,
  withArchive,
  writeJson,
} from './run-fixture.ts';

const configInputFiles = [
  'token_file',
  'secure_token_file',
  'models_file',
  'transcript_file',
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
const oldTime = new Date('2000-01-01T00:00:00Z');

async function snapshot(path: string) {
  return {
    bytes: await readFile(path),
    mtime: (await stat(path, { bigint: true })).mtimeNs,
  };
}

test('grader CLI refuses every output collision without changing any input', async () => {
  const outputs: readonly string[] = RUN_OUTPUT_FIELDS;
  assert.ok(outputs.includes('output_file'));
  assert.ok(outputs.includes('proxy_log'));
  assert.ok(outputs.includes('rss_log'));
  assert.deepEqual(
    [...configInputFiles, ...otherConfigInputs, ...outputs].sort(),
    Object.keys(schemaFromType('RunConfig').properties ?? {}).sort(),
    'every run-config field must be accounted for as an input or a tested output',
  );

  const papers = await withArchive(readArchivePapers);
  const destinations = [
    ...configInputFiles,
    'run file',
    'asks',
    'manifest',
    'canaries',
    'unrelated file',
  ] as const;

  for (const output of outputs) {
    for (const destination of destinations) {
      const fixture = await makeRunFixture(papers);
      try {
        await fixture.selectAsks([fixture.askDoc.asks[0]!]);
        const runFile = fixture.path('run.json');
        const unrelated = fixture.path('existing.json');
        const secureToken = fixture.path('secure-token');
        await Bun.write(secureToken, await readFile(fixture.config.token_file));
        await writeJson(fixture.evidenceFile, { targets: [] });
        await writeJson(unrelated, rssSamples());
        const config = { ...fixture.config, secure_token_file: secureToken };
        const paths = {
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
        // The current fixture also supplies RSS samples before the run starts.
        if (await Bun.file(fixture.rssFile).exists()) files.push(fixture.rssFile);
        const before = await Promise.all(
          files.map(async (file) => {
            await utimes(file, oldTime, oldTime);
            return snapshot(file);
          }),
        );

        const result = await cli(runProgram, [runFile]);

        const collision = `${output} onto ${destination}`;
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
    }
  }
});
