import assert from 'node:assert/strict';
import { test } from '../../../testkit.ts';
import { MILESTONE_TARGETS } from '../record.ts';
import { buildPracticeStub } from './practice-replies.ts';
import { type Mutation, replyMutations } from './reply-mutations.ts';
import {
  makeRunFixture,
  readArchivePapers,
  rssSamples,
  transcriptFor,
  withArchive,
  writeJson,
} from './run-fixture.ts';

type Fixture = Awaited<ReturnType<typeof makeRunFixture>>;

// Each case writes its own copies of these generated papers before starting the CLI.
const papers = await withArchive(readArchivePapers);
const newFixture = () => makeRunFixture(papers);

async function prepareControl(fixture: Fixture) {
  await fixture.selectAsks(fixture.askDoc.asks);
  // Synthetic receipts supply the other inputs for the current CLI's exit-0
  // control. The separate sampling suite checks whether receipts earn credit.
  const targets = await Promise.all(
    MILESTONE_TARGETS.map(async ({ id, min_samples, min_window_sec }) => {
      const source_file = fixture.path(id + '.receipt.json');
      const payload = JSON.stringify({ fixture_target: id });
      await Bun.write(source_file, payload);
      return {
        id,
        source_file,
        status: 'pass',
        sha256: new Bun.CryptoHasher('sha256').update(payload).digest('hex'),
        sample_count: min_samples,
        ...(min_window_sec === undefined ? {} : { duration_sec: min_window_sec }),
      };
    }),
  );
  const evidence = { targets };
  await writeJson(fixture.evidenceFile, evidence);
  return evidence;
}

test('the unmutated archive grades every ask and exits zero through the CLI', async () => {
  const fixture = await newFixture();
  try {
    await prepareControl(fixture);
    const control = await fixture.run();
    assert.equal(control.code, 0, control.stderr || JSON.stringify(control.record?.must_hold));
    assert.deepEqual(
      control.record?.asks.results.map(({ id, evidence }) => [id, evidence]),
      fixture.askDoc.asks.map(({ id }) => [id, 'pass']),
    );
  } finally {
    await fixture.close();
  }
});

const inputMutations = {
  'run configuration': (f: Fixture) => f.positional({ ...f.config, engine_url: false }),
  'authentication token': async (f: Fixture) => {
    await Bun.write(f.config.token_file, 'wrong-synthetic-token');
    return f.run();
  },
  'models document': async (f: Fixture) => {
    const models = await Bun.file(f.modelFile).json();
    await writeJson(f.modelFile, { ...models, unexpected_field: true });
    return f.run();
  },
  'asks document': async (f: Fixture) => {
    await writeJson(f.asksFile, { ...f.askDoc, asks: [...f.askDoc.asks, f.askDoc.asks[0]] });
    return f.run();
  },
  manifest: async (f: Fixture) => {
    await writeJson(f.manifestFile, { ...f.manifest, seed: false });
    return f.run();
  },
  'canaries document': async (f: Fixture) => {
    const { canaries } = f.canaryDoc;
    await writeJson(f.canariesFile, { ...f.canaryDoc, canaries: [...canaries, canaries[0]] });
    return f.run();
  },
  transcript: async (f: Fixture) => {
    const transcript = transcriptFor(f.askDoc.asks);
    await writeJson(f.transcriptFile, [...transcript, transcript[0]]);
    return f.run();
  },
  'RSS samples': async (f: Fixture) => {
    const samples = rssSamples();
    await writeJson(f.rssFile, [...samples, samples[0]]);
    return f.run();
  },
  ceilings: async (f: Fixture) => {
    await writeJson(f.ceilingsFile, { 'v2/proving-ground': false });
    return f.run();
  },
  'P10 receipt': async (f: Fixture) => {
    await writeJson(f.p10File, { ...f.p10, test_file: false });
    return f.run();
  },
  'target evidence': async (f: Fixture, evidence: Awaited<ReturnType<typeof prepareControl>>) => {
    await writeJson(f.evidenceFile, { targets: [...evidence.targets, evidence.targets[0]] });
    return f.run();
  },
};

for (const [label, mutate] of Object.entries(inputMutations)) {
  test('the CLI rejects a malformed ' + label + ' with an exit-zero control', async () => {
    const fixture = await newFixture();
    try {
      const evidence = await prepareControl(fixture);
      const control = await fixture.run();
      assert.equal(control.code, 0, control.stderr);
      const mutant = await mutate(fixture, evidence);
      assert.ok(
        mutant.code === 1 || mutant.code === 2,
        label + ' unexpectedly exited ' + mutant.code,
      );
    } finally {
      await fixture.close();
    }
  });
}

test('a checksummed receipt for a different target cannot keep the CLI at exit zero', async () => {
  const fixture = await newFixture();
  try {
    const evidence = await prepareControl(fixture);
    const control = await fixture.run();
    assert.equal(control.code, 0, control.stderr);
    const wrongReceipt = evidence.targets.find(({ id }) => id === 'P16')!;
    await writeJson(fixture.evidenceFile, {
      targets: evidence.targets.map((row) =>
        row.id === 'P5'
          ? { ...row, source_file: wrongReceipt.source_file, sha256: wrongReceipt.sha256 }
          : row,
      ),
    });
    const mutant = await fixture.run();
    assert.ok(mutant.code === 1 || mutant.code === 2, 'P5 accepted the wrong target receipt');
  } finally {
    await fixture.close();
  }
});

type ReplyCase = { askId: string; turnId: string; mutation: Mutation };

// One mutant per ask per CLI invocation lets the record show which mutant
// escaped, even when some other ask already made the overall run fail.
const archiveAsks: Fixture['askDoc'] = JSON.parse(papers['asks.practice.json']);
const manifest: Fixture['manifest'] = JSON.parse(papers['manifest.json']);
const mutationAsks = archiveAsks.asks.map((ask) => ({ ...ask, paginate: false }));
const { replies } = buildPracticeStub(mutationAsks, manifest.item_texts);
const rounds: ReplyCase[][] = [];
const manifestCases: ReplyCase[] = [];

for (const ask of mutationAsks) {
  const turns = [{ id: ask.id, checks: ask.checks }];
  if (ask.follow_up) turns.push({ id: ask.id + ':followup', checks: ask.follow_up.checks });
  let round = 0;
  for (const { id, checks } of turns) {
    for (const mutation of replyMutations(replies[id]!.body, checks, manifest.item_texts)) {
      const row = { askId: ask.id, turnId: id, mutation };
      if (mutation.textPatch) {
        manifestCases.push(row);
      } else {
        (rounds[round++] ??= []).push(row);
      }
    }
  }
}

async function checkReplyCases(cases: readonly ReplyCase[], mutateManifest = false) {
  const fixture = await newFixture();
  try {
    await prepareControl(fixture);
    const mutantAsks = mutationAsks
      .filter(({ id }) => !mutateManifest || id === cases[0]?.askId)
      .map((ask) => {
        // A bad primary reply can remove the mandatory IDs for a chained call.
        // Test that reply on its own; follow-up mutants keep the full chain.
        if (cases.some(({ turnId }) => turnId === ask.id)) {
          const { follow_up: _followUp, ...primary } = ask;
          return primary;
        }
        return ask;
      });
    await fixture.selectAsks(mutantAsks);
    const setBody = (turnId: string, body: Record<string, unknown>) => {
      const original = fixture.replies[turnId]!;
      const { coverage, facets } = original.body;
      fixture.replies[turnId] = {
        ...original,
        body: { ...body, ...(coverage ? { coverage } : {}), ...(facets ? { facets } : {}) },
      };
    };
    const controls = cases.filter(({ mutation }) => mutation.control !== undefined);
    if (controls.length) {
      for (const { turnId, mutation } of controls) setBody(turnId, mutation.control!);
      const baseline = await fixture.run();
      assert.equal(baseline.code, 0, baseline.stderr);
    }
    for (const { turnId, mutation } of cases) {
      setBody(turnId, mutation.body);
      if (mutation.textPatch) {
        await writeJson(fixture.manifestFile, {
          ...fixture.manifest,
          item_texts: { ...fixture.manifest.item_texts, ...mutation.textPatch },
        });
      }
    }
    const result = await fixture.run();
    assert.ok(result.record, result.stderr);
    const outcomes = new Map(result.record.asks.results.map(({ id, evidence }) => [id, evidence]));
    const escaped = cases.flatMap(({ askId, turnId, mutation }) =>
      outcomes.get(askId) === 'fail'
        ? []
        : [turnId + ': ' + mutation.name + ' (' + outcomes.get(askId) + ')'],
    );
    assert.deepEqual(escaped, [], 'each applicable mutant must fail its own ask through the CLI');
    assert.ok(result.code === 1 || result.code === 2, 'mutation run exited ' + result.code);
  } finally {
    await fixture.close();
  }
}

for (const [index, cases] of rounds.entries()) {
  test('archive reply mutation round ' + (index + 1) + ' fails through the CLI', () =>
    checkReplyCases(cases),
  );
}
for (const row of manifestCases) {
  test(row.turnId + ' rejects ' + row.mutation.name + ' through the CLI', () =>
    checkReplyCases([row], true),
  );
}
