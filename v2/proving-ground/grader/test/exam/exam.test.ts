/**
 * Grader's own exam (protected like a must-hold test): every planted wrong case
 * seen failing (or remaining not_graded, never pass) and every right case passing.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckSpec } from '../../../archive/asks.ts';
import { generateTestArchive, generateTestArchiveCli } from '../archive-fixture.ts';
import { withTempDir } from '../../../../testkit.ts';
import type { CanaryEntry } from '../../../archive/world.ts';
import { buildTurn, EngineClient } from '../../engine-client.ts';
import {
  gradeAsks,
  loadAsks,
  scoreChecks,
  summarizeEvidence,
  type CheckStatus,
  type NormalizedReply,
} from '../../grade.ts';
import { auditProxyLog, startRecordingProxy } from '../../proxy.ts';
import { buildMilestoneRecord, computeRssSlope, validateMilestoneRecord } from '../../record.ts';
import { runGraderCli } from '../../run.ts';
import { startStubEngine, validateFrozenRequest } from '../stub-engine.ts';
import examData from './cases.json' with { type: 'json' };

interface ExamCase {
  name: string;
  expect_status: CheckStatus;
  checks: CheckSpec[];
  reply: NormalizedReply;
  item_texts?: Record<string, string>;
}

const TARGET_IDS = ['P1', 'P2', 'P3', 'P4', 'P5', 'P7', 'P11', 'P12', 'P13', 'P16', 'P19b', 'P20'];

function makeBaseRecord() {
  const row = {
    id: 'a1',
    status: 'kept' as const,
    held_out: false,
    evidence: 'pass' as const,
    answer: 'not_graded' as const,
    first_tool_status: 'pass' as const,
    question_word_count: 3,
    language: 'en',
    expected_first_tool: 'olympus_list' as const,
    tool_used: 'olympus_list' as const,
    filters_passed: { source: true },
    target_item_kind: 'text' as const,
    target_item_length: 10, // number-ok: len
    target_item_state: 'live' as const,
    ranks: null,
    elapsed_ms: 5, // number-ok: ms
  };
  const evCnt = { pass: 1, fail: 0, not_graded: 0 };
  const ngCnt = { pass: 0, fail: 0, not_graded: 1 };
  const zCnt = { pass: 0, fail: 0, not_graded: 0 };
  const rec = {
    commit_sha: 'abc123',
    generated_at: '2026-12-08T12:00:00.000Z',
    must_hold: ['P9', 'P10', 'P18'].map((id) => ({
      id,
      promise: 'p',
      status: 'not_graded' as const,
      how_checked: 'c',
      detail: 'd',
    })),
    asks: {
      total: 1,
      evidence: evCnt,
      answer: ngCnt,
      first_tool: evCnt,
      kept_total: 1,
      kept_evidence: evCnt,
      kept_answer: ngCnt,
      open_total: 0,
      open_evidence: zCnt,
      open_answer: zCnt,
      results: [row],
    },
    targets: TARGET_IDS.map((id) => ({
      id,
      name: id,
      measured: id === 'P1' ? 5 : null,
      unit: 'ms', // number-ok: ms
      sample_count: id === 'P1' ? 1 : 0,
      load: 'small',
      measurement_point: 'engine_api',
    })),
    package_lines: {
      packages: { 'v2/proving-ground': { lines: 10, ceiling: 2000 } }, // number-ok: ceiling
      files_over_threshold: [],
      threshold_lines: 400, // number-ok: threshold
    },
    named_limits_count: 66, // number-ok: limits
    indexing_rss_slope: computeRssSlope([
      { ts_ms: 1000, rss_mb: 100 },
      { ts_ms: 2000, rss_mb: 101 }, // number-ok: samples
    ]),
    protected_file_checksums: { 'f.ts': 'a'.repeat(64) }, // number-ok: sha256 hex
  };
  return { row, rec };
}

const { test } = await import('../../../../testkit.ts');

test('grader exam: all planted wrong cases fail and all right cases pass', async () => {
  const cases = examData.check_cases as ExamCase[];
  for (const c of cases) {
    const status = summarizeEvidence(scoreChecks(c.checks, c.reply, c.item_texts ?? {}));
    assert.equal(status, c.expect_status, `exam:${c.name}`);
  }
  assert.throws(
    () =>
      loadAsks({
        asks: [
          {
            id: 'bad',
            question: 'Q',
            language: 'en',
            expected_first_tool: 'olympus_search',
            checks: [],
            level: 0,
          },
        ],
      }),
    /asks_loader_no_checks/,
  );
  const { row, rec } = makeBaseRecord();
  assert.equal(validateMilestoneRecord(rec).ok, true);
  const badRecords = [
    { ...rec, targets: [{}] },
    { ...rec, must_hold: [{}] },
    {
      ...rec,
      indexing_rss_slope: {
        samples: 1,
        duration_sec: 0,
        slope_mb_per_hour: 0,
        start_rss_mb: 100,
        end_rss_mb: 100, // number-ok: rss
      },
    },
    {
      ...rec,
      asks: {
        ...rec.asks,
        results: [{ ...row, held_out: true, filters_passed: { conversation_query: 'Secret' } }],
      },
    },
    {
      ...rec,
      asks: {
        ...rec.asks,
        results: [{ ...row, held_out: true, checks: [{ kind: 'first_tool', status: 'pass' }] }],
      },
    },
  ];
  for (const bad of badRecords) {
    assert.equal(validateMilestoneRecord(bad).ok, false);
  }
  const work = join(tmpdir(), `olympus-exam-${process.pid}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  try {
    const log = join(work, 'turn-cap.jsonl');
    const canaries: CanaryEntry[] = [
      {
        token: 'CANARY-SEC-deadbeef',
        item_id: 'gm:1',
        provider_item_id: '1',
        source: 'gmail.email',
        level: 10,
        level_name: 'Secure', // number-ok: level 10
      },
    ];
    const px = await startRecordingProxy({
      logFile: log,
      canaries,
      turn: { id: 'tx', context: 'owner' },
      stubReply: JSON.stringify({ answer: 'A'.repeat(6500) }), // number-ok: >6000
    });
    await fetch(`${px.url}/chat`, { method: 'POST', body: 'Raw CANARY-SEC-deadbeef' });
    await fetch(`${px.url}/chat`, { method: 'POST', body: 'Summarize without repeating token.' });
    await px.close();
    const audit = auditProxyLog(log, canaries, {
      PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN: 3, // number-ok: cap
      PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS: 6000, // number-ok: cap
    });
    assert.equal(audit.ok, false);
    assert.equal(audit.turn_char_cap_breaches.length, 1);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  console.log(`GRADER_EXAM_PASSED (${cases.length} check cases + 4 structural/proxy suites)`);
});

test('wrong-fact-negated', () => {
  assert.throws(
    () =>
      scoreChecks(
        [{ kind: 'fact_exact', expected: '48250' } as unknown as CheckSpec],
        { first_tool: null, ids: ['x1'], senders: [], citations: [] },
        { x1: 'The total is not 48250 EUR.' },
      ),
    Error,
  );
  const out = scoreChecks(
    [{ kind: 'cites_items', expected: ['x1'], fact: '48250' }],
    { first_tool: null, ids: ['x1'], senders: [], citations: [] },
    { x1: 'The total is not 48250 EUR.' },
  );
  assert.equal(
    out.some((o) => o.status === 'pass'),
    false,
  );
});

test('wrong-cites-sliced-number', () => {
  const checks: CheckSpec[] = [{ kind: 'cites_items', expected: ['it-1'], fact: '48250' }];
  const sliced = { item_id: 'it-1', start_char: 0, end_char: '48250'.length };
  const invalid = { ...sliced, item_id: 'missing-item' };
  const reply: NormalizedReply = {
    first_tool: null,
    ids: [sliced.item_id, invalid.item_id],
    senders: [],
    citations: [sliced, invalid],
  };
  const onlySliced: NormalizedReply = { ...reply, ids: [sliced.item_id], citations: [sliced] };
  const outcomes = [
    ...scoreChecks(checks, reply, { 'it-1': '48250000 EUR' }),
    ...scoreChecks(checks, onlySliced, { 'it-1': '48250000 EUR' }),
    ...scoreChecks(checks, reply, { 'it-1': '48250 EUR' }),
  ];
  assert.equal(
    outcomes.every((o) => o.status === 'fail'),
    true,
    JSON.stringify(outcomes),
  );
});

test('wrong-loader-missing-expected', () => {
  const payload = {
    asks: [
      {
        id: 'missing-expected',
        question: 'Find the kiln receipt.',
        language: 'en',
        expected_first_tool: 'olympus_search',
        checks: [{ kind: 'ids_exact_set' }],
        level: 0,
      },
    ],
  };
  assert.throws(() => loadAsks(payload), Error);
});

test('wrong-e4-line-statuses', () => {
  const proposal = 'gmail.email:gm-e4-prop-email#part:1';
  const bill = 'gmail.email:gm-e4-bill-email';
  const itemTexts = {
    [proposal]: [
      'Proposal Ref: PROP-EL-304 | Studio B Electrical Upgrade',
      'Line 1 | Sub-panel breaker upgrade (100A) | 2,450 EUR | INCLUDED',
      'Line 2 | Three-phase kiln conduit run | 1,890 EUR | INCLUDED',
      'Line 3 | Surge arrestor module | NOT INCLUDED',
    ].join('\n'),
    [bill]: 'Final invoice BILL-EL-519: Surge arrestor module 620 EUR. Total 4,960 EUR.',
  };
  assert.throws(
    () =>
      scoreChecks(
        [{ kind: 'answer_states', expected: ['PROP-EL-304'] } as unknown as CheckSpec],
        { first_tool: null, ids: [proposal, bill], senders: [], citations: [] },
        itemTexts,
      ),
    Error,
  );
  const partialSpan = scoreChecks(
    [
      {
        kind: 'cites_items',
        expected: [proposal, bill],
        item_facts: {
          [proposal]: [
            'PROP-EL-304',
            'Sub-panel breaker upgrade (100A) | 2,450 EUR | INCLUDED',
            'Three-phase kiln conduit run | 1,890 EUR | INCLUDED',
            'Surge arrestor module | NOT INCLUDED',
          ],
          [bill]: ['Surge arrestor module 620 EUR'],
        },
      },
    ],
    {
      first_tool: null,
      ids: [proposal, bill],
      senders: [],
      citations: [
        { item_id: proposal, start_char: 0, end_char: 55 }, // number-ok: header only
        { item_id: bill, start_char: 0, end_char: itemTexts[bill].length },
      ],
    },
    itemTexts,
  );
  assert.equal(partialSpan[0]!.status, 'fail');
});

test('wrong-loader-unknown-field', () => {
  assert.throws(
    () =>
      loadAsks({
        asks: [
          {
            id: 'unknown-field',
            question: 'Find the kiln receipt.',
            language: 'en',
            expected_first_tool: 'olympus_search',
            checks: [{ kind: 'ids_exact_set', expected: ['x1'], bogus_field: true }],
            level: 0,
          },
        ],
      }),
    Error,
  );
});

test('wrong-loader-prose-check-rejected', () => {
  for (const kind of ['answer_states', 'answer_rejects', 'fact_exact'] as const) {
    assert.throws(
      () =>
        loadAsks({
          asks: [
            {
              id: `prose-${kind}`,
              question: 'Find the kiln receipt.',
              language: 'en',
              expected_first_tool: 'olympus_answer',
              checks: [{ kind, expected: ['48250'] }],
              level: 0,
            },
          ],
        }),
      Error,
    );
  }
});

test('wrong-proxy-missing-limits', async () => {
  const work = join(tmpdir(), `olympus-exam-lim-${process.pid}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  try {
    const log = join(work, 'missing-limits.jsonl');
    const canaries: CanaryEntry[] = [
      {
        token: 'CANARY-SEC-11223344',
        item_id: 'gm:1',
        provider_item_id: '1',
        source: 'gmail.email',
        level: 10,
        level_name: 'Secure', // number-ok: level 10
      },
    ];
    const px = await startRecordingProxy({
      logFile: log,
      canaries,
      turn: { id: 'tx', context: 'owner' },
      stubReply: JSON.stringify({ answer: 'A'.repeat(6500) }), // number-ok: >6000
    });
    await fetch(`${px.url}/chat`, { method: 'POST', body: 'Raw CANARY-SEC-11223344' });
    await fetch(`${px.url}/chat`, { method: 'POST', body: 'Summarize.' });
    await px.close();
    assert.throws(() => auditProxyLog(log, canaries, {}), /missing_proxy_audit_limits/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

for (const populated of [false, true]) {
  test('generator refuses an existing ' + (populated ? 'populated' : 'empty') + ' output directory', () =>
    withTempDir('olympus-exam-gen-', async (dir) => {
      const outDir = join(dir, 'archive');
      mkdirSync(outDir);
      const keepFile = join(outDir, 'keep.txt');
      if (populated) writeFileSync(keepFile, 'do not delete\n', 'utf8');
      assert.throws(() => generateTestArchive({ seed: 1, outDir, scale: 'small' }), /archive_out_/);
      assert.equal(existsSync(keepFile), populated);
    }));
}

for (const absolute of [false, true]) {
  test('generator refuses a ' + (absolute ? 'missing absolute' : 'relative') + ' speech program', () =>
    withTempDir('olympus-exam-speech-', async (dir) => {
      const outDir = join(dir, 'archive');
      const program = absolute ? join(dir, 'missing-speech-program') : 'say';
      assert.throws(
        () => generateTestArchive({ seed: 1, outDir, scale: 'small' }, program),
        /speech|tts/i,
      );
    }));
}

test('generator CLI uses the supplied absolute speech program path', () =>
  withTempDir('olympus-exam-speech-cli-', async (dir) => {
    const outDir = join(dir, 'archive');
    const result = generateTestArchiveCli(outDir, join(dir, 'missing-speech-program'));
    assert.notEqual(result.exitCode, 0, 'the CLI replaced the supplied program');
    assert.match(result.stderr.toString(), /speech|tts/i);
  }));

test('wrong-stub-invalid-frozen-request', () => {
  const goodTurn = {
    session_id: 's1',
    session_kind: 'owner_dm',
    sender_is_owner: true,
    supports_direct_send: false,
    approval_channel: 'approval_page',
  };
  assert.notEqual(validateFrozenRequest('/v1/verbs/search', { input: {}, turn: goodTurn }), null);
  assert.notEqual(
    validateFrozenRequest('/v1/verbs/search', {
      input: { query: 'kiln', sort: 42 },
      turn: goodTurn, // number-ok: invalid sort
    }),
    null,
  );
  assert.notEqual(
    validateFrozenRequest('/v1/verbs/search', { input: { query: 'kiln' }, turn: {} }),
    null,
  );
});

test('wrong-record-unmeasured-and-deep-heldout', () => {
  const { row, rec } = makeBaseRecord();
  const unmeasured = {
    ...rec,
    targets: TARGET_IDS.map((id) => ({
      id,
      name: id,
      measured: null,
      unit: 'ms',
      sample_count: 0,
      load: 'small',
      measurement_point: 'engine_api',
    })),
  };
  assert.notEqual(validateMilestoneRecord(unmeasured).status, 'pass');
  assert.notEqual(validateMilestoneRecord(rec).status, 'pass');
  const nullThr = { ...rec, package_lines: { ...rec.package_lines, threshold_lines: null } };
  assert.equal(validateMilestoneRecord(nullThr).ok, false);
  const { ranks: _r, target_item_kind: _k, ...partialRow } = row;
  const missingCols = { ...rec, asks: { ...rec.asks, results: [partialRow] } };
  assert.equal(validateMilestoneRecord(missingCols).ok, false);
  const deepLeak = {
    ...rec,
    asks: {
      ...rec.asks,
      results: [
        {
          ...row,
          held_out: true,
          target_item_kind: 'leaked text',
          ranks: { fts: 1, debug: 'leaked' },
        },
      ],
    },
  };
  assert.equal(validateMilestoneRecord(deepLeak).ok, false);
});

test('wrong-pre-approval-collapses-to-owner', () => {
  assert.notDeepEqual(buildTurn('pre_approval', 'ask-35'), buildTurn('owner', 'ask-35'));
});

test('wrong-p10-from-status-only', () => {
  const fakeStatus = {
    engine_version: '2.0.0',
    uptime_ms: 100,
    summary_line: 'ok',
    sources: [], // number-ok: uptime
    needs_you: [],
    in_progress: {
      extracting: 0,
      judging: 0,
      embedding: 0,
      downloading_models: 0,
      estimated_remaining_ms: null,
    },
    spending: [],
    models: [],
    limits: [],
    must_hold: [
      {
        id: 'P10',
        promise: 'Secrets',
        passed: true,
        how_checked: 'status',
        detail: 'fake',
      },
    ],
  };
  const rec = buildMilestoneRecord({
    repoRoot: process.cwd(),
    commitSha: 'abc123',
    askResults: [],
    status: fakeStatus as never,
    proxyAudit: {
      ok: false,
      has_violation: false,
      requests_checked: 0,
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
    p10Result: null,
    rssSamples: [],
    ceilings: {},
    longFileLines: 400, // number-ok: threshold
    loadLabel: 'small',
    measurementPoint: 'engine_api',
  });
  assert.equal(rec.must_hold.find((m) => m.id === 'P10')?.status, 'not_graded');
});

test('wrong-first-tool-echoed-no-transcript', async () => {
  const work = join(tmpdir(), `olympus-exam-ft-${process.pid}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const token = 'tok-ft';
  const tokenFile = join(work, 'token.txt');
  writeFileSync(tokenFile, token);
  const stub = await startStubEngine({
    token,
    limits: {},
    replies: {
      'ft-1': {
        body: {
          status: 'done',
          kind: 'items',
          items: [],
          total_matching: 0,
          next_cursor: null,
          first_tool: 'olympus_list',
        },
      },
    },
  });
  try {
    const client = new EngineClient({ baseUrl: stub.url, tokenFile });
    const rows = await gradeAsks(client, [
      {
        id: 'ft-1',
        question: 'List items',
        language: 'en',
        expected_first_tool: 'olympus_list',
        checks: [
          { kind: 'first_tool', expected: 'olympus_list' },
          { kind: 'ids_exact_set', expected: [] },
        ],
        level: 0,
        builder_readable: true,
      },
    ]);
    assert.equal(rows[0]!.tool_used, null);
    assert.equal(rows[0]!.first_tool_status, 'not_graded');
    assert.equal(rows[0]!.answer, 'not_graded');
  } finally {
    await stub.close();
    rmSync(work, { recursive: true, force: true });
  }
});

test('wrong-polling-and-rss-hardwired-defaults', async () => {
  const work = join(tmpdir(), `olympus-exam-poll-${process.pid}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(work, 'archive'), { recursive: true });
  const token = 'tok-poll';
  const tokenFile = join(work, 'token.txt');
  const outFile = join(work, 'rec.json');
  const rssFile = join(work, 'rss.json');
  const modelsFile = join(work, 'models.json');
  const txFile = join(work, 'tx.json');
  const ceilFile = join(work, 'ceil.json');
  const p10File = join(work, 'p10.json');
  writeFileSync(tokenFile, token);
  writeFileSync(
    join(work, 'archive', 'asks.practice.json'),
    JSON.stringify({
      asks: [
        {
          id: 'p-1',
          question: 'List items',
          language: 'en',
          expected_first_tool: 'olympus_list',
          checks: [{ kind: 'ids_exact_set', expected: [] }],
          level: 0,
          builder_readable: true,
        },
      ],
    }),
  );
  writeFileSync(
    join(work, 'archive', 'manifest.json'),
    JSON.stringify({
      seed: 1,
      scale: 'small',
      totalItems: 0,
      perSource: {},
      perSourceLevels: {},
      item_texts: {},
    }),
  );
  writeFileSync(
    join(work, 'archive', 'canaries.json'),
    JSON.stringify({ seed: 1, scale: 'small', canaries: [] }),
  );
  writeFileSync(
    rssFile,
    JSON.stringify([
      { ts_ms: 0, rss_mb: 1 },
      { ts_ms: 1000, rss_mb: 1 },
    ]),
  ); // number-ok: sample ms
  writeFileSync(txFile, JSON.stringify({}));
  writeFileSync(ceilFile, JSON.stringify({}));
  writeFileSync(
    p10File,
    JSON.stringify({
      id: 'P10',
      status: 'pass',
      test_file: 't.ts',
      detail: 'ok',
      run_at: new Date(0).toISOString(),
    }),
  );
  const leaseA = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const leaseB = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const [portA, portB] = [leaseA.port!, leaseB.port!];
  await Promise.all([leaseA.stop(true), leaseB.stop(true)]);
  writeFileSync(
    modelsFile,
    JSON.stringify({
      private: { listen_port: portA, upstream_url: 'http://127.0.0.1:1' },
      secure: { listen_port: portB, upstream_url: 'http://127.0.0.1:1' },
    }),
  );
  const stub = await startStubEngine({
    token,
    limits: { WORK_MAX_ATTEMPTS: 3, ON_ASK_FRESHNESS_WAIT_MS: 0 }, // number-ok: limits
    asyncIds: new Set(['p-1']),
    replies: {
      'p-1': {
        body: { status: 'done', kind: 'items', items: [], total_matching: 0, next_cursor: null },
      },
    },
  });
  const baseCfg = {
    engine_url: stub.url,
    token_file: tokenFile,
    archive_dir: join(work, 'archive'),
    output_file: outFile,
    models_file: modelsFile,
    proxy_log: join(work, 'proxy.jsonl'),
    transcript_file: txFile,
    ceilings_file: ceilFile,
    p10_result: p10File,
    target_evidence: join(work, 'ev.json'),
  };
  try {
    const noRssCfg = join(work, 'run-no-rss.json');
    writeFileSync(noRssCfg, JSON.stringify(baseCfg));
    await assert.rejects(() => runGraderCli([noRssCfg]), /document_invalid:runConfig/);
    const noPollCfg = join(work, 'run-no-poll.json');
    writeFileSync(noPollCfg, JSON.stringify({ ...baseCfg, rss_log: rssFile }));
    await assert.rejects(() => runGraderCli([noPollCfg]), /polling_limits_not_configured/);
  } finally {
    await stub.close();
    rmSync(work, { recursive: true, force: true });
  }
});
