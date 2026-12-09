import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  accountFolder,
  accountOriginalPath,
  DEFAULT_LIMITS,
  type ImportSettledItemInput,
} from '@olympus/memory-core';
import { createScriptedSecretScreen } from '@olympus/memory-core/conformance/store';
import { openStore } from '@olympus/memory-core/store';
import { writeV1Root } from '../../../proving-ground/archive/v1-writer.ts';
import { test, withTempDir } from '../../../testkit.ts';
import { writeV1Ledger, writeV1Store } from '../../../proving-ground/archive/v1-writer.ts';
import { ledgerRow, storeRows, storeStem } from './reader-door-fixtures.ts';
import { migrate, oracle, paths, watchStore } from './write-door-fixtures.ts';
import { readItems, withEvidenceStore } from './write-store-evidence.ts';

function keptFile(dir: string, laterItem = false) {
  const p = paths(dir);
  writeV1Root(p.root);
  const bytes = 'The synthetic original is still here.';
  const original = join(p.root, 'original.bin');
  writeFileSync(original, bytes);
  const subjects = [{ id: 'a-kept' }, ...(laterItem ? [{ id: 'b-pending' }] : [])];
  const rows = subjects.map((subject, index) =>
    storeRows(subject, 'Synthetic extracted text', index + 1),
  );
  const stem = storeStem(p.root);
  writeV1Store(stem + '.sqlite', {
    sync_runs: rows.flatMap((row) => row.sync_runs),
    items: rows.flatMap((row, index) =>
      row.items.map((item) =>
        index === 0 ? { ...item, deferred_locator: 'whatsapp-media-file:v1:' + original } : item,
      ),
    ),
    chunks: rows.flatMap((row) => row.chunks),
  });
  writeV1Ledger(stem + '.tier-ledger.sqlite', { tier_items: subjects.map(ledgerRow) });
  return { p, bytes, original };
}

test('A symlinked account folder is refused before kept-original staging', () =>
  withTempDir('l14-symlink-original-', async (dir) => {
    const { p, original } = keptFile(dir);
    const [batch] = oracle(p).batches();
    assert.ok(batch);
    const store = await openStore(p.dataDir, {
      limits: DEFAULT_LIMITS,
      secretScreen: createScriptedSecretScreen(),
    });
    try {
      await store.upsertAccount({
        id: 'fixture-account',
        source: batch.source,
        part: batch.part,
        external_account_id: batch.account_external_id,
        display_name: 'Synthetic account',
      });
    } finally {
      await store.close();
    }
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    const accountPath = accountFolder(p.dataDir, 'fixture-account');
    mkdirSync(dirname(accountPath), { recursive: true });
    symlinkSync(outside, accountPath);
    const opened: string[] = [];
    const result = await migrate(p, { onV1Open: (path) => opened.push(path) }).then(
      ({ exitCode }) => exitCode,
      () => 1,
    );
    assert.deepEqual(readdirSync(outside), [], 'migration staged through the account symlink');
    assert.equal(opened.filter((path) => path === original).length, 1, 'only backup may open it');
    assert.notEqual(result, 0, 'symlinked account must stop the move');
  }));

test('Replay places A’s original after SIGKILL leaves A committed and B pending in the same batch', () =>
  withTempDir('l14-kill-original-', async (dir) => {
    const { p, bytes, original } = keptFile(dir, true);
    assert.ok(
      [...oracle(p).batches()].some(({ settlements }) =>
        ['a-kept', 'b-pending'].every((id) => settlements.some((item) => item.external_id === id)),
      ),
      'A and B must share one reader batch',
    );

    const helpers = new URL('./write-door-fixtures.ts', import.meta.url).href;
    const script = `
      import { migrate, watchStore } from ${JSON.stringify(helpers)};
      const { p, kill } = JSON.parse(process.argv.at(-1));
      const result = await migrate(p, {
        openStore: watchStore(() => {}, (method, [input], receipt) => {
          if (kill && method === 'importSettledItem' && input.external_id === 'a-kept') {
            if (receipt.original !== 'local') throw Error('A did not commit its local original');
            process.kill(process.pid, 'SIGKILL');
          }
        }),
      });
      console.log(JSON.stringify(result));
      process.exitCode = result.exitCode;
    `;
    async function run(kill: boolean) {
      const args = ['--eval', script, JSON.stringify({ p, kill })];
      return new Promise<{ status: number | null; signal: string | null; error: string }>(
        (resolve) => {
          execFile(process.execPath, args, (error, _stdout, stderr) => {
            resolve({
              status: typeof error?.code === 'number' ? error.code : error ? null : 0,
              signal: error?.signal ?? null,
              error: stderr,
            });
          });
        },
      );
    }

    const interrupted = await run(true);
    assert.equal(interrupted.signal, 'SIGKILL', interrupted.error);
    const partial = await withEvidenceStore(p.dataDir, readItems);
    const a = partial.find((item) => item.external_id === 'a-kept');
    assert.ok(a, 'A must have committed before the kill');
    assert.ok(!partial.some((item) => item.external_id === 'b-pending'), 'B must still be pending');
    const destination = accountOriginalPath(p.dataDir, a.account_id, a.id);
    assert.ok(!existsSync(destination), 'A’s original must still be pending');
    const replay = await run(false);
    assert.equal(replay.status, 0, replay.error);
    const complete = await withEvidenceStore(p.dataDir, readItems);
    assert.ok(complete.some((item) => item.external_id === 'b-pending'));
    assert.ok(existsSync(destination), 'replay skipped A’s original');
    assert.equal(readFileSync(destination, 'utf8'), bytes);
    assert.equal(readFileSync(original, 'utf8'), bytes);
  }));

test('A real failed placeOriginal is counted and reported by the migration', () =>
  withTempDir('l14-failed-original-', async (dir) => {
    const { p } = keptFile(dir);
    let accountId: string | undefined;
    const outcomes: unknown[] = [];
    const result = await migrate(p, {
      openStore: watchStore(
        (method, [input]) => {
          if (method === 'importSettledItem')
            accountId = (input as ImportSettledItemInput).account_id;
          if (method !== 'placeOriginal') return;
          assert.ok(accountId);
          // A directory at the destination makes the real store refuse the placement.
          mkdirSync(
            accountOriginalPath(p.dataDir, accountId, (input as { item_id: string }).item_id),
            { recursive: true },
          );
        },
        (method, _args, outcome) => {
          if (method === 'placeOriginal') outcomes.push(outcome);
        },
      ),
    });
    assert.deepEqual(outcomes, ['failed']);
    assert.equal(result.counts.originalsCopied, 0);
    assert.deepEqual(
      {
        failed: (result.counts as typeof result.counts & { originalsFailed?: number })
          .originalsFailed,
        reported: result.codes.some((code) => /original.*fail|fail.*original/.test(code)),
      },
      { failed: 1, reported: true },
    );
  }));
