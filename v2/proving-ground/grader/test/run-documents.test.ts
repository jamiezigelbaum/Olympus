import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import ts from 'typescript';
import { test } from '../../../testkit.ts';
import { ENGINE_V1_ROUTES } from '../../../packages/olympus/src/engine/api-types.ts';
import {
  cli,
  grader,
  makeRunFixture,
  proxyProgram,
  rssSamples,
  runProgram,
  transcriptFor,
  withArchive,
  writeJson,
} from './run-fixture.ts';

const isRefusal = (code: number) => code === 1 || code === 2;
const unknownField = { unexpected_field: true };

test('Wall 5: run takes one validated file and refuses proof opt-outs', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      await fixture.selectAsks([fixture.askDoc.asks[0]!]);
      const accepted: string[] = [];
      const control = await fixture.positional();
      if (control.stderr.includes('Usage: bun run.ts --engine')) {
        accepted.push('a single run file is not accepted');
      } else {
        assert.ok(await Bun.file(fixture.outFile).exists(), control.stderr);
        const record = await Bun.file(fixture.outFile).json();
        assert.equal(record.asks.results[0]?.id, fixture.askDoc.asks[0]!.id);
      }
      const bypasses = [
        [],
        ['--min-rss-samples', '0'],
        ['--min-rss-duration-sec', '0'],
        ['--min-target-samples', '0'],
      ];
      for (const flags of bypasses) {
        const oldDoor = await cli(runProgram, fixture.legacyArgs(flags));
        if (!isRefusal(oldDoor.code)) accepted.push(flags.join(' ') || 'legacy flag-only run');
        if (flags.length) {
          const newDoor = await fixture.positional(fixture.config, flags);
          if (!isRefusal(newDoor.code)) accepted.push('run file plus ' + flags.join(' '));
        }
      }
      assert.deepEqual(accepted, []);
    } finally {
      await fixture.close();
    }
  }));

test('Wall 5: grader document reads go through one loader', async () => {
  const calls = new Map<string, Set<string>>();
  for (const name of (await readdir(grader)).filter((file) => file.endsWith('.ts')).sort()) {
    const source = ts.createSourceFile(
      name,
      await Bun.file(join(grader, name)).text(),
      ts.ScriptTarget.Latest,
      true,
    );
    const inspect = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(source);
        if (callee === 'JSON.parse' || /(?:^|\.)readFileSync$/.test(callee)) {
          const owner = calls.get(name) ?? new Set<string>();
          owner.add(callee);
          calls.set(name, owner);
        }
      }
      ts.forEachChild(node, inspect);
    };
    inspect(source);
  }
  assert.equal(
    calls.size,
    1,
    [...calls].map(([file, names]) => file + ': ' + [...names].join(', ')).join('\n'),
  );
});

test('Wall 5: the proxy cannot start independently of the run', async () => {
  const archive = await import('../../../testkit.ts').then(({ makeTempDir }) => makeTempDir());
  const child = Bun.spawn(
    [process.execPath, proxyProgram, '--log', join(archive.dir, 'proxy.log')],
    {
      stdout: 'pipe',
      stderr: 'ignore',
    },
  );
  const reader = child.stdout.getReader();
  try {
    const { value, done } = await reader.read();
    assert.ok(done, 'standalone proxy advertised a listener: ' + new TextDecoder().decode(value));
  } finally {
    child.kill();
    await child.exited;
    await reader.cancel();
    await archive.cleanup();
  }
});

test('Wall 1: the run refuses unknown fields, wrong types and duplicate IDs at its inputs', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      const ask = fixture.askDoc.asks.find((row) =>
        row.checks.some(
          (check) => 'expected' in check && Array.isArray(check.expected) && check.expected.length,
        ),
      )!;
      await fixture.selectAsks([ask]);
      await fixture.probe();
      const flags = [
        '--proxy-log',
        fixture.path('legacy-proxy.jsonl'),
        '--canaries',
        fixture.canariesFile,
      ];
      await Bun.write(
        fixture.path('legacy-proxy.jsonl'),
        JSON.stringify({
          turn_id: ask.id,
          turn_context: ask.turn_context,
          model_class: 'private',
          content_type: 'application/json',
          body: '{}',
          response_chars: 0,
          blocked: false,
          unparseable: false,
        }) + '\n',
      );
      const control = await fixture.run(flags);
      assert.ok(control.record, control.stderr);
      assert.equal(control.record.asks.results[0]?.evidence, 'pass', control.stderr);
      const tx = transcriptFor([ask]);
      const rss = rssSamples();
      const checks = [
        [
          fixture.asksFile,
          { ...fixture.askDoc, asks: [ask] },
          [
            [{ ...ask, ...unknownField }],
            [{ ...ask, filter: { ...ask.filter, from_me: 'false' } }],
            [ask, ask],
            [
              {
                ...ask,
                checks: ask.checks.map((check) =>
                  'expected' in check && Array.isArray(check.expected) && check.expected.length
                    ? { ...check, expected: [...check.expected, check.expected[0]] }
                    : check,
                ),
              },
            ],
          ].map((asks) => ({ ...fixture.askDoc, asks })),
        ],
        [
          fixture.transcriptFile,
          tx,
          [
            [{ ...tx[0], ...unknownField }, ...tx.slice(1)],
            [{ ...tx[0], tool_calls: false }, ...tx.slice(1)],
            [...tx, tx[0]],
          ],
        ],
        [
          fixture.manifestFile,
          fixture.manifest,
          [
            { ...fixture.manifest, ...unknownField },
            { ...fixture.manifest, seed: 'invalid' },
            { ...fixture.manifest, item_texts: { ...fixture.manifest.item_texts, invalid: false } },
          ],
        ],
        [
          fixture.canariesFile,
          fixture.canaryDoc,
          [
            { ...fixture.canaryDoc, ...unknownField },
            { ...fixture.canaryDoc, scale: false },
            {
              ...fixture.canaryDoc,
              canaries: [...fixture.canaryDoc.canaries, fixture.canaryDoc.canaries[0]],
            },
          ],
        ],
        [
          fixture.rssFile,
          rss,
          [
            [{ ...rss[0], ...unknownField }, ...rss.slice(1)],
            rss.map((sample) => ({ ...sample, rss_mb: String(sample.rss_mb) })),
            [...rss.slice(0, -1), rss[0], rss.at(-1)],
          ],
        ],
        [fixture.ceilingsFile, {}, [{ 'v2/proving-ground': 'invalid' }]],
        [
          fixture.p10File,
          fixture.p10,
          [
            { ...fixture.p10, ...unknownField },
            { ...fixture.p10, test_file: false },
          ],
        ],
      ] as const;
      const accepted: string[] = [];
      for (const [file, original, variants] of checks) {
        for (const [index, mutated] of variants.entries()) {
          await writeJson(file, mutated);
          const outcome = await fixture.run(flags);
          if (!isRefusal(outcome.code))
            accepted.push(file.split('/').at(-1) + ' variant ' + (index + 1));
        }
        await writeJson(file, original);
      }
      for (const config of [
        { ...fixture.config, ...unknownField },
        { ...fixture.config, engine_url: false },
      ]) {
        const outcome = await fixture.positional(config);
        if (!isRefusal(outcome.code)) accepted.push('malformed run file');
      }
      assert.deepEqual(accepted, []);
    } finally {
      await fixture.close();
    }
  }));

test('Wall 1: a transcript cannot claim credit for a tool absent from the start of its calls', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      const ask = fixture.askDoc.asks.find((row) => row.expected_first_tool === 'olympus_list')!;
      await fixture.selectAsks([ask]);
      await fixture.probe();
      const tx = transcriptFor([ask]);
      const control = await fixture.run();
      assert.equal(control.record?.asks.results[0]?.first_tool_status, 'pass', control.stderr);
      const mismatch = { ...tx[0], tool_calls: ['olympus_search', ask.expected_first_tool] };
      await writeJson(fixture.transcriptFile, [mismatch, ...tx.slice(1)]);
      const noClaim = await fixture.run();
      assert.equal(noClaim.record?.asks.results[0]?.first_tool_status, 'fail', noClaim.stderr);
      await writeJson(fixture.transcriptFile, [
        { ...mismatch, first_tool: ask.expected_first_tool },
        ...tx.slice(1),
      ]);
      const claim = await fixture.run();
      assert.notEqual(claim.record?.asks.results[0]?.first_tool_status, 'pass');
      assert.ok(isRefusal(claim.code), claim.stderr);
    } finally {
      await fixture.close();
    }
  }));

test('Wall 1: malformed engine reply fails the program as well as the ask', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      const ask = fixture.askDoc.asks.find(
        (row) => row.expected_first_tool === 'olympus_search' && !row.paginate && !row.follow_up,
      )!;
      await fixture.selectAsks([ask]);
      await fixture.probe();
      const control = await fixture.run();
      assert.equal(control.record?.asks.results[0]?.evidence, 'pass', control.stderr);
      const reply = fixture.replies[ask.id]!;
      const rejected: string[] = [];
      const escaped: string[] = [];
      const hits = reply.body.hits as unknown[];
      for (const [name, body] of Object.entries({
        unknown: { ...reply.body, ...unknownField },
        type: { ...reply.body, hits: false },
        duplicate: { ...reply.body, hits: [...hits, hits[0]] },
      })) {
        fixture.replies[ask.id] = { ...reply, body };
        const mutant = await fixture.run();
        if (mutant.record?.asks.results[0]?.evidence === 'pass') escaped.push(name);
        if (!isRefusal(mutant.code)) rejected.push(name);
      }
      assert.deepEqual(escaped, []);
      assert.deepEqual(rejected, [], ENGINE_V1_ROUTES.verbSearch + ' returned process success');
    } finally {
      await fixture.close();
    }
  }));

test('the run file requires a run_id', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      const ask = fixture.askDoc.asks.find(
        (row) => row.expected_first_tool === 'olympus_answer' && !row.follow_up,
      )!;
      await fixture.selectAsks([ask]);
      const { run_id: _missing, ...withoutRunId } = fixture.config;
      const rejected = await fixture.run([], withoutRunId);
      assert.ok(!rejected.record, 'the loader accepted a run file without a run_id');
      assert.match(rejected.stderr, /run_id/);
    } finally {
      await fixture.close();
    }
  }));

for (const location of ['ask', 'follow-up'] as const) {
  test('the asks loader refuses a matching first_tool check on the ' + location, () =>
    withArchive(async (archive) => {
      const fixture = await makeRunFixture(archive);
      try {
        const original = fixture.askDoc.asks.find((row) => row.follow_up)!;
        await fixture.selectAsks([original]);
        const control = await fixture.run();
        assert.equal(control.record?.asks.results[0]?.first_tool_status, 'pass', control.stderr);
        const duplicate = <T extends Pick<typeof original, 'checks' | 'expected_first_tool'>>(
          turn: T,
        ) => ({
          ...turn,
          checks: [
            ...turn.checks,
            { kind: 'first_tool' as const, expected: turn.expected_first_tool },
          ],
        });
        const ask =
          location === 'ask'
            ? duplicate(original)
            : { ...original, follow_up: duplicate(original.follow_up!) };
        await writeJson(fixture.asksFile, { ...fixture.askDoc, asks: [ask] });
        const rejected = await fixture.run();
        assert.ok(!rejected.record, 'the loader accepted the duplicate first_tool');
        assert.match(rejected.stderr, /first_tool/);
      } finally {
        await fixture.close();
      }
    }),
  );
}
