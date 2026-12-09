import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeV1Root } from '../../../proving-ground/archive/v1-writer.ts';
import { test, withTempDir } from '../../../testkit.ts';
import { runMigrationCli } from './write-cli-run.ts';
import { digest, fileHashes, paths, successful } from './write-door-fixtures.ts';

test('Backup never opens or copies session.db or its SQLite sidecars', () =>
  withTempDir('l14-session-backup-', async (dir) => {
    const p = paths(dir);
    writeV1Root(p.root);
    // v1-archive:src/core/olympus-layout.ts:900 groups sidecars with the session database.
    const files = ['session.db', 'session.db-wal', 'session.db-shm', 'session.db-journal'];
    for (const name of files) writeFileSync(join(p.root, name), 'synthetic session bytes');
    const opened: string[] = [];
    await successful(p, { onV1Open: (path) => opened.push(path) });
    assert.deepEqual(
      opened.filter((path) => files.some((name) => path === join(p.root, name))),
      [],
    );
    const copied = Object.keys(fileHashes(p.backupDir));
    assert.deepEqual(
      copied.filter((path) => files.some((name) => path.endsWith('/' + name))),
      [],
    );
  }));

test('A completed backup of root A does not skip backing up root B', () =>
  withTempDir('l14-backup-roots-', async (dir) => {
    const a = paths(join(dir, 'first'));
    const b = { ...paths(join(dir, 'second')), backupDir: a.backupDir };
    for (const [label, p] of [
      ['first', a],
      ['second', b],
    ] as const) {
      writeV1Root(p.root);
      writeFileSync(join(p.root, label + '.txt'), label);
      await successful(p);
    }
    const backups = fileHashes(a.backupDir);
    for (const label of ['first', 'second']) {
      const match = Object.keys(backups).find((path) => path.endsWith('/' + label + '.txt'));
      assert.ok(match, `missing backup for ${label} v1 root`);
      const manifest = readFileSync(join(a.backupDir, match, '..', 'manifest.json'), 'utf8');
      assert.equal(JSON.parse(manifest)[label + '.txt'], digest(Buffer.from(label)));
      assert.equal(backups[match], digest(Buffer.from(label)));
    }
  }));

test('CLI rejects overlapping data and backup folders before any write, including the lock', () =>
  withTempDir('l14-folder-overlap-', async (dir) => {
    const results = [];
    for (const overlap of ['same data root', 'nested data root', 'nested backup'] as const) {
      const base = join(dir, overlap);
      const p = paths(base);
      writeV1Root(p.root);
      writeFileSync(join(p.root, 'sentinel.txt'), 'synthetic v1 root');
      const nested = join(p.root, 'nested');
      mkdirSync(nested);
      const args = {
        ...p,
        dataDir:
          overlap === 'same data root'
            ? p.root
            : overlap === 'nested data root'
              ? nested
              : p.dataDir,
        backupDir: overlap === 'nested backup' ? nested : p.backupDir,
      };
      const before = fileHashes(base);
      const entries = readdirSync(base, { recursive: true, encoding: 'utf8' }).sort();
      const { status } = await runMigrationCli(args);
      const after = fileHashes(base);
      results.push({
        overlap,
        refused: status !== 0,
        entriesAdded: readdirSync(base, { recursive: true, encoding: 'utf8' })
          .filter((name) => !entries.includes(name))
          .sort()
          .slice(0, 6),
        filesChanged: Object.keys(before).filter((name) => before[name] !== after[name]),
      });
    }
    assert.deepEqual(
      results,
      ['same data root', 'nested data root', 'nested backup'].map((overlap) => ({
        overlap,
        refused: true,
        entriesAdded: [],
        filesChanged: [],
      })),
    );
  }));
