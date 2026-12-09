import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { test } from '../../../testkit.ts';
import { MILESTONE_TARGETS } from '../record.ts';
import { makeRunFixture, rssSamples, rssSpec, withArchive, writeJson } from './run-fixture.ts';

const digest = (body: string) => createHash('sha256').update(body).digest('hex');

test('Wall 4: a failed must-hold receipt takes precedence over incomplete evidence', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      await fixture.selectAsks([fixture.askDoc.asks[0]!]);
      await fixture.probe();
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

test('Walls 4 and 5: an answer with no model request and only RSS evidence is incomplete', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      await fixture.selectAsks([
        fixture.askDoc.asks.find(
          (ask) => ask.expected_first_tool === 'olympus_answer' && !ask.follow_up,
        )!,
      ]);
      fixture.setBeforeEngine(async () => {});
      await fixture.probe();
      const outcome = await fixture.run();
      assert.ok(outcome.record, outcome.stderr);
      assert.equal(outcome.code, 2, 'missing evidence exited as a pass');
    } finally {
      await fixture.close();
    }
  }));

type Mutation =
  | 'missing row'
  | 'failed result'
  | 'missing file'
  | 'changed byte'
  | 'short samples'
  | 'short window';

for (const spec of MILESTONE_TARGETS) {
  test('Wall 4: ' + spec.id + ' requires its result, file, checksum and minimum evidence', () =>
    withArchive(async (archive) => {
      const fixture = await makeRunFixture(archive);
      try {
        await fixture.selectAsks([
          fixture.askDoc.asks.find(
            (ask) => ask.expected_first_tool === 'olympus_answer' && !ask.follow_up,
          )!,
        ]);
        // Each row has an independent receipt. The payload is synthetic input
        // to the grader, not an assertion about measured product performance.
        const payload = JSON.stringify({ measured: 1 }) + '\n';
        const rows = MILESTONE_TARGETS.map((row) => ({
          id: row.id,
          status: 'pass',
          source_file: fixture.path(row.id + '.json'),
          sha256: digest(payload),
          sample_count: row.min_samples,
          ...(row.min_window_sec === undefined ? {} : { duration_sec: row.min_window_sec }),
        }));
        for (const row of rows) await Bun.write(row.source_file, payload);
        await writeJson(fixture.evidenceFile, { targets: rows });
        await fixture.probe();
        const control = await fixture.run();
        assert.equal(control.code, 0, 'complete control: ' + control.stderr);
        assert.ok(control.record, 'control emitted a record');

        const muts: Mutation[] = [
          'missing row',
          'failed result',
          'missing file',
          'changed byte',
          'short samples',
        ];
        if (spec.min_window_sec !== undefined) muts.push('short window');
        const row = rows.find(({ id }) => id === spec.id)!;
        const passed: Mutation[] = [];
        for (const mutation of muts) {
          const changed = { ...row };
          switch (mutation) {
            case 'failed result':
              changed.status = 'fail';
              break;
            case 'missing file':
              await unlink(row.source_file);
              break;
            case 'changed byte':
              await Bun.write(row.source_file, payload.replace('1', '2'));
              break;
            case 'short samples':
              changed.sample_count--;
              if (spec === rssSpec)
                await writeJson(fixture.rssFile, rssSamples(changed.sample_count));
              break;
            case 'short window':
              changed.duration_sec = spec.min_window_sec! - 1;
              if (spec === rssSpec) {
                await writeJson(
                  fixture.rssFile,
                  rssSamples(spec.min_samples, changed.duration_sec),
                );
              }
              break;
          }
          await writeJson(fixture.evidenceFile, {
            targets: rows.flatMap((original) =>
              original.id !== spec.id ? [original] : mutation === 'missing row' ? [] : [changed],
            ),
          });
          // Legacy CLI can be made to accept short RSS sampling explicitly.
          // The run-file door receives no such override.
          const outcome = await fixture.run(
            spec === rssSpec && mutation === 'short samples' ? ['--min-rss-samples', '0'] : [],
          );
          assert.ok([0, 1, 2].includes(outcome.code), outcome.stderr);
          if (outcome.code === 0) passed.push(mutation);
          await Bun.write(row.source_file, payload);
          await writeJson(fixture.rssFile, rssSamples());
        }
        assert.deepEqual(passed, [], spec.id + ' accepted deficient evidence');
      } finally {
        await fixture.close();
      }
    }),
  );
}
