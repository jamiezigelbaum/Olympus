import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, watch } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { sha256Hex } from '../../../proving-ground/archive/formats.ts';
import { writeV1Root, writeV1WalSnapshot } from '../../../proving-ground/archive/v1-writer.ts';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import { BODY, makePaths, storeRows, storeStem } from './reader-door-fixtures.ts';

const childFile = fileURLToPath(new URL('./reader-wal-child.ts', import.meta.url));
const WAL_COPY_BYTES = 16 * 1024 * 1024; // number-ok: keeps the synthetic stage visible across processes
const INITIAL = 'checkpointed';
const PENDING = 'journal-only';
type Fixture = ReturnType<typeof walFixture>;

function walFixture(dir: string, pendingBody = BODY) {
  const paths = makePaths(dir);
  const tmp = writeV1Root(join(dir, 'watched-system-tmp'));
  const files = writeV1WalSnapshot(
    `${storeStem(paths.root)}.sqlite`,
    storeRows({ id: INITIAL }, BODY),
    storeRows({ id: PENDING }, pendingBody, 2),
  );
  return { paths, tmp, files };
}

function launch({ paths, tmp }: Fixture) {
  const child = spawn(process.execPath, [childFile, paths.root, paths.workDir, paths.v2DataDir], {
    env: { TMPDIR: tmp, TMP: tmp, TEMP: tmp },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (text: string) => {
    stdout += text;
  });
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    stderr += text;
  });
  const result = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, result };
}

type WalOutput = {
  ids: string[];
  report: {
    stagedStores?: { path: string; bytes: number }[];
    removedStagedCopies?: string[];
  };
};

async function successfulRead(run: ReturnType<typeof launch>): Promise<WalOutput> {
  const result = await run.result;
  if (result.code !== 0)
    fail(`Reader child failed: ${result.code}/${result.signal} ${result.stderr}`);
  return JSON.parse(result.stdout) as WalOutput;
}

test('Wall 4 staging: migrator source never asks for the system temporary directory', () => {
  const src = new URL('../src/', import.meta.url);
  const offenders = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .filter((file) => /\b(?:tmpdir|TMPDIR)\b/.test(readFileSync(new URL(file, src), 'utf8')));
  expect(offenders).toEqual([]);
});

test('Wall 4 staging: reading a WAL creates nothing in the watched system temporary directory', () =>
  withTempDir('l8-stage-location-', async (dir) => {
    const fixture = walFixture(dir, 'x'.repeat(WAL_COPY_BYTES));
    const { dbPath, walPath } = fixture.files;
    const before = [dbPath, walPath].map((path) => sha256Hex(readFileSync(path)));
    const tempEntries = new Set<string>();
    const watcher = watch(fixture.tmp, (_event, file) => {
      if (file) tempEntries.add(file);
    });
    try {
      const run = launch(fixture);
      let finished = false;
      const reading = successfulRead(run).finally(() => {
        finished = true;
      });
      // macOS can coalesce creation and deletion of short-lived directories.
      while (!finished) {
        for (const entry of readdirSync(fixture.tmp)) tempEntries.add(entry);
        await setImmediate();
      }
      const result = await reading;
      expect(result.ids.sort()).toEqual([INITIAL, PENDING]);
      expect([dbPath, walPath].map((path) => sha256Hex(readFileSync(path)))).toEqual(before);
      expect(existsSync(`${dbPath}-shm`)).toBe(false);
      expect([...tempEntries]).toEqual([]);
      expect(readdirSync(fixture.tmp)).toEqual([]);
      expect(readdirSync(fixture.paths.workDir)).toEqual([]);
    } finally {
      watcher.close();
    }
  }));

test('Wall 4 staging: reports which store was staged and how many bytes were copied', () =>
  withTempDir('l8-stage-report-', async (dir) => {
    const fixture = walFixture(dir);
    const { dbPath, walPath } = fixture.files;
    const result = await successfulRead(launch(fixture));
    expect(result.ids.sort()).toEqual([INITIAL, PENDING]);
    expect(result.report.stagedStores).toEqual([
      {
        path: realpathSync(dbPath),
        bytes: statSync(dbPath).size + statSync(walPath).size,
      },
    ]);
  }));

test('Wall 4 staging: restart removes and reports the staged copy left by a killed reader', () =>
  withTempDir('l8-stage-restart-', async (dir) => {
    const fixture = walFixture(dir, 'x'.repeat(WAL_COPY_BYTES));
    const { workDir } = fixture.paths;
    const run = launch(fixture);
    let interruptedCopy: string | undefined;
    let finished = false;
    const result = run.result.finally(() => {
      finished = true;
    });
    while (!finished && !interruptedCopy) {
      // Watch both locations so the interrupted pre-fix run also reaches restart.
      for (const parent of [workDir, fixture.tmp]) {
        const [entry] = readdirSync(parent);
        if (!entry) continue;
        const path = join(realpathSync(parent), entry);
        if (existsSync(path) && run.child.kill('SIGKILL')) {
          interruptedCopy = path;
          break;
        }
      }
      await setImmediate();
    }
    expect((await result).signal).toBe('SIGKILL');
    if (!interruptedCopy) fail('No staged copy was observed before the child exited');
    expect(existsSync(interruptedCopy)).toBe(true);
    const restarted = await successfulRead(launch(fixture));
    expect(restarted.ids.sort()).toEqual([INITIAL, PENDING]);
    expect(existsSync(interruptedCopy)).toBe(false);
    expect(restarted.report.removedStagedCopies).toContain(interruptedCopy);
    expect(readdirSync(workDir)).toEqual([]);
  }));
