import assert from 'node:assert/strict';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from '../../../testkit.ts';
import { MILESTONE_TARGETS, type MilestoneRecord } from '../record.ts';
import type { RecordMutation } from './record-candidate-preload.ts';
import {
  handInExternalReceipts,
  makeRunFixture,
  readArchivePapers,
  runProgram,
  withArchive,
  writeJson,
} from './run-fixture.ts';

const papers = await withArchive(readArchivePapers);
const preload = join(import.meta.dir, 'record-candidate-preload.ts');
const tools = ['olympus_list', 'olympus_read', 'olympus_search', 'olympus_answer'] as const;

async function runCandidate(mutation?: RecordMutation) {
  const fixture = await makeRunFixture(papers);
  try {
    await fixture.selectAsks(
      tools.map(
        (tool) =>
          fixture.askDoc.asks.find(
            (ask) => !ask.follow_up && !ask.paginate && ask.expected_first_tool === tool,
          )!,
      ),
    );
    await handInExternalReceipts(fixture);
    const runFile = fixture.path('run.json');
    const appliedFile = fixture.path('mutation-applied');
    const planFile = fixture.path('mutation.json');
    async function run(
      outputDir: string,
      plan?: { mutation: RecordMutation } | { savedFile: string },
    ) {
      await writeJson(runFile, { ...fixture.config, output_dir: outputDir });
      const marker = outputDir === fixture.outputDir ? appliedFile : fixture.path('replay-applied');
      if (plan) await writeJson(planFile, { ...plan, appliedFile: marker });
      const child = Bun.spawn(
        [process.execPath, ...(plan ? ['--preload', preload] : []), runProgram, runFile],
        { env: { ...process.env, LH_RECORD_PLAN: planFile }, stdout: 'pipe', stderr: 'pipe' },
      );
      const [exit, stderr] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
        new Response(child.stdout).text(),
      ]);
      assert.equal(child.signalCode, null, stderr);
      if (plan) assert.equal(await Bun.file(marker).exists(), true, stderr);
      const output = Bun.file(join(outputDir, 'record.json'));
      const record = (await output.exists())
        ? ((await output.json()) as MilestoneRecord | null)
        : null;
      return { exit, record, stderr };
    }

    if (mutation?.kind === 'changed byte') {
      // The CLI seals its ceilings file on both runs. Whitespace lets us change
      // its bytes while preserving the run configuration it parses.
      const file = fixture.ceilingsFile;
      const original = '{}\n';
      await Bun.write(file, original);
      const source = {
        source_file: file,
        sha256: new Bun.CryptoHasher('sha256').update(original).digest('hex'),
      };
      const saved = await run(fixture.outputDir, { mutation: { ...mutation, source } });
      assert.equal(saved.exit, 0, saved.stderr);
      assert.equal(saved.record?.verdict, 'pass');
      const handle = await open(file, 'r+');
      try {
        assert.equal((await handle.write(' ', original.indexOf('\n'), 'utf8')).bytesWritten, 1);
      } finally {
        await handle.close();
      }
      const checked = await run(fixture.path('replay-output'), { savedFile: fixture.outFile });
      assert.equal(
        checked.exit,
        2,
        `the CLI accepted the changed bytes of ${file}\n${checked.stderr}`,
      );
      const row = checked.record?.targets.find(({ id }) => id === mutation.target);
      assert.equal(row?.source_file, file);
      assert.equal(row?.sha256, source.sha256);
      return checked;
    }

    if (
      mutation?.kind === 'missing file' ||
      mutation?.kind === 'changed byte in unsealed evidence'
    ) {
      const file = fixture.path('made-up-evidence.json');
      const original = '{"sample":1}\n';
      if (mutation.kind === 'changed byte in unsealed evidence') {
        await Bun.write(file, original);
        const handle = await open(file, 'r+');
        try {
          assert.equal((await handle.write('2', original.indexOf('1'), 'utf8')).bytesWritten, 1);
        } finally {
          await handle.close();
        }
      }
      mutation = {
        ...mutation,
        source: {
          source_file: file,
          sha256: new Bun.CryptoHasher('sha256').update(original).digest('hex'),
        },
      };
    }
    return await run(fixture.outputDir, mutation ? { mutation } : undefined);
  } finally {
    await fixture.close();
  }
}

let control: ReturnType<typeof runCandidate> | undefined;
const untouched = () => (control ??= runCandidate());

test('Walls 1 and 4: the untouched CLI saves a passing record with the complete target table', async () => {
  const { exit, record, stderr } = await untouched();
  assert.equal(exit, 0, stderr || JSON.stringify(record?.must_hold));
  assert.equal(record?.verdict, 'pass');
  assert.deepEqual(
    record?.targets.map(({ id }) => id).sort(),
    MILESTONE_TARGETS.map(({ id }) => id).sort(),
  );
});

async function refuse(mutation: RecordMutation) {
  assert.equal((await untouched()).exit, 0, 'unmutated CLI control');
  const { exit, record, stderr } = await runCandidate(mutation);
  assert.ok(
    exit === 1 || exit === 2,
    'the CLI accepted ' + JSON.stringify(mutation) + '\n' + stderr,
  );
  assert.notEqual(record?.verdict, 'pass', 'the saved record claimed a pass');
  if ('target' in mutation) {
    assert.ok(record, 'the CLI did not save its target verdict: ' + stderr);
    assert.equal(record.verdict, exit === 1 ? 'fail' : 'incomplete');
  }
}

for (const kind of [
  'unknown field',
  'wrong type',
  'duplicate target ID',
  'duplicate ask ID',
] as const) {
  test('Wall 1: the CLI cannot save a passing record with ' + kind, () => refuse({ kind }));
}

for (const spec of MILESTONE_TARGETS) {
  const target = spec.id;
  for (const kind of [
    'missing row',
    'failed row',
    'unmeasured row',
    'missing file',
    'changed byte',
    'below samples',
  ] as const) {
    test('Wall 4: the CLI refuses ' + target + ' with ' + kind, () =>
      refuse({ target, kind, minimum: spec.min_samples }),
    );
  }
  if (target === 'P5') {
    // This proves the CLI refuses a changed input outside the sealed set.
    test('Wall 4: the CLI refuses P5 with a changed byte in unsealed evidence', () =>
      refuse({ target, kind: 'changed byte in unsealed evidence' }));
  }
  if (spec.min_window_sec !== undefined) {
    test('Wall 4: the CLI refuses ' + target + ' below its minimum window', () =>
      refuse({ target, kind: 'below window', minimum: spec.min_window_sec }),
    );
  }
}
