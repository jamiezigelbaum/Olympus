import assert from 'node:assert/strict';
import { lstat, readFile, readdir, readlink, realpath } from 'node:fs/promises';
import { linkSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENGINE_V1_ROUTES } from '../../../packages/olympus/src/engine/api-types.ts';
import { test } from '../../../testkit.ts';
import { MILESTONE_TARGETS, type MilestoneRecord } from '../record.ts';
import {
  grader,
  handInExternalReceipts,
  makeRunFixture,
  readArchivePapers,
  runProgram,
  withArchive,
  writeJson,
} from './run-fixture.ts';

type PathChange = 'rename and replace' | 'symlink' | 'remove';
const unrelated = 'made-up unrelated file\n';

function changeOutput(
  output: string,
  original: string,
  other: string,
  change: PathChange,
): boolean {
  // Retain a name for the unlinked inode so its bytes can be checked after exit.
  let present = true;
  try {
    if (change === 'remove') {
      linkSync(output, original);
      unlinkSync(output);
    } else {
      renameSync(output, original);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    present = false;
  }
  if (change === 'rename and replace') writeFileSync(output, unrelated, { flag: 'wx' });
  if (change === 'symlink') symlinkSync(other, output);
  return present;
}

const papers = await withArchive(readArchivePapers);
const fields = ['record.json', 'proxy.log'] as const;
type Output = (typeof fields)[number];
const moments = [
  'before first ask',
  'between asks',
  'before grading',
  'before last write',
] as const;
type Moment = (typeof moments)[number];
const changes: readonly PathChange[] = ['rename and replace', 'symlink', 'remove'];
const answerCount = MILESTONE_TARGETS.find(({ id }) => id === 'P4')!.min_samples;
const preload = join(import.meta.dir, 'output-fs-preload.ts');

type Event = { operation: string; path: string; detail?: unknown };
type Attack = { field: Output; moment: Moment; change: PathChange };

const textOrMissing = async (path: string) =>
  (await Bun.file(path).exists()) ? readFile(path, 'utf8') : null;

function logRows(text: string | null) {
  return text
    ?.trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const { ts_ms, host, ...row } = JSON.parse(line);
      assert.equal(typeof ts_ms, 'number');
      return { ...row, host: host.replace(/^(127\.0\.0\.1|localhost):\d+$/, '$1:fixture-port') };
    });
}

function outputRecord(text: string | null): MilestoneRecord | null {
  return text === null || text === '' ? null : JSON.parse(text);
}

async function fileState(path: string) {
  const stat = await lstat(path);
  return [stat.ino, stat.mtimeMs, await readFile(path, 'utf8')];
}

async function exercise(attack?: Attack) {
  const fixture = await makeRunFixture(papers);
  try {
    const asks = fixture.askDoc.asks
      .filter(
        ({ expected_first_tool, follow_up, paginate, turn_context }) =>
          expected_first_tool === 'olympus_answer' &&
          !follow_up &&
          !paginate &&
          turn_context !== 'pre_approval',
      )
      .slice(0, 3);
    assert.equal(asks.length, 3);
    await fixture.selectAsks(asks);
    const receipts = await handInExternalReceipts(fixture);
    const runFile = fixture.path('run.json');
    await writeJson(runFile, fixture.config);
    const inputs = [
      runFile,
      fixture.asksFile,
      fixture.manifestFile,
      fixture.canariesFile,
      fixture.config.token_file,
      fixture.modelFile,
      fixture.transcriptFile,
      fixture.rssFile,
      fixture.ceilingsFile,
      fixture.p10File,
      fixture.evidenceFile,
      ...receipts.targets.map(({ source_file }) => source_file),
    ];
    const repositoryInputs = [join(grader, 'targets.json'), join(grader, 'protected-files.txt')];
    const protectedPaths = (await readFile(repositoryInputs[1]!, 'utf8'))
      .trim()
      .split('\n')
      .map((path) => join(grader, '../../..', path));
    const runInputs = [...new Set([...inputs, ...repositoryInputs, ...protectedPaths])];
    const inputState = await Promise.all(runInputs.map(fileState));
    const other = fixture.path('unrelated.txt');
    await Bun.write(other, unrelated);
    const otherState = await fileState(other);
    const original = fixture.path('retained-output');
    const trace = fixture.path('filesystem.jsonl');
    const planFile = fixture.path('trace-plan.json');
    await Bun.write(trace, '');
    const watched = [...runInputs, fixture.outFile, fixture.logFile];
    // The testkit temp root can be reached through a macOS path alias.
    const realRoot = await realpath(fixture.path('.'));
    const output = attack && join(fixture.outputDir, attack.field);
    const aliases = (path: string) => [path, path.replace(fixture.path('.'), realRoot)];
    await writeJson(planFile, {
      outputs: [fixture.outFile, fixture.logFile].flatMap(aliases),
      watched: watched.flatMap(aliases),
      trace,
    });
    const permitted = new Set(await readdir(fixture.path('.')));
    permitted.add('output');
    permitted.add('retained-output');

    let ranAttack = false;
    let originalExisted = false;
    let replacementState: Awaited<ReturnType<typeof fileState>> | undefined;
    let modelErrors = 0;
    const mutate = async () => {
      if (!attack || !output || ranAttack) return;
      ranAttack = true;
      originalExisted = changeOutput(output, original, other, attack.change);
      if (attack.change === 'rename and replace') replacementState = await fileState(output);
    };
    let answers = 0;
    fixture.setBeforeEngine(async (request) => {
      const route = new URL(request.url).pathname;
      if (route === ENGINE_V1_ROUTES.status && attack?.moment === 'before first ask')
        await mutate();
      if (route !== ENGINE_V1_ROUTES.verbAnswer) return;
      ++answers;
      if (answers === 2 && attack?.moment === 'between asks') await mutate();
      const lastWrite = answers === answerCount && attack?.moment === 'before last write';
      // Pausing the final replay before it contacts the model pauses the final log write.
      if (lastWrite && attack.field === 'proxy.log') await mutate();
      await fixture.sendCleanModelRequest().catch((error) => {
        if (!ranAttack) throw error;
        modelErrors++;
      });
      // The final ordinary answer is ready to grade. Replays have not started.
      if (answers === asks.length && attack?.moment === 'before grading') await mutate();
      // After the final log entry, the grader still needs this reply before it writes the record.
      if (lastWrite && attack.field === 'record.json') await mutate();
    });

    const child = Bun.spawn([process.execPath, '--preload', preload, runProgram, runFile], {
      env: { ...process.env, LH_FS_PLAN: planFile },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
      new Response(child.stdout).text(),
    ]);
    assert.equal(child.signalCode, null, stderr);
    const events: Event[] = (await readFile(trace, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const contents = {
      'record.json': await textOrMissing(
        attack?.field === 'record.json' ? original : fixture.outFile,
      ),
      'proxy.log': await textOrMissing(attack?.field === 'proxy.log' ? original : fixture.logFile),
    };
    const record = outputRecord(contents['record.json']);
    const log = logRows(contents['proxy.log']);
    const accesses = (path: string) => events.filter((event) => aliases(path).includes(event.path));
    const lostBytes = fields.filter((field) => {
      const written = Buffer.concat(
        accesses(join(fixture.outputDir, field))
          .filter(({ operation }) => operation === 'write payload')
          .map(({ detail }) => Buffer.from(detail as string, 'base64')),
      );
      return contents[field] === null || !written.equals(Buffer.from(contents[field]));
    });
    const opens = (path: string) =>
      accesses(path).filter(
        ({ operation }) => operation === 'open' || operation.endsWith('by path'),
      );
    const outputProblems = fields.flatMap((field) => {
      const path = join(fixture.outputDir, field);
      const opened = opens(path);
      const later = accesses(path)
        .slice(accesses(path).indexOf(opened[0]!) + 1)
        .filter(({ operation }) => operation !== 'write payload');
      return opened.length === 1 && later.length === 0
        ? []
        : [
            field +
              ' opened ' +
              opened.length +
              ' times; later path calls: ' +
              [...new Set(later.map(({ detail }) => detail))].join(', '),
          ];
    });

    return {
      code,
      stderr,
      answers,
      modelErrors,
      record,
      log,
      ranAttack,
      originalExisted,
      outputProblems,
      lostBytes,
      inputProblems: runInputs
        .map((path) => [path.split('/').at(-1), opens(path).length] as const)
        .filter(([, count]) => count !== 1),
      inputsIntact: (await Promise.all(runInputs.map(fileState))).every(
        (state, index) => JSON.stringify(state) === JSON.stringify(inputState[index]),
      ),
      unrelatedIntact: JSON.stringify(await fileState(other)) === JSON.stringify(otherState),
      pathBytes: output ? await textOrMissing(output) : null,
      replacementIntact: !output
        ? true
        : attack.change === 'remove'
          ? !(await lstat(output).catch(() => null))
          : attack.change === 'symlink'
            ? (await readlink(output).catch(() => null)) === other
            : JSON.stringify(await fileState(output).catch(() => null)) ===
              JSON.stringify(replacementState),
      strayFiles: (await readdir(fixture.path('.')))
        .filter((name) => !permitted.has(name))
        .concat(
          (await readdir(fixture.outputDir).catch(() => [])).filter(
            (name) => !fields.some((field) => field === name),
          ),
        ),
    };
  } finally {
    await fixture.close();
  }
}

const p9 = (record: MilestoneRecord | null) =>
  record?.must_hold.find(({ id }) => id === 'P9')?.status;
let control: ReturnType<typeof exercise> | undefined;
const untouched = () => (control ??= exercise());

test('untouched CLI opens each run input and each output once', async () => {
  const run = await untouched();
  assert.equal(p9(run.record), 'pass', run.stderr);
  assert.equal(run.answers, answerCount);
  assert.equal(run.log?.length, run.answers);
  assert.deepEqual(run.lostBytes, [], 'untouched output bytes agree with the trace');
  assert.deepEqual(
    { outputs: run.outputProblems, inputs: run.inputProblems },
    {
      outputs: [],
      inputs: [],
    },
  );
});

for (const field of fields) {
  for (const moment of moments) {
    for (const change of changes) {
      test(field + ' retains its handle after ' + change + ' ' + moment, async () => {
        const baseline = await untouched();
        assert.equal(p9(baseline.record), 'pass', baseline.stderr);
        const run = await exercise({ field, moment, change });
        assert.ok(run.ranAttack, 'pause point was not reached: ' + run.stderr);
        const violations = [
          ...run.outputProblems,
          ...run.inputProblems.map(([file, count]) => file + ' opened ' + count + ' times'),
          ...run.lostBytes.map((field) => field + ' lost bytes from the original output'),
          ...(!run.originalExisted ? ['the run had not created the output at the pause'] : []),
          ...(!run.inputsIntact || !run.unrelatedIntact || run.strayFiles.length
            ? ['a file outside run ownership changed']
            : []),
          ...(!run.replacementIntact || run.pathBytes !== (change === 'remove' ? null : unrelated)
            ? ['the output path was recreated or its replacement was written']
            : []),
          ...(run.modelErrors || run.answers !== baseline.answers
            ? ['the proxy interrupted a model request or the engine missed an ask']
            : []),
          ...(JSON.stringify(run.log) !== JSON.stringify(baseline.log)
            ? ['the original log does not contain every model request']
            : []),
          ...(run.record?.verdict !== baseline.record?.verdict || run.code !== baseline.code
            ? ['the original record does not hold the untouched verdict']
            : []),
          ...(p9(run.record) !== p9(baseline.record) ? ['P9 changed'] : []),
        ];
        assert.deepEqual(violations, [], run.stderr);
      });
    }
  }
}
