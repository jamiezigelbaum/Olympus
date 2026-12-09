import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  watch,
} from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  writeV1NamedFile,
  writeV1Root,
  writeV1WalSnapshot,
} from '../../../proving-ground/archive/v1-writer.ts';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import { createV1Reader } from '../src/read/index.ts';
import {
  BODY,
  doorDeps,
  makePaths,
  readFixture,
  refusal,
  storeRows,
  storeStem,
} from './reader-door-fixtures.ts';

const STAGE = 'olympus-v1-stage';
const first = { id: 'checkpointed-file' };
const second = { id: 'journal-only-file' };
const childFile = fileURLToPath(new URL('./reader-wal-child.ts', import.meta.url));

function fixture(dir: string) {
  const paths = makePaths(dir);
  writeV1WalSnapshot(
    `${storeStem(paths.root)}.sqlite`,
    storeRows(first, BODY),
    storeRows(second, BODY, 2),
  );
  return paths;
}

function contents(paths: string[]) {
  return paths.map((path) => (existsSync(path) ? readFileSync(path).toString('hex') : null));
}

function stagedCopies(workDir: string) {
  const taggedDir = join(workDir, STAGE);
  // Locate the copy even on the pre-fix reader, which stages beside caller files.
  const scanRoot = existsSync(taggedDir) ? taggedDir : workDir;
  return readdirSync(scanRoot)
    .map((entry) => join(realpathSync(scanRoot), entry))
    .filter((entry) => lstatSync(entry).isDirectory() && existsSync(join(entry, 'db.sqlite')));
}

async function interruptRead(paths: ReturnType<typeof makePaths>) {
  const child = spawn(
    process.execPath,
    [childFile, paths.root, paths.workDir, paths.v2DataDir, 'pause-after-batch'],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    stderr += text;
  });
  const lines = createInterface({ input: child.stdout });
  try {
    const ready = await lines[Symbol.asyncIterator]().next();
    if (ready.value !== 'batch-open') fail(`Reader did not pause after a batch: ${stderr}`);
    const copies = stagedCopies(paths.workDir);
    expect(copies).toHaveLength(1);
    expect(child.kill('SIGKILL')).toBe(true);
    expect((await closed)[1]).toBe('SIGKILL');
    expect(copies.every(existsSync)).toBe(true);
    return copies;
  } finally {
    child.kill('SIGKILL');
    child.stdin.destroy();
    lines.close();
    await closed;
  }
}

test('Work ownership: caller files survive construction, a read, a killed read and restart', () =>
  withTempDir('l8-keep-caller-files-', async (dir) => {
    const paths = fixture(dir);
    const files = [
      writeV1NamedFile(join(paths.workDir, 'caller-file'), Uint8Array.of(0, 1, 2)),
      writeV1NamedFile(join(paths.workDir, 'caller-folder', 'nested-file'), BODY),
    ];
    const before = contents(files);
    const initial = readFixture(paths);
    const afterConstruction = contents(files);
    expect([...initial.batches()].flatMap(({ batch }) => batch.items)).toHaveLength(2);
    const afterRead = contents(files);
    await interruptRead(paths);
    const afterCrash = contents(files);
    const restarted = readFixture(paths);
    expect([...restarted.batches()].flatMap(({ batch }) => batch.items)).toHaveLength(2);
    const afterRestart = contents(files);

    expect({ afterConstruction, afterRead, afterCrash, afterRestart }).toEqual({
      afterConstruction: before,
      afterRead: before,
      afterCrash: before,
      afterRestart: before,
    });
    expect(initial.report.removedStagedCopies).toEqual([]);
    expect(
      restarted.report.removedStagedCopies.every((path) =>
        path.startsWith(join(realpathSync(paths.workDir), STAGE) + '/'),
      ),
    ).toBe(true);
  }));

test('Work ownership: an untagged stage directory is refused and left intact', () =>
  withTempDir('l8-untagged-stage-', (dir) => {
    const paths = makePaths(dir);
    const stage = join(paths.workDir, STAGE);
    mkdirSync(stage, { mode: 0o700 });
    const file = writeV1NamedFile(join(stage, 'caller-note'), BODY);
    const before = contents([file]);
    const error = refusal(() => createV1Reader(doorDeps(paths)));
    expect({ errorNamesStage: error.includes(stage), contents: contents([file]) }).toEqual({
      errorNamesStage: true,
      contents: before,
    });
  }));

test('Work ownership: an unknown entry in the tagged directory prevents all cleanup', () =>
  withTempDir('l8-unknown-staged-entry-', async (dir) => {
    const paths = fixture(dir);
    const copies = await interruptRead(paths);
    const stage = join(paths.workDir, STAGE);
    const file = writeV1NamedFile(join(stage, 'foreign-entry'), BODY);
    const before = contents([file]);
    const error = refusal(() => createV1Reader(doorDeps(paths)));
    expect({
      errorNamesEntry: error.includes(file),
      contents: contents([file]),
      previousCopyPresent: copies.every(existsSync),
    }).toEqual({ errorNamesEntry: true, contents: before, previousCopyPresent: true });
  }));

test('Work ownership: restart removes and reports the reader’s own interrupted copy', () =>
  withTempDir('l8-owned-restart-', async (dir) => {
    const paths = fixture(dir);
    const copies = await interruptRead(paths);
    const restarted = readFixture(paths);
    expect([...restarted.batches()].flatMap(({ batch }) => batch.items)).toHaveLength(2);
    expect(restarted.report.removedStagedCopies).toEqual(copies);
    expect(copies.some(existsSync)).toBe(false);
    expect(
      copies.map((path) => path.startsWith(join(realpathSync(paths.workDir), STAGE) + '/')),
    ).toEqual([true]);
  }));

for (const swapped of ['work folder', 'tagged directory']) {
  test(`Wall 5: replacing the ${swapped} with a link to v2 refuses the lazy WAL read`, () =>
    withTempDir('l8-replaced-stage-', async (dir) => {
      const paths = fixture(dir);
      const snapshot = readFixture(paths);
      const stage = join(paths.workDir, STAGE);
      const target = swapped === 'work folder' ? paths.workDir : stage;
      // Supply the tagged location even on the pre-fix reader, which does not make one.
      if (!existsSync(target)) mkdirSync(target, { mode: 0o700 });
      const original = realpathSync(target);
      const v2 = realpathSync(paths.v2DataDir);
      renameSync(target, join(dir, 'moved-stage-location'));
      writeV1Root(target, paths.v2DataDir);

      const events: string[] = [];
      const watcher = watch(v2, (_event, entry) => {
        if (entry) events.push(entry);
      });
      let error: string;
      try {
        error = refusal(() => [...snapshot.batches()]);
        await setImmediate();
      } finally {
        watcher.close();
      }
      expect({
        namedOldPath: error.includes(original),
        namedNewPath: error.includes(v2),
        events,
        v2Entries: readdirSync(v2),
      }).toEqual({ namedOldPath: true, namedNewPath: true, events: [], v2Entries: [] });
    }));
}

test('Wall 5: missing v2 data folder is refused at construction', () =>
  withTempDir('l8-required-v2-', (dir) => {
    const { v2DataDir: _omitted, ...deps } = doorDeps(makePaths(dir));
    const error = refusal(() =>
      createV1Reader(deps as unknown as Parameters<typeof createV1Reader>[0]),
    );
    expect(error).toMatch(/v2.data.dir/i);
  }));

test('Wall 5 structure: migrator source does not read the environment', () => {
  const src = new URL('../src/', import.meta.url);
  const offenders = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .filter((file) =>
      /\b(?:process|Bun)\s*\.\s*env\b/.test(readFileSync(new URL(file, src), 'utf8')),
    );
  expect(offenders).toEqual([]);
});

test('Work ownership structure: migrator source has zero direct removal calls (delegates to owned-dir)', () => {
  const src = new URL('../src/', import.meta.url);
  const owners = new Set<string>();
  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts')) continue;
    const source = ts.createSourceFile(
      file,
      readFileSync(new URL(file, src), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const removal = /^(?:rm|rmdir|unlink)(?:Sync)?$/;
    const walk = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const name = ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : node.expression.getText(source);
        if (removal.test(name)) {
          let owner = node.parent;
          while (owner !== source && !ts.isFunctionLike(owner)) owner = owner.parent;
          const line = source.getLineAndCharacterOfPosition(owner.getStart(source)).line + 1;
          owners.add(`${file}:${line}`);
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(source);
  }
  expect([...owners]).toHaveLength(0);
});
