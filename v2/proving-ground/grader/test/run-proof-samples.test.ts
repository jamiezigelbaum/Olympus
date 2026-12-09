import assert from 'node:assert/strict';
import { ENGINE_V1_ROUTES } from '../../../packages/olympus/src/engine/api-types.ts';
import { test } from '../../../testkit.ts';
import { MILESTONE_TARGETS, validateMilestoneRecord, type TargetRow } from '../record.ts';
import {
  checkoutCommit,
  evidenceReceipt,
  externalTargets,
  grader,
  handInExternalReceipts,
  makeRunFixture,
  withArchive,
  writeJson,
  writeReceipt,
} from './run-fixture.ts';
import { resolve } from 'node:path';

const latency = [
  ['P1', 'olympus_list', ENGINE_V1_ROUTES.verbList],
  ['P2', 'olympus_read', ENGINE_V1_ROUTES.verbRead],
  ['P3', 'olympus_search', ENGINE_V1_ROUTES.verbSearch],
  ['P4', 'olympus_answer', ENGINE_V1_ROUTES.verbAnswer],
] as const;
type TimingRow = TargetRow & { distinct_call_count: number; unanswered_count: number };

for (const [id, tool, route] of latency) {
  const { min_samples: minimum } = MILESTONE_TARGETS.find((row) => row.id === id)!;

  test(id + ' repeats precisely the first call of passed asks under their own turns', () =>
    withArchive(async (archive) => {
      const fixture = await makeRunFixture(archive);
      try {
        const asks = fixture.askDoc.asks
          .filter((row) => !row.follow_up && !row.paginate && row.expected_first_tool === tool)
          .slice(0, 2);
        // Some verbs have only one simple ask. Give the same call a distinct ask turn.
        if (asks.length === 1) asks.push({ ...asks[0]!, id: asks[0]!.id + '-second' });
        assert.equal(asks.length, 2);
        await fixture.selectAsks(asks);
        const requests: { turn: { session_id: string }; input: object }[] = [];
        fixture.setBeforeEngine(async (request) => {
          if (new URL(request.url).pathname !== route) return;
          requests.push(await request.json());
          if (tool === 'olympus_answer') await fixture.sendCleanModelRequest();
        });
        const outcome = await fixture.run();
        assert.deepEqual(
          outcome.record?.asks.results.map(({ evidence }) => evidence),
          ['pass', 'pass'],
          outcome.stderr,
        );
        assert.equal(requests.length, minimum, 'only the deficit is replayed');
        const originals = requests.slice(0, asks.length);
        assert.deepEqual(
          originals.map(({ turn }) => turn.session_id),
          asks.map(({ id }) => id),
        );
        for (const [i, request] of requests.slice(asks.length).entries()) {
          assert.deepEqual(
            request,
            originals[i % originals.length],
            'replay the original inputs and turn in order',
          );
        }
        const row = outcome.record?.targets.find((entry) => entry.id === id) as TimingRow;
        assert.equal(row.sample_count, requests.length);
        assert.equal(row.distinct_call_count, originals.length);
        assert.equal(row.unanswered_count, 0);
        assert.equal(typeof row.measured, 'number');
        if (tool === 'olympus_answer') {
          assert.equal(outcome.record?.must_hold.find(({ id }) => id === 'P9')?.status, 'pass');
        }
      } finally {
        await fixture.close();
      }
    }),
  );

  test(id + ' never samples an invalid graded reply', () =>
    withArchive(async (archive) => {
      const fixture = await makeRunFixture(archive);
      try {
        const ask = fixture.askDoc.asks.find(
          (row) => !row.follow_up && !row.paginate && row.expected_first_tool === tool,
        )!;
        await fixture.selectAsks([ask]);
        let attempts = 0;
        fixture.setBeforeEngine(async (request) => {
          if (new URL(request.url).pathname !== route) return;
          attempts++;
          if (tool === 'olympus_answer') await fixture.sendCleanModelRequest();
          return Response.json({ status: 'done', items: false });
        });
        const outcome = await fixture.run();
        assert.equal(attempts, 1, outcome.stderr);
        assert.equal(outcome.record?.asks.results[0]?.evidence, 'fail', outcome.stderr);
        const row = outcome.record?.targets.find((entry) => entry.id === id);
        assert.deepEqual([row?.measured, row?.sample_count], [null, 0]);
      } finally {
        await fixture.close();
      }
    }),
  );
}

test('a follow-up cannot seed timing for a kind with no passed first call', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      const ask = fixture.askDoc.asks.find(
        (row) =>
          row.expected_first_tool === 'olympus_search' &&
          row.follow_up?.expected_first_tool === 'olympus_list',
      )!;
      await fixture.selectAsks([{ ...ask, paginate: false }]);
      let listCalls = 0;
      fixture.setBeforeEngine(async (request) => {
        if (new URL(request.url).pathname === ENGINE_V1_ROUTES.verbList) listCalls++;
      });
      const outcome = await fixture.run();
      assert.equal(outcome.record?.asks.results[0]?.evidence, 'pass', outcome.stderr);
      assert.equal(listCalls, 1, 'the grader does not replay the follow-up');
      const search = outcome.record?.targets.find(({ id }) => id === 'P3');
      assert.equal(
        search?.sample_count,
        MILESTONE_TARGETS.find(({ id }) => id === 'P3')!.min_samples,
      );
      assert.equal(outcome.record?.targets.find(({ id }) => id === 'P1')?.status === 'pass', false);
    } finally {
      await fixture.close();
    }
  }));

test('the timing pass counts unanswered repeats and does not retry them to reach the minimum', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      await fixture.selectAsks(
        latency.map(
          ([, tool]) =>
            fixture.askDoc.asks.find(
              (row) => !row.follow_up && !row.paginate && row.expected_first_tool === tool,
            )!,
        ),
      );
      await handInExternalReceipts(fixture);
      let lists = 0;
      fixture.setBeforeEngine(async (request) => {
        const route = new URL(request.url).pathname;
        if (route === ENGINE_V1_ROUTES.verbAnswer) await fixture.sendCleanModelRequest();
        if (route !== ENGINE_V1_ROUTES.verbList || ++lists === 1) return;
        if (lists === 2) return Response.json({ status: 'done', items: false });
        // Valid but wrong evidence. Timing calls only need an answer.
        const { turn } = await request.json();
        const body = fixture.replies[turn.session_id]!.body;
        return Response.json({ ...body, items: [], total_matching: 0 });
      });
      const outcome = await fixture.run();
      const list = MILESTONE_TARGETS.find(({ id }) => id === 'P1')!;
      assert.equal(outcome.record?.asks.results[0]?.evidence, 'pass', outcome.stderr);
      assert.equal(lists, list.min_samples, 'one failed repeat does not change the call budget');
      const row = outcome.record?.targets.find(({ id }) => id === list.id) as TimingRow;
      assert.deepEqual(
        [row.sample_count, row.distinct_call_count, row.unanswered_count],
        [lists - 1, 1, 1],
      );
      assert.equal(outcome.record?.verdict, 'incomplete');
      assert.equal(outcome.code, 2);
    } finally {
      await fixture.close();
    }
  }));

test('one list ask is incomplete for exactly the other timing kinds and absent receipts', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      await fixture.selectAsks([
        fixture.askDoc.asks.find(
          (ask) => ask.expected_first_tool === 'olympus_list' && !ask.follow_up && !ask.paginate,
        )!,
      ]);
      const outcome = await fixture.run();
      assert.equal(outcome.code, 2, outcome.stderr);
      assert.equal(outcome.record?.verdict, 'incomplete');
      assert.ok(outcome.record, outcome.stderr);
      const missing = [
        ...latency.slice(1).map(([id]) => id),
        ...externalTargets.map(({ id }) => id),
      ].sort();
      assert.deepEqual(
        outcome.record.targets
          .filter(({ measured }) => measured === null)
          .map(({ id }) => id)
          .sort(),
        missing,
      );
      const decision = validateMilestoneRecord(outcome.record, {
        repoRoot: resolve(grader, '../../..'),
      });
      assert.deepEqual(decision.errors, []);
      assert.deepEqual(
        [...new Set(decision.incomplete.map((reason) => reason.split(':').at(-1)))].sort(),
        missing,
      );
    } finally {
      await fixture.close();
    }
  }));

test('a grader:asks receipt earns no samples even when its run and checkout match', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      await fixture.selectAsks([
        fixture.askDoc.asks.find(
          (ask) => ask.expected_first_tool === 'olympus_answer' && !ask.follow_up,
        )!,
      ]);
      const list = MILESTONE_TARGETS.find(({ id }) => id === 'P1')!;
      const receipt = await writeReceipt(fixture, list, {
        target_id: list.id,
        run_id: fixture.runId,
        commit_sha: checkoutCommit,
        producer: 'grader:asks',
        samples: Array.from({ length: list.min_samples }, () => 1),
      });
      await writeJson(fixture.evidenceFile, { targets: [receipt] });
      const outcome = await fixture.run();
      assert.equal(outcome.record?.asks.results[0]?.evidence, 'pass', outcome.stderr);
      const row = outcome.record?.targets.find(({ id }) => id === list.id);
      assert.deepEqual(
        [row?.measured, row?.sample_count, row?.status === 'pass'],
        [null, 0, false],
      );
    } finally {
      await fixture.close();
    }
  }));

for (const field of ['target_id', 'run_id', 'commit_sha', 'producer', 'samples'] as const) {
  test('an external receipt is unmeasured when ' + field + ' is absent or wrong', () =>
    withArchive(async (archive) => {
      const fixture = await makeRunFixture(archive);
      try {
        await fixture.selectAsks([
          fixture.askDoc.asks.find(
            (ask) => ask.expected_first_tool === 'olympus_answer' && !ask.follow_up,
          )!,
        ]);
        const target = externalTargets.find(({ id }) => id === 'P5')!;
        const accepted: string[] = [];
        for (const [label, value] of [
          ['absent', undefined],
          ['wrong', 'unrelated'],
        ] as const) {
          const receipt = await writeReceipt(fixture, target, {
            ...evidenceReceipt(fixture, target),
            [field]: value,
          });
          await writeJson(fixture.evidenceFile, { targets: [receipt] });
          const outcome = await fixture.run();
          assert.ok(outcome.record, outcome.stderr);
          assert.equal(outcome.code, 2, outcome.stderr);
          const row = outcome.record.targets.find(({ id }) => id === target.id);
          assert.ok(row);
          if (row.measured !== null || row.sample_count !== 0 || row.status === 'pass')
            accepted.push(label);
        }
        assert.deepEqual(accepted, [], 'refuse checksummed receipts with invalid ' + field);
      } finally {
        await fixture.close();
      }
    }),
  );
}
