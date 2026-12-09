import assert from 'node:assert/strict';
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { test, withTempDir } from '../../../testkit.ts';
import {
  archive,
  fileHashes,
  migrate,
  migrationDoor,
  type MigrationResult,
  paths,
  successful,
  watchStore,
} from './write-door-fixtures.ts';
import { snapshotDigest } from './write-store-evidence.ts';

function child(p: ReturnType<typeof paths>, mode: 'run' | 'kill' | 'hold') {
  const signals: Record<string, boolean>[] = [];
  let receive: (() => void) | undefined;
  const entry = fileURLToPath(new URL('./write-process-fixture.ts', import.meta.url));
  const proc = Bun.spawn(
    [
      process.execPath,
      entry,
      mode,
      JSON.stringify({
        ...p,
        limits: DEFAULT_LIMITS,
      }),
    ],
    {
      stdout: 'pipe',
      stderr: 'pipe',
      ipc(message) {
        signals.push(message as Record<string, boolean>);
        receive?.();
      },
    },
  );
  const stdout = new Response(proc.stdout).text();
  const stderr = new Response(proc.stderr).text();
  return {
    proc,
    async signal(key: string) {
      await Promise.race([
        new Promise<void>((resolve) => {
          receive = () => {
            if (signals.some((signal) => signal[key])) resolve();
          };
          receive();
        }),
        proc.exited.then(async () => {
          throw new Error(await stderr);
        }),
      ]);
    },
    async result() {
      const status = await proc.exited;
      const lines = (await stdout).trim().split('\n');
      assert.ok(lines.at(-1), await stderr);
      return { status, report: JSON.parse(lines.at(-1)!) as MigrationResult };
    },
  };
}

function backupHashes(dir: string) {
  const names = readdirSync(dir).filter((name) => name.startsWith('v1-pre-migrate-'));
  assert.equal(names.length, 1, 'a completed backup exists before the first Store write');
  const root = join(dir, names[0]!);
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')) as Record<
    string,
    string
  >;
  const files = fileHashes(root);
  delete files['manifest.json'];
  assert.deepEqual(manifest, files, 'manifest covers every backed-up byte, with SHA-256');
  return files;
}

test('Backup first: SHA-256 covers the copy, and sign-ins and sessions are never opened', () =>
  withTempDir('l14-backup-', async (dir) => {
    migrationDoor();
    const p = paths(dir);
    await archive(p.root);
    const excluded = ['secrets.enc', 'session.db', 'telegram-fixture.session', 'worker.env'];
    for (const name of excluded) writeFileSync(join(p.root, name), 'made-up excluded bytes');
    const expected = fileHashes(p.root);
    for (const name of excluded) delete expected[name];
    let sawWrite = false;
    let sawV1Open = false;
    await successful(p, {
      onV1Open(path) {
        sawV1Open = true;
        assert.ok(!excluded.some((name) => path === join(p.root, name)), path);
      },
      openStore: watchStore((method) => {
        if (method === 'importSettledItem' && !sawWrite) {
          assert.deepEqual(backupHashes(p.backupDir), expected);
          sawWrite = true;
        }
      }),
    });
    assert.ok(sawWrite);
    assert.ok(sawV1Open);
  }));

test('Backup refuses short space before opening the writable Store or copying data', () =>
  withTempDir('l14-short-', async (dir) => {
    migrationDoor();
    const p = paths(dir);
    await archive(p.root);
    let checked = false;
    const result = await migrate(p, {
      freeBytes() {
        checked = true;
        return 0;
      },
      openStore: async () => assert.fail('short space reached the Store'),
    });
    assert.ok(checked);
    assert.notEqual(result.exitCode, 0);
    assert.ok(result.codes.includes('insufficient_space'));
    assert.deepEqual(readdirSync(p.backupDir), []);
  }));

test('Backup checks the bytes it will copy, refusing one byte short and accepting an exact fit', () =>
  withTempDir('l14-backup-space-', async (dir) => {
    migrationDoor();
    for (const short of [true, false]) {
      const p = paths(join(dir, short ? 'short' : 'exact'));
      await archive(p.root);
      const excluded = 'secrets.enc';
      writeFileSync(join(p.root, excluded), 'made-up excluded bytes');
      const before = fileHashes(p.root);
      const expected = { ...before };
      delete expected[excluded];
      const bytes = Object.keys(expected).reduce(
        (sum, name) => sum + statSync(join(p.root, name)).size,
        0,
      );
      assert.ok(bytes > 1);
      let checks = 0;
      const result = await migrate(p, {
        freeBytes(path) {
          checks++;
          assert.equal(realpathSync(path), realpathSync(p.backupDir));
          assert.deepEqual(readdirSync(p.backupDir), []);
          return bytes - Number(short);
        },
        openStore: short ? async () => assert.fail('short space reached the Store') : undefined,
      });
      assert.equal(checks, 1);
      if (short) {
        assert.notEqual(result.exitCode, 0);
        assert.ok(result.codes.includes('insufficient_space'));
        assert.deepEqual(readdirSync(p.backupDir), []);
      } else {
        assert.equal(result.exitCode, 0, JSON.stringify(result.codes));
        assert.deepEqual(backupHashes(p.backupDir), expected);
      }
      assert.deepEqual(fileHashes(p.root), before);
    }
  }));

for (const scale of ['small', 'full'] as const) {
  test(`Must-holds (${scale}): v1 byte integrity, zero-write replay, and committed SIGKILL resume`, () =>
    withTempDir('l14-restart-', async (dir) => {
      migrationDoor();
      const p = paths(dir);
      await archive(p.root, scale);
      const sourceBefore = fileHashes(p.root);
      assert.ok(Object.keys(sourceBefore).length > 0);
      assert.equal((await child(p, 'run').result()).status, 0);
      assert.deepEqual(fileHashes(p.root), sourceBefore);
      const first = await snapshotDigest(p);
      assert.ok(first.items > 0);
      const replay = await child(p, 'run').result();
      assert.equal(replay.status, 0);
      assert.equal(replay.report.writes, 0);
      assert.ok(replay.report.codes.includes('no_changes'));
      assert.deepEqual(await snapshotDigest(p), first);
      assert.deepEqual(fileHashes(p.root), sourceBefore);

      const interrupted = paths(join(dir, 'interrupted'), p.root);
      const job = child(interrupted, 'kill');
      try {
        await job.signal('committed');
      } finally {
        if (job.proc.exitCode === null) job.proc.kill('SIGKILL');
        await job.proc.exited;
      }
      assert.equal(job.proc.signalCode, 'SIGKILL');
      const partial = await snapshotDigest(interrupted);
      assert.ok(partial.items > 0, 'kill occurred after a commit');
      assert.ok(partial.items < first.items, 'kill was partial');
      assert.deepEqual(fileHashes(p.root), sourceBefore);
      assert.equal((await child(interrupted, 'run').result()).status, 0);
      assert.deepEqual(await snapshotDigest(interrupted), first);
      assert.deepEqual(fileHashes(p.root), sourceBefore);
    }));
}

test('The data-folder hold refuses another process and becomes available when the holder dies', () =>
  withTempDir('l14-hold-', async (dir) => {
    migrationDoor();
    const p = paths(dir);
    await archive(p.root);
    const holder = child(p, 'hold');
    try {
      await holder.signal('ready');
      const refused = await child(p, 'run').result();
      assert.notEqual(refused.status, 0);
      assert.ok(refused.report.codes.includes('data_folder_locked'));
      assert.equal(existsSync(join(p.dataDir, 'olympus.db')), false);
    } finally {
      if (holder.proc.exitCode === null) holder.proc.kill('SIGKILL');
      await holder.proc.exited;
    }
    assert.equal((await child(p, 'run').result()).status, 0);
  }));
