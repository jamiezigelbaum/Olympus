import assert from 'node:assert/strict';
import { unlink } from 'node:fs/promises';
import { test } from '../../../testkit.ts';
import {
  evidenceReceipt,
  externalTargets,
  handInExternalReceipts,
  makeRunFixture,
  withArchive,
  writeJson,
  writeReceipt,
  rssSamples,
  transcriptFor,
} from './run-fixture.ts';

test('Wall 4: a failed must-hold receipt takes precedence over incomplete evidence', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      await fixture.selectAsks([fixture.askDoc.asks[0]!]);
      await writeJson(fixture.p10File, { ...fixture.p10, status: 'fail' });
      const outcome = await fixture.run();
      assert.equal(
        outcome.record?.must_hold.find(({ id }) => id === 'P10')?.status,
        'fail',
        outcome.stderr,
      );
      assert.equal(outcome.code, 1, 'P10 was recorded as failed');
    } finally {
      await fixture.close();
    }
  }));

for (const spec of externalTargets) {
  test('Wall 4: ' + spec.id + ' requires its receipt, checksum and minimum evidence', () =>
    withArchive(async (archive) => {
      const fixture = await makeRunFixture(archive);
      try {
        await fixture.selectAsks(
          ['olympus_list', 'olympus_read', 'olympus_search', 'olympus_answer'].map(
            (tool) =>
              fixture.askDoc.asks.find(
                (row) => row.expected_first_tool === tool && !row.follow_up && !row.paginate,
              )!,
          ),
        );
        const { targets } = await handInExternalReceipts(fixture);
        const row = targets.find(({ id }) => id === spec.id)!;
        const others = targets.filter(({ id }) => id !== spec.id);
        const receipt = evidenceReceipt(fixture, spec);
        const control = await fixture.run();
        const controlRow = control.record?.targets.find(({ id }) => id === spec.id);
        assert.equal(controlRow?.sample_count, receipt.samples.length, control.stderr);

        const short = await writeReceipt(fixture, spec, {
          ...receipt,
          samples: receipt.samples.slice(1),
        });
        await writeJson(fixture.evidenceFile, { targets: [...others, short] });
        const belowMinimum = await fixture.run();
        assert.equal(belowMinimum.record?.verdict, 'incomplete', belowMinimum.stderr);
        assert.equal(belowMinimum.code, 2, 'below minimum samples are incomplete');

        if (spec.min_window_sec !== undefined) {
          const shortWindow = spec.min_window_sec - 1;
          const shortened = await writeReceipt(fixture, spec, {
            ...receipt,
            samples: rssSamples(spec.min_samples, shortWindow),
          });
          await writeJson(fixture.evidenceFile, {
            targets: [...others, { ...shortened, duration_sec: shortWindow }],
          });
          const belowWindow = await fixture.run();
          assert.equal(belowWindow.record?.verdict, 'incomplete', belowWindow.stderr);
          assert.equal(belowWindow.code, 2, 'below minimum window is incomplete');
        }

        const failed = await writeReceipt(fixture, spec, receipt, 'fail');
        await writeJson(fixture.evidenceFile, { targets: [...others, failed] });
        const failure = await fixture.run();
        assert.equal(failure.record?.verdict, 'fail', failure.stderr);
        assert.equal(failure.code, 1);

        for (const mutation of ['changed byte', 'missing file', 'missing row'] as const) {
          if (mutation === 'changed byte')
            await Bun.write(row.source_file, JSON.stringify(receipt));
          if (mutation === 'missing file') await unlink(row.source_file);
          await writeJson(fixture.evidenceFile, {
            targets: mutation === 'missing row' ? others : targets,
          });
          const outcome = await fixture.run();
          if (mutation === 'missing file') {
            assert.equal(outcome.code, 2, outcome.stderr);
            assert.equal(outcome.record, null, 'a missing named receipt stops before output');
            assert.ok(outcome.stderr.includes(row.source_file), outcome.stderr);
            continue;
          }
          assert.equal(outcome.record?.verdict, 'incomplete', mutation + ' ' + outcome.stderr);
          assert.equal(outcome.code, 2, mutation);
          assert.equal(
            outcome.record?.targets.find(({ id }) => id === spec.id)?.measured,
            null,
            mutation,
          );
        }
        assert.equal(control.code, 0, control.stderr);
      } finally {
        await fixture.close();
      }
    }),
  );
}

test('Wall 4: P20 is unmeasured when the transcript has no list/read turns', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      const tools = ['olympus_list', 'olympus_read', 'olympus_search', 'olympus_answer'];
      const asks = tools.map(
        (tool) =>
          fixture.askDoc.asks.find(
            (ask) => ask.expected_first_tool === tool && !ask.follow_up && !ask.paginate,
          )!,
      );
      await fixture.selectAsks(asks);
      await handInExternalReceipts(fixture);
      const control = await fixture.run();
      assert.equal(control.code, 0, control.stderr);
      const p20 = (run: typeof control) => run.record?.targets.find(({ id }) => id === 'P20');
      assert.deepEqual([p20(control)?.measured, p20(control)?.sample_count], [1, 2]);

      // Retain transcript evidence for other tools, and keep every other target measured.
      await writeJson(fixture.transcriptFile, transcriptFor(asks.slice(2)));
      const mutant = await fixture.run([], {
        ...fixture.config,
        output_dir: fixture.path('mutant-output'),
      });
      assert.deepEqual(
        [p20(mutant)?.measured, p20(mutant)?.sample_count],
        [null, 0],
        mutant.stderr,
      );
      assert.deepEqual(
        mutant.record?.targets.filter(({ status }) => status !== 'pass').map(({ id }) => id),
        ['P20'],
      );
      assert.equal(mutant.record?.verdict, 'incomplete', mutant.stderr);
      assert.equal(mutant.code, 2);
    } finally {
      await fixture.close();
    }
  }));
