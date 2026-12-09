// Holds L1 fix 1 §1.7 / M0-11 / R40: a 50,000-of-230,000 raise overlaps real reads in another Bun thread.
// Run with bun test --timeout 180000 to allow for the full-size fixture.
import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { join } from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createScriptedSecretScreen } from '../../conformance/store.ts';
import type { Store } from '../../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../../src/limits.ts';
import { openDatabase } from '../../src/store/driver.ts';
import { openStore } from '../../src/store/index.ts';
import { LEVEL_PRIVATE, LEVEL_SECURE, createPrivateReadScope } from '../../src/types.ts';

const total = 230_000;
const targets = 50_000;
const RAISING = 1;
const DONE = 2;

async function seed(store: Store, dir: string, accountId: string, folderId: string) {
  const source = 'synthetic-scale';
  async function sample(index: number, body: string | null, folderIds: string[]) {
    const key = `scale-${index}`;
    return store.importSettledItem({
      account_id: accountId,
      source,
      external_id: key,
      media_kind: 'text',
      body_text: body,
      body_hash: key,
      saved_at: 1_000 + index,
      extract_status: body === null ? 'skipped' : 'ready',
      folder_ids: folderIds,
      settled_tier: LEVEL_PRIVATE,
      settled_tier_source: 'judge',
      screened_hash: key,
    });
  }
  const target = await sample(0, 'Target sample', [folderId]);
  const untouched = await sample(targets, null, []);

  // The Store API imports one item per commit. Use its SQLite driver to batch
  // only the scale fixture, with the schema and triggers installed by openStore.
  const db = await openDatabase(join(dir, 'olympus.db'), { limits: DEFAULT_LIMITS });
  try {
    const item = db.prepare(
      `INSERT INTO items
         (id, account_id, source, external_id, media_kind, body_hash, saved_at, updated_at,
          tier, tier_source, screened_hash, extract_status)
       VALUES (?, ?, ?, ?, 'text', ?, ?, ?, ?, 'judge', ?, 'skipped')`,
    );
    const verdict = db.prepare(
      `INSERT INTO item_judge_verdicts
         (item_id, judged_hash, level, judge_version, tier_model, judged_at)
       VALUES (?, ?, ?, '', '', ?)`,
    );
    const membership = db.prepare(
      'INSERT INTO item_folders (item_id, folder_id, added_at) VALUES (?, ?, ?)',
    );
    const batchSize = 1_000;
    const now = Date.now();
    for (let start = 1; start < total; start += batchSize) {
      const end = Math.min(start + batchSize, total);
      db.transaction(() => {
        for (let index = start; index < end; index++) {
          if (index === targets) continue;
          const key = `scale-${index}`;
          item.run(key, accountId, source, key, key, 1_000 + index, now, LEVEL_PRIVATE, key);
          verdict.run(key, key, LEVEL_PRIVATE, now);
          if (index < targets) membership.run(key, folderId, now);
        }
      })();
    }
  } finally {
    db.close();
  }
  return { targetId: target.item_id, untouchedId: untouched.item_id };
}

interface ReaderInput {
  dir: string;
  phase: SharedArrayBuffer;
  targetId: string;
}
interface ReaderReport {
  readsDuringRaise: number;
  maxReadDuringRaiseMs: number;
}

async function runReader({ dir, phase, targetId }: ReaderInput): Promise<void> {
  const phaseFlag = new Int32Array(phase);
  const reader = await openStore(dir, {
    secretScreen: createScriptedSecretScreen(),
    limits: DEFAULT_LIMITS,
    readonly: true,
  });
  const scope = createPrivateReadScope('rule-raise-worker');
  const report: ReaderReport = { readsDuringRaise: 0, maxReadDuringRaiseMs: 0 };
  const read = async () => {
    const row = await reader.getItem(scope, targetId);
    assert.ok(row);
    if (row.tier === LEVEL_PRIVATE) {
      assert.equal(row.body_text, 'Target sample');
      assert.equal(row.content_withheld, false);
    } else {
      assert.equal(row.tier, LEVEL_SECURE);
      assert.equal(row.body_text, null);
      assert.equal(row.content_withheld, true);
    }
    return row.tier;
  };
  try {
    assert.equal(await read(), LEVEL_PRIVATE);
    parentPort!.postMessage('ready');
    while (Atomics.load(phaseFlag, 0) !== DONE) {
      const before = Atomics.load(phaseFlag, 0);
      const start = performance.now();
      await read();
      if (before === RAISING && Atomics.load(phaseFlag, 0) === RAISING) {
        report.readsDuringRaise++;
        report.maxReadDuringRaiseMs = Math.max(
          report.maxReadDuringRaiseMs,
          performance.now() - start,
        );
      }
    }
    assert.equal(await read(), LEVEL_SECURE);
  } finally {
    await reader.close();
  }
  parentPort!.postMessage(report);
}

if (!isMainThread) {
  await runReader(workerData as ReaderInput);
} else {
  const { test, withTempDir } = await import('../../../../testkit.ts');
  test('raises 50,000 of 230,000 rows while a separate Bun worker completes reads', async () => {
    await withTempDir('l1-worker-raise-', async (dir) => {
      const store = await openStore(dir, {
        secretScreen: createScriptedSecretScreen(),
        limits: DEFAULT_LIMITS,
      });
      let worker: Worker | undefined;
      try {
        const account = await store.upsertAccount({
          source: 'synthetic-scale',
          external_account_id: 'scale',
          display_name: 'Synthetic account',
        });
        const folder = await store.upsertFolder({
          account_id: account.id,
          external_id: 'target',
          name: 'Target folder',
        });
        const seedStart = performance.now();
        const { targetId, untouchedId } = await seed(store, dir, account.id, folder.id);
        const seedMs = performance.now() - seedStart;
        const scope = createPrivateReadScope('raise-main');
        assert.equal((await store.countItems(scope, {})).exact_count, total);

        const phase = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
        const phaseFlag = new Int32Array(phase);
        worker = new Worker(new URL(import.meta.url), {
          workerData: { dir, phase, targetId } satisfies ReaderInput,
        });
        assert.deepEqual(await once(worker, 'message'), ['ready']);
        const reportEvent = once(worker, 'message');
        void reportEvent.catch(() => {});

        Atomics.store(phaseFlag, 0, RAISING);
        const start = performance.now();
        let raised;
        try {
          raised = await store.upsertOwnerRule({
            target_kind: 'folder',
            target_id: folder.id,
            rule_kind: 'tier',
            tier: LEVEL_SECURE,
            source_origin: 'dashboard',
          });
        } finally {
          Atomics.store(phaseFlag, 0, DONE);
        }
        const raiseMs = performance.now() - start;
        const [report] = (await reportEvent) as [ReaderReport];
        console.log(
          `[L1 metric] seed ${seedMs.toFixed(1)} ms, raise ${raiseMs.toFixed(1)} ms, ` +
            `${report.readsDuringRaise} overlapping reads, slowest overlapping read ${report.maxReadDuringRaiseMs.toFixed(2)} ms`,
        );

        assert.equal(raised.affected_item_count, targets);
        assert.ok(
          report.readsDuringRaise > 0,
          'worker must complete a read while the raise is in progress',
        );
        const raisedSample = await store.getItem(scope, targetId);
        assert.equal(raisedSample?.tier, LEVEL_SECURE);
        assert.equal(raisedSample?.tier_source, 'owner_rule');
        assert.equal(raisedSample?.content_withheld, true);
        assert.equal((await store.getItem(scope, untouchedId))?.tier, LEVEL_PRIVATE);
      } finally {
        await worker?.terminate();
        await store.close();
      }
    });
  });
}
