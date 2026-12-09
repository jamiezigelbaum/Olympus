import assert from 'node:assert/strict';
import { test } from '../../../testkit.ts';
import { makeRunFixture, withArchive, writeJson } from './run-fixture.ts';

test('Wall 2: whitespace around an intact span gets credit and cuts through tokens do not', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      const ask = fixture.askDoc.asks.find(
        (row) =>
          row.expected_first_tool === 'olympus_answer' &&
          row.checks.some((check) => check.kind === 'cites_items') &&
          !row.follow_up,
      )!;
      await fixture.selectAsks([ask]);
      await fixture.probe();
      const baseline = fixture.replies[ask.id]!;
      const citations = baseline.body.citations as {
        item_id: string;
        start_char: number;
        end_char: number;
      }[];
      const first = citations[0]!;
      const text = fixture.manifest.item_texts[first.item_id]!;
      const prefix = 'Before  ';
      const suffix = '  After';
      await writeJson(fixture.manifestFile, {
        ...fixture.manifest,
        item_texts: { ...fixture.manifest.item_texts, [first.item_id]: prefix + text + suffix },
      });
      const grade = async (start_char: number, end_char: number) => {
        fixture.replies[ask.id] = {
          ...baseline,
          body: {
            ...baseline.body,
            citations: [{ ...first, start_char, end_char }, ...citations.slice(1)],
          },
        };
        return fixture.run();
      };
      const start = prefix.length - 1;
      const end = prefix.length + text.length + 1;
      const control = await grade(start, end);
      assert.equal(control.record?.asks.results[0]?.evidence, 'pass', control.stderr);
      const accepted: string[] = [];
      for (const [label, begin, finish] of [
        ['prepend one character of the preceding token', start - 2, end],
        ['append one character of the following token', start, end + 2],
      ] as const) {
        const mutant = await grade(begin, finish);
        assert.equal(mutant.record?.asks.results[0]?.evidence, 'fail', mutant.stderr);
        if (mutant.code === 0) accepted.push(label);
      }
      assert.deepEqual(accepted, [], 'invalid citation spans exited as a pass');
    } finally {
      await fixture.close();
    }
  }));
