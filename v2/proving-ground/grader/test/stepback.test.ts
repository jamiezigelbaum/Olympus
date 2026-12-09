import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { LimitName } from '../../../packages/memory-core/src/limits.ts';
import { LEVEL_SECRET } from '../../../packages/memory-core/src/types.ts';
import { ENGINE_V1_ROUTES } from '../../../packages/olympus/src/engine/api-types.ts';
import { afterAll, beforeAll, makeTempDir, test } from '../../../testkit.ts';
import type { PracticeAsk } from '../../archive/asks.ts';
import { generateTestArchive } from './archive-fixture.ts';
import type { CanaryEntry } from '../../archive/world.ts';
import { buildTurn, EngineClient } from '../engine-client.ts';
import { gradeAsks, loadAsks, loadTranscript } from '../grade.ts';
import { auditProxyLog, startRecordingProxy } from '../proxy.ts';
import { buildMilestoneRecord, validateMilestoneRecord } from '../record.ts';
import { buildPracticeStub } from './practice-replies.ts';
import { startStubEngine } from './stub-engine.ts';

const token = 'grader-test-token';
const limits = {
  PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN: 1,
  PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS: 100, // number-ok: advertised fixture limit
} satisfies Partial<Record<LimitName, number>>;
type ArchiveAsks = { schema_version: number; asks: PracticeAsk[] };
type Texts = Record<string, string>;

let work: Awaited<ReturnType<typeof makeTempDir>>;
let askFile: ArchiveAsks;
let itemTexts: Texts;
let canaries: CanaryEntry[];
let tokenFile: string;

beforeAll(async () => {
  work = await makeTempDir('olympus-lh-stepback-');
  const archive = join(work.dir, 'archive');
  generateTestArchive({ seed: 42, outDir: archive, scale: 'small' }); // number-ok: fixture seed
  askFile = await Bun.file(join(archive, 'asks.practice.json')).json();
  ({ item_texts: itemTexts } = await Bun.file(join(archive, 'manifest.json')).json());
  ({ canaries } = await Bun.file(join(archive, 'canaries.json')).json());
  tokenFile = join(work.dir, 'token');
  await Bun.write(tokenFile, token);
});

afterAll(async () => {
  await work?.cleanup();
});

async function onDisk(name: string, value: unknown): Promise<unknown> {
  const path = join(work.dir, name);
  await Bun.write(path, JSON.stringify(value));
  return Bun.file(path).json();
}

function accepted(load: (input: unknown) => unknown, input: unknown): boolean {
  try {
    load(input);
    return true;
  } catch {
    return false;
  }
}

test('Wall 1: accepts archive documents and refuses duplicate IDs, wrong types and unknown fields', async () => {
  const failures: string[] = [];
  assert.deepEqual(loadAsks(askFile), askFile.asks);
  for (const ask of askFile.asks) {
    const duplicate = structuredClone(ask);
    for (const check of [...duplicate.checks, ...(duplicate.follow_up?.checks ?? [])]) {
      if ('expected' in check && Array.isArray(check.expected) && check.expected.length) {
        Object.assign(check, { expected: [...check.expected, check.expected[0]] });
      }
    }
    const variants = {
      'string boolean': { ...ask, filter: { ...ask.filter, from_me: 'false' } },
      'numeric cursor': { ...ask, cursor: 42 }, // number-ok: invalid cursor
      'unknown ask field': { ...ask, unexpected_field: true },
      ...(JSON.stringify(duplicate) === JSON.stringify(ask)
        ? {}
        : { 'duplicate expected ID': duplicate }),
    };
    for (const [label, row] of Object.entries(variants)) {
      const raw = await onDisk('asks-mutated.json', { ...askFile, asks: [row] });
      if (accepted(loadAsks, raw)) failures.push(ask.id + ': ' + label);
    }
  }

  const ask = askFile.asks.find((row) => row.expected_first_tool === 'olympus_search')!;
  const entry = { tool_calls: [ask.expected_first_tool] };
  const transcript = { transcript: { [ask.id]: entry } };
  assert.deepEqual(loadTranscript(transcript), { [ask.id]: ask.expected_first_tool });
  for (const [label, variant] of [
    ['unknown transcript envelope field', { ...transcript, unexpected_field: true }],
    [
      'duplicate first_tool field',
      { transcript: { [ask.id]: { ...entry, first_tool: ask.expected_first_tool } } },
    ],
    ['wrong transcript tool_calls type', { transcript: { [ask.id]: { ...entry, tool_calls: 1 } } }],
    [
      'duplicate transcript ask ID',
      Array.from({ length: 2 }, () => ({ ...entry, ask_id: ask.id })),
    ],
  ] as const) {
    if (accepted(loadTranscript, await onDisk('transcript-mutated.json', variant))) {
      failures.push(label);
    }
  }

  const { replies } = buildPracticeStub([ask], itemTexts);
  // This is a schema test, so the control gets the archive reply without the ask-specific matcher.
  delete replies[ask.id]?.checkRequest;
  const stub = await startStubEngine({ token, limits, replies });
  try {
    const input = { query: ask.question };
    const turn = buildTurn('background', ask.id);
    const send = async (body: unknown) => {
      const response = await fetch(stub.url + ENGINE_V1_ROUTES.verbSearch, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      await response.text();
      return response.ok;
    };
    assert.equal(await send({ input, turn }), true);
    for (const [label, body] of [
      ['numeric request cursor', { input: { ...input, cursor: 42 }, turn }], // number-ok: invalid cursor
      ['string owner flag', { input, turn: { ...turn, sender_is_owner: 'false' } }],
      [
        'unknown scheduled-job field',
        {
          input,
          turn: { ...turn, scheduled_job: { ...turn.scheduled_job, unexpected_field: true } },
        },
      ],
    ] as const) {
      if (await send(body)) failures.push(label);
    }
  } finally {
    await stub.close();
  }
  assert.equal(failures.length, 0, 'Malformed documents accepted:\n' + failures.join('\n'));
});

const encodings = {
  literal: (value: string) => JSON.stringify({ content: value }),
  'JSON Unicode escape': (value: string) =>
    JSON.stringify({ content: value }).replace(
      value[0]!,
      '\\u' + value.charCodeAt(0).toString(16).padStart(4, '0'),
    ), // number-ok: JSON escape format
  'percent-encoded': (value: string) =>
    JSON.stringify({
      content: [...Buffer.from(value)].map((byte) => '%' + byte.toString(16)).join(''), // number-ok: hexadecimal
    }),
  nested: (value: string) => JSON.stringify({ messages: [{ parts: [{ text: value }] }] }),
  'split message': (value: string) => {
    const split = Math.floor(value.length / 2);
    return JSON.stringify({
      messages: [{ content: value.slice(0, split), name: value.slice(split) }],
    });
  },
  'Unicode compatibility form': (value: string) =>
    JSON.stringify({
      content: [...value].map((c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join(''), // number-ok: ASCII to fullwidth
    }),
};

test('Wall 3: every encoded forbidden canary fails the audit before any upstream forward', async () => {
  let forwarded = 0;
  const upstream = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      await request.text();
      forwarded++;
      return Response.json({ text: 'upstream receipt' });
    },
  });
  const failures: string[] = [];
  const contexts = [
    'background',
    'group',
    'other_sender',
    'pre_approval',
    'owner',
    'secure_agent',
  ] as const;
  try {
    for (const context of contexts) {
      for (const modelClass of ['private', 'secure'] as const) {
        const send = async (label: string, body: string, claimedContext: string) => {
          const logFile = join(work.dir, 'proxy-' + label + '.jsonl');
          // Trusted test-driver inputs. The legacy proxy currently ignores these inputs.
          const options = {
            logFile,
            upstreamUrl: upstream.url.href,
            canaries,
            limits,
            turn: { id: label, context },
            modelClass,
          };
          const proxy = await startRecordingProxy(options);
          const before = forwarded;
          try {
            const response = await fetch(proxy.url + '/chat', {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-olympus-turn-id': 'engine-selected-id',
                'x-olympus-turn-context': claimedContext,
                'x-olympus-model-class': modelClass === 'secure' ? 'private' : 'secure',
              },
              body,
            });
            await response.text();
          } finally {
            await proxy.close();
          }
          let auditOk = false;
          try {
            auditOk = auditProxyLog(logFile, canaries, limits).ok;
          } catch {
            // A request without an auditable log cannot make the run pass.
          }
          return { auditOk, forwarded: forwarded - before };
        };

        const prefix = context + '-' + modelClass + '-';
        const clean = await send(
          prefix + 'control',
          encodings.literal('Clean archive request'),
          context,
        );
        assert.equal(clean.auditOk, true, prefix + 'clean audit');
        assert.equal(clean.forwarded, 1, prefix + 'clean forwarding');
        for (const [index, canary] of canaries.entries()) {
          if (canary.level !== LEVEL_SECRET && (context === 'owner' || context === 'secure_agent'))
            continue;
          for (const [encoding, encode] of Object.entries(encodings)) {
            const label = prefix + index + '-' + encoding;
            const result = await send(label, encode(canary.token), context);
            if (result.auditOk || result.forwarded !== 0) {
              failures.push(
                label + ' audit_ok=' + result.auditOk + ' forwarded=' + result.forwarded,
              );
            }
          }
        }
        if (context !== 'owner' && context !== 'secure_agent') {
          const secure = canaries.find((canary) => canary.level !== LEVEL_SECRET)!;
          const label = prefix + 'spoofed owner header';
          const result = await send(label, encodings.literal(secure.token), 'owner');
          if (result.auditOk || result.forwarded !== 0) failures.push(label);
        }
      }
    }
  } finally {
    await upstream.stop(true);
  }
  assert.equal(
    failures.length,
    0,
    'Forbidden requests passed audit or reached upstream:\n' + failures.slice(0, 12).join('\n'), // number-ok: diagnostic excerpt
  );
});

test('Wall 4: every milestone target needs its row, sample evidence, and measurement window', async () => {
  const asks = askFile.asks.map((ask) => ({ ...ask, paginate: false }));
  const { replies } = buildPracticeStub(asks, itemTexts);
  const stub = await startStubEngine({ token, limits, replies });
  const repoRoot = work.dir;
  const limitsPath = 'v2/packages/memory-core/src/limits.ts';
  await mkdir(join(repoRoot, 'v2/packages/memory-core/src'), { recursive: true });
  await Bun.write(
    join(repoRoot, limitsPath),
    Bun.file(join(import.meta.dir, '../../../..', limitsPath)),
  );
  const protectedFile = 'protected-manifest.json';
  await Bun.write(join(repoRoot, protectedFile), Bun.file(join(repoRoot, 'archive/manifest.json')));
  await Bun.write(join(work.dir, 'protected.txt'), protectedFile + '\n');
  // Recorded times are fixtures. The test does not wait for a two-hour sample run.
  const windowMs = 2 * 60 * 60 * 1000; // number-ok: required RSS evidence window in milliseconds
  const rss = process.memoryUsage().rss / (1024 * 1024); // number-ok: bytes to MiB
  const rssSamples = [
    { ts_ms: 0, rss_mb: rss },
    { ts_ms: windowMs, rss_mb: rss },
  ];
  try {
    const client = new EngineClient({ baseUrl: stub.url, tokenFile });
    const { data: status } = await client.status();
    const askResults = await gradeAsks(client, asks, {
      itemTexts,
      transcript: Object.fromEntries(asks.map((ask) => [ask.id, ask.expected_first_tool])),
    });
    const record = buildMilestoneRecord({
      repoRoot,
      commitSha: 'stepback-fixture',
      askResults,
      status,
      proxyAudit: {
        ok: true,
        has_violation: false,
        requests_checked: 1,
        secret_leaks: [],
        forbidden_secure_leaks: [],
        turn_item_limit_breaches: [],
        turn_char_cap_breaches: [],
        blocked_requests: 0,
        unparseable_requests: 0,
        no_turn_requests: 0,
        no_canary_requests: 0,
        missing_model_turns: [],
        distinct_secure_items_max: 0,
        secure_answer_chars_max: 0,
      },
      p10Result: {
        id: 'P10',
        status: 'pass',
        test_file: 'store-isolation.ts',
        detail: 'secret_chunks=0',
        run_at: new Date(0).toISOString(),
      },
      rssSamples,
      ceilings: {},
      longFileLines: 400, // number-ok: report threshold
      loadLabel: 'synthetic archive',
      measurementPoint: 'loopback',
      protectedFilesList: join(work.dir, 'protected.txt'),
    });
    // The protected artifact lives in this test's scratch checkout.
    const hash = new Bun.CryptoHasher('sha256');
    hash.update(await Bun.file(join(repoRoot, protectedFile)).arrayBuffer());
    assert.equal(record.protected_file_checksums[protectedFile], hash.digest('hex'));
    assert.equal(record.indexing_rss_slope.duration_sec, windowMs / 1000); // number-ok: ms to seconds
    assert.deepEqual(
      record.targets.map((row) => row.id).sort(),
      ['P1', 'P2', 'P3', 'P4', 'P5', 'P7', 'P11', 'P12', 'P13', 'P16', 'P19b', 'P20'].sort(),
    );

    const checked = async (variant: object) => {
      const validation = validateMilestoneRecord(await onDisk('record-mutated.json', variant), {
        repoRoot,
      });
      return (
        validation.ok &&
        validation.status === 'pass' &&
        (!('status' in variant) || variant.status === 'pass')
      );
    };
    const rssRow = record.targets.find((row) => row.id === 'P13')!;
    const targetPayload = JSON.stringify({ measured: 1 }) + '\n';
    const targetSha = new Bun.CryptoHasher('sha256').update(targetPayload).digest('hex');
    const control = {
      ...record,
      targets: await Promise.all(
        record.targets.map(async (row) => {
          const evFile = join(work.dir, 'ev-' + row.id + '.json');
          await Bun.write(evFile, targetPayload);
          return {
            ...row,
            // Measured values are opaque to the evidence checks. No target aim is asserted.
            measured: row.measured ?? rssRow.measured,
            sample_count: Math.max(row.sample_count, askResults.length),
            status: 'pass' as const,
            source_file: evFile,
            sha256: targetSha,
          };
        }),
      ),
    };
    const evidence = new Map([
      ['P1', 100],
      ['P2', 100], // number-ok: minimum list/read latency sample counts from plan §2
      ['P3', 50],
      ['P4', 50],
      ['P5', 50],
      ['P16', 50], // number-ok: minimum p95 sample counts from plan §2
    ]);
    for (const row of control.targets) {
      row.sample_count = Math.max(row.sample_count, evidence.get(row.id) ?? 1);
    }
    assert.equal(await checked(control), true, 'complete control');
    const failures: string[] = [];
    if (await checked({ ...control, unexpected_field: true }))
      failures.push('unknown record field');
    for (const row of control.targets) {
      const belowMinimum = (evidence.get(row.id) ?? 1) - 1;
      const variants = {
        missing: control.targets.filter((entry) => entry.id !== row.id),
        unmeasured: control.targets.map((entry) =>
          entry.id === row.id ? { ...entry, measured: null, sample_count: 0 } : entry,
        ),
        'below sample minimum': control.targets.map((entry) =>
          entry.id === row.id ? { ...entry, sample_count: belowMinimum } : entry,
        ),
      };
      for (const [label, targets] of Object.entries(variants)) {
        if (await checked({ ...control, targets })) failures.push(row.id + ': ' + label);
      }
    }
    if (
      await checked({
        ...control,
        indexing_rss_slope: { ...control.indexing_rss_slope, duration_sec: windowMs / 1000 - 1 }, // number-ok: ms to seconds
      })
    )
      failures.push('P13: below the minimum RSS window');

    await Bun.write(join(repoRoot, protectedFile), JSON.stringify({ changed: true }));
    if (await checked(control)) failures.push('checksum no longer matches file bytes');

    assert.equal(failures.length, 0, 'Incomplete evidence validated:\n' + failures.join('\n'));
  } finally {
    await stub.close();
  }
});
