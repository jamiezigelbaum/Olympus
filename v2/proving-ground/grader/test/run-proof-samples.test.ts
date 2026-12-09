import assert from 'node:assert/strict';
import { ENGINE_V1_ROUTES } from '../../../packages/olympus/src/engine/api-types.ts';
import { test } from '../../../testkit.ts';
import { MILESTONE_TARGETS } from '../record.ts';
import { makeRunFixture, withArchive, writeJson } from './run-fixture.ts';

const list = MILESTONE_TARGETS.find(({ id }) => id === 'P1')!;

const latency = [
  ['P1', 'olympus_list', ENGINE_V1_ROUTES.verbList],
  ['P2', 'olympus_read', ENGINE_V1_ROUTES.verbRead],
  ['P3', 'olympus_search', ENGINE_V1_ROUTES.verbSearch],
  ['P4', 'olympus_answer', ENGINE_V1_ROUTES.verbAnswer],
] as const;

for (const [target, tool, route] of latency) {
  test(target + ' has no timing samples after a call with an invalid reply', () =>
    withArchive(async (archive) => {
      const fixture = await makeRunFixture(archive);
      try {
        const ask = fixture.askDoc.asks.find(
          (row) => !row.follow_up && !row.paginate && row.expected_first_tool === tool,
        )!;
        await fixture.selectAsks([ask]);
        let attempts = 0;
        let invalid = false;
        fixture.setBeforeEngine(async (request) => {
          if (new URL(request.url).pathname !== route) return;
          attempts++;
          if (tool === 'olympus_answer') await fixture.sendCleanModelRequest();
          if (invalid) return Response.json({ status: 'done', items: false });
        });
        const control = await fixture.run();
        assert.equal(control.record?.asks.results[0]?.evidence, 'pass', control.stderr);
        const measured = control.record?.targets.find(({ id }) => id === target);
        assert.equal(attempts, 1);
        assert.equal(measured?.sample_count, attempts);
        assert.equal(typeof measured?.measured, 'number');

        attempts = 0;
        invalid = true;
        const outcome = await fixture.run();
        assert.equal(attempts, 1, outcome.stderr);
        assert.equal(outcome.record?.asks.results[0]?.evidence, 'fail', outcome.stderr);
        const row = outcome.record?.targets.find(({ id }) => id === target);
        assert.deepEqual(
          [row?.measured, row?.sample_count, row?.status === 'pass'],
          [null, 0, false],
          'latency must be unmeasured without a valid reply',
        );
      } finally {
        await fixture.close();
      }
    }),
  );
}

test('P1 cannot claim a list measurement when no list call was made', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      const ask = fixture.askDoc.asks.find(
        (row) => !row.follow_up && row.expected_first_tool === 'olympus_answer',
      )!;
      await fixture.selectAsks([ask]);
      const unrelated = fixture.path('unrelated.json');
      const payload = JSON.stringify({ unrelated: true });
      await Bun.write(unrelated, payload);
      await writeJson(fixture.evidenceFile, {
        targets: [
          {
            id: list.id,
            status: 'pass',
            source_file: unrelated,
            sha256: new Bun.CryptoHasher('sha256').update(payload).digest('hex'),
            sample_count: list.min_samples,
          },
        ],
      });
      const outcome = await fixture.run();
      assert.equal(outcome.record?.asks.results[0]?.evidence, 'pass', outcome.stderr);
      const row = outcome.record?.targets.find(({ id }) => id === list.id);
      assert.deepEqual(
        [row?.measured, row?.sample_count, row?.status === 'pass'],
        [null, 0, false],
        'list latency must be unmeasured without a list call',
      );
    } finally {
      await fixture.close();
    }
  }));

test('P1 counts a real list follow-up even when the first tool is search', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      const ask = fixture.askDoc.asks.find(
        (row) =>
          row.expected_first_tool === 'olympus_search' &&
          row.follow_up?.expected_first_tool === 'olympus_list',
      )!;
      await fixture.selectAsks([{ ...ask, paginate: false }]);
      let calls = 0;
      fixture.setBeforeEngine(async (request) => {
        if (new URL(request.url).pathname === ENGINE_V1_ROUTES.verbList) calls++;
      });
      const outcome = await fixture.run();
      assert.equal(calls, 1, outcome.stderr);
      assert.equal(outcome.record?.asks.results[0]?.evidence, 'pass', outcome.stderr);
      const row = outcome.record?.targets.find(({ id }) => id === list.id);
      assert.equal(row?.sample_count, calls, 'the completed follow-up is a list sample');
      assert.equal(typeof row?.measured, 'number');
    } finally {
      await fixture.close();
    }
  }));

test('external targets refuse a checksummed file from no target, run or producer', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      const external = MILESTONE_TARGETS.filter(
        ({ source_file }) => source_file.endsWith('.json') && source_file !== 'rss-log.json',
      );
      assert.ok(external.length);
      const ask = fixture.askDoc.asks.find(
        (row) => row.expected_first_tool === 'olympus_answer' && !row.follow_up,
      )!;
      await fixture.selectAsks([ask]);
      const unrelated = fixture.path('unrelated.json');
      const payload = JSON.stringify({ unrelated: true });
      await Bun.write(unrelated, payload);
      const sha256 = new Bun.CryptoHasher('sha256').update(payload).digest('hex');
      await writeJson(fixture.evidenceFile, {
        targets: external.map(({ id, min_samples }) => ({
          id,
          status: 'pass',
          source_file: unrelated,
          sha256,
          sample_count: min_samples,
        })),
      });
      const outcome = await fixture.run();
      assert.ok(outcome.record, outcome.stderr);
      const accepted = outcome.record.targets
        .filter((row) => external.some(({ id }) => row.id === id))
        .filter((row) => row.status === 'pass' || row.measured !== null || row.sample_count !== 0)
        .map(({ id, status, measured, sample_count }) => ({ id, status, measured, sample_count }));
      assert.deepEqual(accepted, [], 'a checksum cannot establish who measured what or when');
    } finally {
      await fixture.close();
    }
  }));
