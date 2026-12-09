import assert from 'node:assert/strict';
import { mkdir, readdir, symlink } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { beforeAll, test } from '../../../testkit.ts';
import { RUN_INPUT_PATH_FIELDS } from '../schema.ts';
import { diskTree } from './disk-tree.ts';
import {
  cli,
  externalTargets,
  handInExternalReceipts,
  makeRunFixture,
  readArchivePapers,
  runProgram,
  withArchive,
  writeJson,
} from './run-fixture.ts';

let papers: Awaited<ReturnType<typeof readArchivePapers>>;
beforeAll(async () => {
  papers = await withArchive(readArchivePapers);
});

type Fixture = Awaited<ReturnType<typeof makeRunFixture>>;

async function prepare(check: (fixture: Fixture) => Promise<void>) {
  const fixture = await makeRunFixture(papers);
  try {
    await fixture.selectAsks([fixture.askDoc.asks[0]!]);
    await handInExternalReceipts(fixture);
    await check(fixture);
  } finally {
    await fixture.close();
  }
}

async function refuseWithoutCreating(fixture: Fixture, runFile: string) {
  let engineRequests = 0;
  fixture.setBeforeEngine(async () => {
    engineRequests++;
  });
  const before = await diskTree(fixture.path('.'));
  const outcome = await cli(runProgram, [runFile]);
  assert.deepEqual(
    await diskTree(fixture.path('.')),
    before,
    'a rejected run changed its fixture tree',
  );
  assert.equal(outcome.code, 2, outcome.stderr);
  assert.equal(engineRequests, 0, 'a rejected run contacted the engine');
  return outcome;
}

test('Output isolation: the CLI accepts a fresh output_dir and creates only its two fixed files', () =>
  prepare(async (fixture) => {
    const result = await fixture.run();
    assert.ok(result.record, result.stderr);
    assert.deepEqual((await readdir(fixture.outputDir)).sort(), ['proxy.log', 'record.json']);
  }));

const inputs = [
  ...RUN_INPUT_PATH_FIELDS.map((field) => ({ field })),
  ...externalTargets.map(({ id }) => ({ receipt: id })),
];

for (const input of inputs) {
  const name = 'field' in input ? input.field : input.receipt;
  for (const present of [false, true]) {
    for (const linked of [false, true]) {
      for (const child of ['', 'record.json', 'proxy.log']) {
        const inputSuffix = child ? '/' + child : '';
        const caseName = `${name} at output_dir${inputSuffix}, ${linked ? 'linked parent' : 'direct'}, directory ${present ? 'present' : 'absent'}`;
        test('No input can be an output: ' + caseName, () =>
          prepare(async (fixture) => {
            const parent = fixture.path('output-parent');
            await mkdir(parent);
            const alias = fixture.path('linked-parent');
            if (linked) await symlink(parent, alias);
            const outputDir = join(parent, 'output');
            const inputPath = join(linked ? alias : parent, 'output', child);
            const actualInput = join(outputDir, child);
            if (present) await mkdir(outputDir);
            const config = { ...fixture.config, output_dir: outputDir };
            if ('field' in input) {
              const field = input.field;
              const original: unknown = Reflect.get(config, field);
              assert.equal(typeof original, 'string', 'fixture input for ' + field);
              if (typeof original !== 'string') throw new Error('missing fixture input: ' + field);
              if (present && field === 'archive_dir') {
                if (child) await mkdir(actualInput);
                for (const path of [fixture.asksFile, fixture.manifestFile, fixture.canariesFile]) {
                  await Bun.write(join(actualInput, relative(original, path)), Bun.file(path));
                }
              } else if (present && child) {
                await Bun.write(actualInput, Bun.file(original));
              }
              Object.assign(config, { [field]: inputPath });
            } else {
              const evidence = await Bun.file(fixture.evidenceFile).json();
              const row = evidence.targets.find(({ id }: { id: string }) => id === input.receipt);
              assert.ok(row, 'fixture receipt for ' + input.receipt);
              if (present && child) await Bun.write(actualInput, Bun.file(row.source_file));
              row.source_file = inputPath;
              await writeJson(fixture.evidenceFile, evidence);
            }
            const runFile = fixture.path('run.json');
            await writeJson(runFile, config);
            const outcome = await refuseWithoutCreating(fixture, runFile);
            // Refusing the old schema would make the exit-code assertion vacuous.
            assert.ok(
              !outcome.stderr.includes('document_invalid:runConfig'),
              'the CLI rejected output_dir at the run-file schema',
            );
          }),
        );
      }
    }
  }
}

for (const destination of [
  'file',
  'empty directory',
  'populated directory',
  'directory link',
  'dangling link',
  'run file',
  'token',
  'secure token',
  'models',
  'transcript',
  'RSS log',
  'ceilings',
  'P10',
  'target evidence',
  'asks',
  'manifest',
  'canaries',
] as const) {
  test('Nothing that exists is touched: output_dir at ' + destination, () =>
    prepare(async (fixture) => {
      const runFile = fixture.path('run.json');
      const secureToken = fixture.path('secure-token');
      await Bun.write(secureToken, Bun.file(fixture.config.token_file));
      const existing: Partial<Record<typeof destination, string>> = {
        'run file': runFile,
        token: fixture.config.token_file,
        'secure token': secureToken,
        models: fixture.modelFile,
        transcript: fixture.transcriptFile,
        'RSS log': fixture.rssFile,
        ceilings: fixture.ceilingsFile,
        P10: fixture.p10File,
        'target evidence': fixture.evidenceFile,
        asks: fixture.asksFile,
        manifest: fixture.manifestFile,
        canaries: fixture.canariesFile,
      };
      const path = existing[destination] ?? fixture.outputDir;
      if (destination === 'file') await Bun.write(path, 'made-up existing bytes\n');
      if (destination === 'empty directory' || destination === 'populated directory')
        await mkdir(path);
      if (destination === 'populated directory') {
        await Bun.write(join(path, 'record.json'), 'made-up record bytes\n');
        await Bun.write(join(path, 'proxy.log'), 'made-up log bytes\n');
        await Bun.write(join(path, 'other'), 'made-up unrelated bytes\n');
      }
      if (destination === 'directory link' || destination === 'dangling link') {
        const target = fixture.path('link-target');
        if (destination === 'directory link') {
          await mkdir(target);
          await Bun.write(join(target, 'untouched'), 'made-up linked bytes\n');
        }
        await symlink(target, path);
      }
      await writeJson(runFile, {
        ...fixture.config,
        secure_token_file: secureToken,
        output_dir: path,
      });
      const outcome = await refuseWithoutCreating(fixture, runFile);
      assert.ok(outcome.stderr.includes(path), outcome.stderr);
    }),
  );
}
