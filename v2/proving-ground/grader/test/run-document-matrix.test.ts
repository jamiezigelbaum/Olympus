import assert from 'node:assert/strict';
import { copyFile, mkdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ENGINE_V1_ROUTES } from '../../../packages/olympus/src/engine/api-types.ts';
import { test } from '../../../testkit.ts';
import {
  cli,
  grader,
  evidenceReceipt,
  externalTargets,
  handInExternalReceipts,
  makeRunFixture,
  readArchivePapers,
  runProgram,
  transcriptFor,
  withArchive,
  writeJson,
  writeReceipt,
} from './run-fixture.ts';

const papers = await withArchive(readArchivePapers);
type Fixture = Awaited<ReturnType<typeof makeRunFixture>>;
type Mutants = Record<string, unknown>;
const withUnknown = <T extends object>(row: T) => ({ ...row, unexpected_field: true });
const refused = (code: number) => code === 1 || code === 2;

async function withControl(exercise: (fixture: Fixture) => Promise<void>) {
  const fixture = await makeRunFixture(papers);
  try {
    await fixture.selectAsks(fixture.askDoc.asks);
    await handInExternalReceipts(fixture);
    await exercise(fixture);
  } finally {
    await fixture.close();
  }
}

function runCase(fixture: Fixture, label: string, config = fixture.config) {
  return fixture.run([], { ...config, output_dir: fixture.path(label + '-output') });
}

test('Wall 1: the CLI refuses unknown fields, wrong types and duplicate IDs in run documents', () =>
  withControl(async (fixture) => {
    const control = await runCase(fixture, 'control');
    assert.equal(control.code, 0, control.stderr);
    const { askDoc, canaryDoc, manifest } = fixture;
    const ask = askDoc.asks.find(({ checks }) =>
      checks.some(
        (check) => 'expected' in check && Array.isArray(check.expected) && check.expected.length,
      ),
    )!;
    const duplicateExpected = {
      ...ask,
      checks: ask.checks.map((check) =>
        'expected' in check && Array.isArray(check.expected) && check.expected.length
          ? { ...check, expected: [...check.expected, check.expected[0]] }
          : check,
      ),
    };
    const transcript = transcriptFor(askDoc.asks);
    const models = await Bun.file(fixture.modelFile).json();
    const rss = await Bun.file(fixture.rssFile).json();
    const evidence = await Bun.file(fixture.evidenceFile).json();
    const files: [string, Mutants][] = [
      [
        fixture.asksFile,
        {
          'unknown ask field': { ...askDoc, asks: [withUnknown(ask)] },
          'string boolean': {
            ...askDoc,
            asks: [{ ...ask, filter: { ...ask.filter, from_me: 'false' } }],
          },
          'duplicate ask ID': { ...askDoc, asks: [ask, { ...ask, question: 'made-up duplicate' }] },
          'duplicate expected ID': { ...askDoc, asks: [duplicateExpected] },
        },
      ],
      [
        fixture.modelFile,
        {
          'unknown model class': withUnknown(models),
          'unknown listener field': { ...models, private: withUnknown(models.private) },
          'string listener port': {
            ...models,
            private: { ...models.private, listen_port: String(models.private.listen_port) },
          },
        },
      ],
      [
        fixture.manifestFile,
        {
          'unknown manifest field': withUnknown(manifest),
          'wrong item text type': {
            ...manifest,
            item_texts: { ...manifest.item_texts, 'made-up-item': false },
          },
        },
      ],
      [
        fixture.canariesFile,
        {
          'unknown canary field': { ...canaryDoc, canaries: [withUnknown(canaryDoc.canaries[0]!)] },
          'wrong canary type': {
            ...canaryDoc,
            canaries: [{ ...canaryDoc.canaries[0], token: false }],
          },
          'duplicate canary item ID': {
            ...canaryDoc,
            canaries: [
              ...canaryDoc.canaries,
              {
                ...canaryDoc.canaries[0],
                token: 'different-made-up-canary',
              },
            ],
          },
        },
      ],
      [
        fixture.transcriptFile,
        {
          'unknown transcript field': [withUnknown(transcript[0]!), ...transcript.slice(1)],
          'wrong tool call type': [{ ...transcript[0], tool_calls: false }, ...transcript.slice(1)],
          'duplicate turn ID': [...transcript, { ...transcript[0], tool_calls: ['olympus_read'] }],
        },
      ],
      [
        fixture.rssFile,
        {
          'unknown RSS sample field': [withUnknown(rss[0]), ...rss.slice(1)],
          'string RSS amount': [{ ...rss[0], rss_mb: String(rss[0].rss_mb) }, ...rss.slice(1)],
          'duplicate RSS timestamp': [...rss, { ...rss[0], rss_mb: rss[0].rss_mb + 1 }],
        },
      ],
      [
        fixture.ceilingsFile,
        {
          'wrong ceiling type': { 'v2/proving-ground': '6000' },
        },
      ],
      [
        fixture.p10File,
        {
          'unknown P10 field': withUnknown(fixture.p10),
          'wrong P10 test file type': { ...fixture.p10, test_file: false },
        },
      ],
      [
        fixture.evidenceFile,
        {
          'unknown evidence field': {
            targets: [withUnknown(evidence.targets[0]), ...evidence.targets.slice(1)],
          },
          'wrong evidence count type': {
            targets: [
              { ...evidence.targets[0], sample_count: false },
              ...evidence.targets.slice(1),
            ],
          },
          'duplicate target ID': {
            targets: [...evidence.targets, { ...evidence.targets[0], status: 'fail' }],
          },
        },
      ],
    ];
    const accepted: string[] = [];
    for (const [file, mutants] of files) {
      const original = await Bun.file(file).text();
      for (const [label, document] of Object.entries(mutants)) {
        await writeJson(file, document);
        const result = await runCase(fixture, label);
        // A wrong exit caused by a later grading failure does not prove schema refusal.
        if (!refused(result.code) || result.record !== null) accepted.push(label);
      }
      await Bun.write(file, original);
    }
    for (const [label, config] of Object.entries({
      'unknown run file field': withUnknown(fixture.config),
      'wrong engine URL type': { ...fixture.config, engine_url: false },
    })) {
      const result = await fixture.positional(config);
      if (!refused(result.code)) accepted.push(label);
    }
    assert.deepEqual(accepted, [], 'malformed documents that reached grading');
  }));

test('Wall 1: malformed requests at the stub cannot give the grader credit', () =>
  withControl(async (fixture) => {
    const ask = fixture.askDoc.asks.find(
      ({ expected_first_tool, follow_up, paginate }) =>
        expected_first_tool === 'olympus_read' && !follow_up && !paginate,
    )!;
    type RequestBody = { input: object; turn: object };
    const cases = {
      'unknown turn field': (body: RequestBody) => ({ ...body, turn: withUnknown(body.turn) }),
      'string owner flag': (body: RequestBody) => ({
        ...body,
        turn: { ...body.turn, sender_is_owner: 'false' },
      }),
      'duplicate request IDs': (body: RequestBody) => ({
        ...body,
        input: { ...body.input, item_ids: ['made-up-item', 'made-up-item'] },
      }),
    };
    const control = await runCase(fixture, 'control');
    assert.equal(control.code, 0, control.stderr);
    const accepted: string[] = [];
    for (const [label, change] of Object.entries(cases)) {
      const statuses: number[] = [];
      fixture.setInspectForward(async (path, body, send) => {
        if (path !== ENGINE_V1_ROUTES.verbRead || body.turn.session_id !== ask.id)
          return send(body);
        const response = await send(change(body));
        statuses.push(response.status);
        return response;
      });
      const result = await runCase(fixture, label);
      assert.ok(statuses.length > 0, label + ' never reached the stub');
      const row = result.record?.asks.results.find(({ id }) => id === ask.id);
      if (
        statuses.some((status) => status !== 400) ||
        !refused(result.code) ||
        (result.record !== null && row?.evidence !== 'fail')
      )
        accepted.push(label + ' (HTTP ' + statuses.join(',') + ', exit ' + result.code + ')');
    }
    assert.deepEqual(accepted, [], 'malformed requests that escaped refusal');
  }));

test('Wall 1: a recorded milestone rejects unknown fields, wrong types and duplicate IDs', () =>
  withControl(async (fixture) => {
    const control = await runCase(fixture, 'control');
    assert.equal(control.code, 0, control.stderr);
    const record = control.record!;
    // run.ts only writes records. Start its production reader and validator in a
    // separate process so each on-disk mutant takes the same validation path.
    const driver = fixture.path('validate-record.ts');
    await Bun.write(
      driver,
      `
      import { loadDocument } from ${JSON.stringify(join(grader, 'schema.ts'))};
      import { validateMilestoneRecord } from ${JSON.stringify(join(grader, 'record.ts'))};
      try {
        const record = loadDocument(process.argv[2], 'record');
        process.exit(validateMilestoneRecord(record, { repoRoot: process.argv[3] }).exitCode);
      } catch (error) {
        console.error(error);
        process.exit(1);
      }
    `,
    );
    const root = fixture.path('record-checkout');
    for (const relative of Object.keys(record.protected_file_checksums)) {
      const file = join(root, relative);
      await mkdir(dirname(file), { recursive: true });
      await copyFile(join(grader, '../../..', relative), file);
    }
    const savedFile = join(fixture.path('control-output'), 'record.json');
    const check = () => cli(driver, [savedFile, root]);
    const readControl = await check();
    assert.equal(readControl.code, 0, readControl.stderr);
    const mutants = {
      'unknown record field': withUnknown(record),
      'wrong threshold type': {
        ...record,
        package_lines: { ...record.package_lines, threshold_lines: '400' },
      },
      'duplicate target ID': {
        ...record,
        targets: [...record.targets, { ...record.targets[0], name: 'made-up duplicate' }],
      },
      'duplicate ask ID': {
        ...record,
        asks: {
          ...record.asks,
          results: record.asks.results.map((ask, index) =>
            index === 1 ? { ...ask, id: record.asks.results[0]!.id } : ask,
          ),
        },
      },
    };
    const accepted: string[] = [];
    for (const [label, document] of Object.entries(mutants)) {
      await writeJson(savedFile, document);
      if (!refused((await check()).code)) accepted.push(label);
    }
    assert.deepEqual(accepted, [], 'malformed records accepted by the reader');
  }));

test('Wall 1: the CLI refuses malformed engine replies and gives the ask no credit', () =>
  withControl(async (fixture) => {
    const ask = fixture.askDoc.asks.find(
      ({ expected_first_tool, follow_up, paginate }) =>
        expected_first_tool === 'olympus_search' && !follow_up && !paginate,
    )!;
    const original = fixture.replies[ask.id]!;
    const hits = original.body.hits as { item_id: string; score: number }[];
    assert.ok(hits.length > 0);
    const control = await runCase(fixture, 'control');
    assert.equal(control.code, 0, control.stderr);
    const accepted: string[] = [];
    for (const [label, body] of Object.entries({
      'unknown reply field': withUnknown(original.body),
      'wrong hits type': { ...original.body, hits: false },
      'duplicate hit ID': { ...original.body, hits: [...hits, { ...hits[0], score: 0 }] },
    })) {
      fixture.replies[ask.id] = { ...original, body };
      const result = await runCase(fixture, label);
      if (
        !refused(result.code) ||
        result.record?.asks.results.find(({ id }) => id === ask.id)?.evidence !== 'fail'
      ) {
        accepted.push(label);
      }
    }
    assert.deepEqual(accepted, [], 'malformed replies that escaped refusal');
  }));

test('Wall 1: malformed checksummed receipt documents cannot supply samples', () =>
  withControl(async (fixture) => {
    const control = await runCase(fixture, 'control');
    assert.equal(control.code, 0, control.stderr);
    const { targets } = await Bun.file(fixture.evidenceFile).json();
    const accepted: string[] = [];
    for (const id of ['P5', 'P13']) {
      const spec = externalTargets.find((row) => row.id === id)!;
      const receipt = evidenceReceipt(fixture, spec);
      const mutants = {
        'unknown receipt field': withUnknown(receipt),
        'wrong receipt type': { ...receipt, samples: receipt.samples.map(() => false) },
        ...(id === 'P13'
          ? {
              'duplicate sample timestamp': {
                ...receipt,
                samples: [...receipt.samples, receipt.samples[0]],
              },
            }
          : {}),
      };
      for (const [label, document] of Object.entries(mutants)) {
        const receiptRow = await writeReceipt(fixture, spec, document);
        await writeJson(fixture.evidenceFile, {
          targets: [...targets.filter((row: { id: string }) => row.id !== id), receiptRow],
        });
        const result = await runCase(fixture, id + ' ' + label);
        const row = result.record?.targets.find((target) => target.id === id);
        if (result.code !== 2 || row?.measured !== null || row.sample_count !== 0) {
          accepted.push(id + ' ' + label);
        }
      }
    }
    assert.deepEqual(accepted, [], 'malformed receipts that supplied samples');
  }));

test('Wall 1: the CLI refuses unknown fields, wrong types and duplicate IDs in targets.json', () =>
  withControl(async (fixture) => {
    const targetsPath = join(grader, 'targets.json');
    const original = await Bun.file(targetsPath).json();
    const substitute = fixture.path('made-up-targets.json');
    const planFile = fixture.path('targets-plan.json');
    const trace = fixture.path('targets-trace.jsonl');
    const preload = join(import.meta.dir, 'output-fs-preload.ts');
    await writeJson(planFile, {
      trace,
      watched: [targetsPath],
      outputs: [],
      inputSubstitutions: { [targetsPath]: substitute },
    });
    for (const [label, document] of Object.entries({
      control: original,
      'unknown target field': [withUnknown(original[0]), ...original.slice(1)],
      'wrong sample count type': [{ ...original[0], min_samples: false }, ...original.slice(1)],
      'duplicate target ID': [...original, { ...original[0], name: 'made-up duplicate' }],
    })) {
      const outputDir = fixture.path(label);
      const runFile = fixture.path('targets-run.json');
      await writeJson(runFile, { ...fixture.config, output_dir: outputDir });
      await writeJson(substitute, document);
      await Bun.write(trace, '');
      const outcome = await cli('--preload', [preload, runProgram, runFile], {
        ...process.env,
        LH_FS_PLAN: planFile,
      });
      assert.ok(
        (await Bun.file(trace).text()).includes(targetsPath),
        'the CLI did not read targets.json',
      );
      if (label === 'control') {
        assert.equal(outcome.code, 0, outcome.stderr);
      } else {
        assert.ok(refused(outcome.code), label + ' escaped the targets schema');
        assert.equal(await Bun.file(join(outputDir, 'record.json')).exists(), false, label);
        assert.match(outcome.stderr, /targetsTable|targets[.]json/, outcome.stderr);
      }
    }
  }));

test('Wall 1: the CLI verdict refuses malformed candidates taken from a saved record', () =>
  withControl(async (fixture) => {
    const original = await runCase(fixture, 'original');
    assert.equal(original.code, 0, original.stderr);
    const record = original.record!;
    const savedFile = fixture.path('saved-record.json');
    const runFile = fixture.path('replay-run.json');
    const planFile = fixture.path('record-plan.json');
    const appliedFile = fixture.path('record-applied');
    const preload = join(import.meta.dir, 'record-candidate-preload.ts');
    // There is no saved-record CLI input. Replay real on-disk bytes at the
    // existing candidate seam while run.ts owns validation, exit and output.
    await writeJson(planFile, { savedFile, appliedFile });
    const mutants = {
      control: record,
      'unknown record field': withUnknown(record),
      'wrong threshold type': {
        ...record,
        package_lines: { ...record.package_lines, threshold_lines: '400' },
      },
      'duplicate target ID': { ...record, targets: [...record.targets, record.targets[0]] },
      'duplicate ask ID': {
        ...record,
        asks: { ...record.asks, results: [...record.asks.results, record.asks.results[0]] },
      },
    };
    for (const [label, document] of Object.entries(mutants)) {
      const outputDir = fixture.path('replay-' + label);
      await writeJson(runFile, { ...fixture.config, output_dir: outputDir });
      await writeJson(savedFile, document);
      const result = await cli('--preload', [preload, runProgram, runFile], {
        ...process.env,
        LH_RECORD_PLAN: planFile,
      });
      assert.equal(await Bun.file(appliedFile).exists(), true, result.stderr);
      await unlink(appliedFile);
      const output = Bun.file(join(outputDir, 'record.json'));
      const saved = (await output.exists()) ? await output.json() : null;
      if (label === 'control') {
        assert.equal(result.code, 0, result.stderr);
        assert.equal(saved?.verdict, 'pass', result.stderr);
      } else {
        assert.ok(refused(result.code), label + ' escaped the CLI verdict');
        assert.notEqual(saved?.verdict, 'pass', label);
      }
    }
  }));
