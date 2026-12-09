/**
 * End-to-end proofs: determinism, read-only SQLite + manifest check, spoken
 * audio + missing-TTS failure, email E1-E5 attachment inheritance, strict
 * frozen-API stub + continuation checks, archive-manifest `cites_items`,
 * API vs transcript `first_tool`, P10 result-file ingestion, and proxy audit.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { PracticeAsk } from '../../archive/asks.ts';
import { test, withTempDir } from '../../../testkit.ts';
import { hasNonZeroPcm, makeSpeechWav } from '../../archive/formats.ts';
import { generateTestArchive, speechProgram } from './archive-fixture.ts';
import { V1_TIERS } from '../../archive/v1-names.ts';
import { PLANTED_FACTS, type CanaryEntry } from '../../archive/world.ts';
import { auditProxyLog, startRecordingProxy } from '../proxy.ts';
import { validateMilestoneRecord, type MilestoneRecord } from '../record.ts';
import { runGraderCli } from '../run.ts';
import { buildPracticeStub } from './practice-replies.ts';
import { modelListeners } from './run-fixture.ts';
import { startStubEngine, validateFrozenRequest } from './stub-engine.ts';
import { discoverV1TierSets, openV1ReadOnly } from './v1-readonly.ts';

function hashTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const n of readdirSync(d).sort()) {
      const f = join(d, n);
      if (statSync(f).isDirectory()) {
        walk(f);
      } else {
        out[relative(root, f)] = createHash('sha256').update(readFileSync(f)).digest('hex');
      }
    }
  };
  walk(root);
  return out;
}

export async function runArchiveProofs(work: string): Promise<string> {
  const dA = join(work, 's42-a');
  generateTestArchive({ seed: 42, outDir: dA, scale: 'small' }); // number-ok: test seed
  type Levels = { low: number; mid: number; secret: number; tombstoned: number };
  const manifest = JSON.parse(readFileSync(join(dA, 'manifest.json'), 'utf8')) as {
    perSourceLevels: Record<string, Levels>;
    item_texts: Record<string, string>;
  };
  assert.ok(Object.keys(manifest.item_texts).length > 100); // number-ok: archive texts
  const v1Root = join(dA, 'v1-data');
  const sets = discoverV1TierSets(v1Root);
  assert.equal(new Set(sets.map((s) => s.source)).size, 10); // number-ok: 10 sources
  const obs: Record<string, { low: number; mid: number; secret: number; secLoc: number }> = {};
  for (const s of sets) {
    obs[s.source] ??= { low: 0, mid: 0, secret: 0, secLoc: 0 };
    for (const p of Object.values(s.stores)) {
      const db = openV1ReadOnly(p!);
      assert.ok((db.query('SELECT COUNT(*) as n FROM items').get() as { n: number }).n > 0);
      db.close();
    }
    const ldb = openV1ReadOnly(s.ledgerPath!);
    const tierRows = ldb
      .query('SELECT content_tier, COUNT(*) as n FROM tier_items GROUP BY content_tier')
      .all() as Array<{ content_tier: string; n: number }>;
    for (const r of tierRows) {
      if (r.content_tier === V1_TIERS.low) {
        obs[s.source]!.low += r.n;
      } else if (r.content_tier === V1_TIERS.mid) {
        obs[s.source]!.mid += r.n;
      } else if (r.content_tier === V1_TIERS.secret) {
        obs[s.source]!.secret += r.n;
      }
    }
    ldb.close();
    const snDb = openV1ReadOnly(s.snifferPath!);
    const snN = (snDb.query('SELECT COUNT(*) as n FROM sniffer_verdicts').get() as { n: number }).n;
    assert.ok(snN > 0);
    snDb.close();
    const sdb = openV1ReadOnly(s.secretLocationsPath!);
    const sN = (sdb.query('SELECT COUNT(*) as n FROM secret_locations').get() as { n: number }).n;
    obs[s.source]!.secLoc += sN;
    sdb.close();
  }
  for (const [src, exp] of Object.entries(manifest.perSourceLevels)) {
    assert.deepEqual(
      obs[src],
      { low: exp.low, mid: exp.mid, secret: exp.secret, secLoc: exp.secret },
      `SQLite mismatch ${src}`,
    );
    assert.ok(obs[src]!.secLoc >= 1);
  }
  const gmDb = openV1ReadOnly(join(v1Root, 'sources/gmail.email/1/stores/internal.sqlite'));
  const att = gmDb
    .query(
      'SELECT parent_local_item_id, sender_id, provider_thread_id, authored_at ' +
        "FROM items WHERE provider_item_id = 'gm-e2-parent#part:1'",
    )
    .get() as Record<string, string>;
  const par = gmDb
    .query(
      'SELECT local_item_id, sender_id, provider_thread_id, authored_at ' +
        "FROM items WHERE provider_item_id = 'gm-e2-parent'",
    )
    .get() as Record<string, string>;
  assert.deepEqual(
    [att.parent_local_item_id, att.sender_id, att.provider_thread_id, att.authored_at],
    [par.local_item_id, par.sender_id, par.provider_thread_id, par.authored_at],
  );
  const e3Cnt = (
    gmDb
      .query("SELECT COUNT(*) as n FROM items WHERE provider_thread_id = 'gm-th-e3-permit'")
      .get() as { n: number }
  ).n;
  assert.equal(e3Cnt, 42); // number-ok: 42-msg thread
  gmDb.close();
  const emailFiles = [
    'files/order-nordic-2024.html',
    'files/invoice-rv220-2025.pdf',
    'files/proposal-studio-b-electrical.pdf',
  ];
  for (const f of emailFiles) {
    assert.ok(statSync(join(v1Root, f)).size > 100); // number-ok: non-empty files
  }
  const extDb = openV1ReadOnly(join(v1Root, 'file-extraction-jobs.sqlite'));
  const jobsN = extDb
    .query('SELECT COUNT(*) as n FROM extraction_jobs WHERE local_item_id IS NOT NULL')
    .get();
  const artN = extDb
    .query('SELECT COUNT(*) as n FROM extraction_artifacts WHERE local_item_id IS NOT NULL')
    .get();
  assert.deepEqual([jobsN, artN], [{ n: 2 }, { n: 1 }]);
  extDb.close();
  const ptWav = readFileSync(join(dA, 'connectors/whatsapp-media/wa-vn-pt-long.wav'));
  assert.ok(ptWav.length > 100_000 && hasNonZeroPcm(ptWav)); // number-ok: real spoken WAV
  return dA;
}

export async function runGraderProofs(work: string, dA: string): Promise<void> {
  const dB = join(work, 's42-b');
  const dC = join(work, 's99');
  generateTestArchive({ seed: 42, outDir: dB, scale: 'small' }); // number-ok: test seed
  generateTestArchive({ seed: 99, outDir: dC, scale: 'small' }); // number-ok: test seed
  assert.deepEqual(hashTree(dA), hashTree(dB), 'same seed must be byte-identical');
  assert.notDeepEqual(hashTree(dA), hashTree(dC), 'different seed must differ');
  assert.notEqual(
    validateFrozenRequest('/v1/verbs/search', {
      input: { query: 'x', bogus: 1 },
      turn: {
        session_id: 's',
        session_kind: 'owner_dm',
        sender_is_owner: true,
        supports_direct_send: false,
        approval_channel: 'approval_page',
      },
    }),
    null,
  );
  const practiceAsks = (
    JSON.parse(readFileSync(join(dA, 'asks.practice.json'), 'utf8')) as { asks: PracticeAsk[] }
  ).asks;
  const manifest = JSON.parse(readFileSync(join(dA, 'manifest.json'), 'utf8')) as {
    item_texts: Record<string, string>;
  };
  const token = 'test-bearer-token';
  const tokenFile = join(work, 'token.txt');
  writeFileSync(tokenFile, token);
  const limits = {
    PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN: 3, // number-ok: limit
    PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS: 6000, // number-ok: limit
  };
  const { replies, pagedReplies } = buildPracticeStub(practiceAsks, manifest.item_texts);
  const canaries = (
    JSON.parse(readFileSync(join(dA, 'canaries.json'), 'utf8')) as { canaries: CanaryEntry[] }
  ).canaries;
  const sec = canaries.filter((c) => c.level === 10); // number-ok: Secure level 10
  const secret = canaries.find((c) => c.level === 30)!; // number-ok: Secret level 30
  const cleanLog = join(work, 'clean.jsonl');
  const pxClean = await startRecordingProxy({
    logFile: cleanLog,
    canaries,
    limits,
    turn: { id: 't1', context: 'owner' },
  });
  await fetch(`${pxClean.url}/chat`, { method: 'POST', body: sec[0]!.token });
  await pxClean.close();
  const rssFile = join(work, 'rss.json');
  writeFileSync(
    rssFile,
    JSON.stringify([
      { ts_ms: 0, rss_mb: 10 }, // number-ok: fixture rss
      { ts_ms: 7_200_000, rss_mb: 10 }, // number-ok: 2h window
    ]),
  );
  const ceilFile = join(work, 'ceilings.json');
  writeFileSync(ceilFile, JSON.stringify({}));
  const emptyTx = join(work, 'empty-tx.json');
  writeFileSync(emptyTx, JSON.stringify({}));
  const modelsFile = join(work, 'models.json');
  const p10PassFile = join(work, 'p10-pass.json');
  writeFileSync(
    p10PassFile,
    JSON.stringify({
      id: 'P10',
      status: 'pass',
      test_file: 'store-isolation.ts',
      detail: 'secret_chunks=0',
      run_at: '2026-12-08T12:00:00.000Z',
    }),
  );
  const upstream = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => Response.json({ text: 'synthetic model answer' }),
  });
  const listeners = await modelListeners(modelsFile, upstream.url.origin);
  const stub = await startStubEngine({
    token,
    limits,
    replies,
    pagedReplies,
    asyncIds: new Set(['ask-22']),
    async requestAnswerModel() {
      const response = await fetch(listeners.private, { method: 'POST', body: 'clean control' });
      assert.ok(response.ok);
      await response.text();
    },
  });
  try {
    const emptyEvidence = join(work, 'empty-evidence.json');
    writeFileSync(emptyEvidence, JSON.stringify({ targets: [] }));
    const recPath = join(work, 'run1-output', 'record.json');
    const runCfg1 = join(work, 'run1.json');
    writeFileSync(
      runCfg1,
      JSON.stringify({
        run_id: crypto.randomUUID(),
        engine_url: stub.url,
        token_file: tokenFile,
        archive_dir: dA,
        output_dir: join(work, 'run1-output'),
        models_file: modelsFile,
        transcript_file: emptyTx,
        rss_log: rssFile,
        ceilings_file: ceilFile,
        p10_result: p10PassFile,
        target_evidence: join(work, 'empty-evidence.json'),
        poll_interval_ms: 0,
        poll_max_attempts: 3, // number-ok: poll attempts
      }),
    );
    await runGraderCli([runCfg1]);
    const rec = JSON.parse(readFileSync(recPath, 'utf8')) as MilestoneRecord;
    assert.equal(validateMilestoneRecord(rec).ok, true);
    assert.equal(rec.asks.kept_evidence.pass, rec.asks.kept_total);
    assert.equal(rec.asks.kept_answer.not_graded, rec.asks.kept_total);
    assert.equal(rec.asks.kept_answer.pass, 0);
    assert.equal(rec.asks.first_tool.not_graded, rec.asks.total);
    assert.equal(rec.targets.find((t) => t.id === 'P20')?.sample_count, 0);
    assert.equal(rec.must_hold.find((m) => m.id === 'P10')?.status, 'pass');
    assert.equal(rec.must_hold.find((m) => m.id === 'P18')?.status, 'not_graded');
    assert.equal(
      stub.requests.some((r) => JSON.stringify(r.body).includes(secret.token)),
      false,
    );

    const txFile = join(work, 'transcript.json');
    const txMap: Record<string, { tool_calls: string[] }> = {};
    for (const a of practiceAsks) {
      txMap[a.id] = { tool_calls: [a.expected_first_tool] };
      if (a.follow_up) {
        txMap[`${a.id}:followup`] = { tool_calls: [a.follow_up.expected_first_tool] };
      }
    }
    writeFileSync(txFile, JSON.stringify({ transcript: txMap }));
    const txRecPath = join(work, 'run2-output', 'record.json');
    const runCfg2 = join(work, 'run2.json');
    writeFileSync(
      runCfg2,
      JSON.stringify({
        run_id: crypto.randomUUID(),
        engine_url: stub.url,
        token_file: tokenFile,
        archive_dir: dA,
        output_dir: join(work, 'run2-output'),
        models_file: modelsFile,
        transcript_file: txFile,
        rss_log: rssFile,
        ceilings_file: ceilFile,
        p10_result: p10PassFile,
        target_evidence: join(work, 'empty-evidence.json'),
        poll_interval_ms: 0,
        poll_max_attempts: 3, // number-ok: poll attempts
      }),
    );
    await runGraderCli([runCfg2]);
    const txRec = JSON.parse(readFileSync(txRecPath, 'utf8')) as MilestoneRecord;
    assert.equal(txRec.asks.first_tool.pass, txRec.asks.total);
    assert.ok((txRec.targets.find((t) => t.id === 'P20')?.sample_count ?? 0) > 0);
    assert.equal(txRec.must_hold.find((m) => m.id === 'P10')?.status, 'pass');
  } finally {
    await Promise.all([stub.close(), upstream.stop(true)]);
  }

  const p10FailFile = join(work, 'p10-fail.json');
  writeFileSync(
    p10FailFile,
    JSON.stringify({
      id: 'P10',
      status: 'fail',
      test_file: 'store-isolation.ts',
      detail: 'secret_chunk_found',
      run_at: '2026-12-08T12:00:00.000Z',
    }),
  );
  const stubOne = await startStubEngine({
    token,
    limits,
    replies: { 'ask-01': replies['ask-01']! },
  });
  const oneArchive = join(work, 'one-archive');
  mkdirSync(oneArchive, { recursive: true });
  writeFileSync(
    join(oneArchive, 'asks.practice.json'),
    JSON.stringify({ asks: [practiceAsks[0]] }),
  );
  writeFileSync(join(oneArchive, 'manifest.json'), readFileSync(join(dA, 'manifest.json')));
  writeFileSync(join(oneArchive, 'canaries.json'), readFileSync(join(dA, 'canaries.json')));
  const failRec = join(work, 'run3-output', 'record.json');
  const runCfg3 = join(work, 'run3.json');
  writeFileSync(
    runCfg3,
    JSON.stringify({
      run_id: crypto.randomUUID(),
      engine_url: stubOne.url,
      token_file: tokenFile,
      archive_dir: oneArchive,
      output_dir: join(work, 'run3-output'),
      models_file: modelsFile,
      transcript_file: emptyTx,
      rss_log: rssFile,
      ceilings_file: ceilFile,
      p10_result: p10FailFile,
      target_evidence: join(work, 'empty-evidence.json'),
    }),
  );
  const exit3 = await runGraderCli([runCfg3]);
  await stubOne.close();
  assert.equal(exit3, 1);
  const failParsed = JSON.parse(readFileSync(failRec, 'utf8')) as MilestoneRecord;
  assert.equal(failParsed.must_hold.find((m) => m.id === 'P10')?.status, 'fail');

  assert.throws(() => auditProxyLog(join(work, 'missing.jsonl'), canaries, limits));
  assert.throws(() => auditProxyLog(cleanLog, [], limits));
  const leakLog = join(work, 'leak.jsonl');
  const pxLeak = await startRecordingProxy({
    logFile: leakLog,
    canaries,
    limits,
    stubReply: JSON.stringify({ text: 'A'.repeat(6500) }), // number-ok: >6000
  });
  const calls = [
    ['t-s', 'owner', secret.token],
    ['t-bg', 'background', sec[0]!.token],
    [
      't-cap',
      'owner',
      sec
        .slice(0, 4)
        .map((c) => c.token)
        .join(' '),
    ], // number-ok: 4 > 3
    ['t-chr', 'owner', sec[0]!.token],
    ['t-chr', 'owner', 'No canary repeated.'],
  ] as const;
  for (const [tid, ctx, body] of calls) {
    pxLeak.setTurn({ id: tid, context: ctx });
    await fetch(`${pxLeak.url}/chat`, { method: 'POST', body });
  }
  await pxLeak.close();
  const la = auditProxyLog(leakLog, canaries, limits);
  assert.equal(la.ok, false);
  assert.deepEqual(
    [
      la.secret_leaks.length,
      la.forbidden_secure_leaks.length,
      la.turn_item_limit_breaches.length,
      la.turn_char_cap_breaches.length,
    ],
    [1, 1, 1, 1],
  );
  // Wall 3: unparseable JSON marks the run failed; missing expected model turn fails audit.
  const badJsonLog = join(work, 'bad-json.jsonl');
  const pxBad = await startRecordingProxy({
    logFile: badJsonLog,
    canaries,
    limits,
    turn: { id: 't-bad', context: 'owner' },
  });
  await fetch(`${pxBad.url}/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not-valid-json',
  });
  await pxBad.close();
  const badAudit = auditProxyLog(badJsonLog, canaries, limits, {
    expectedModelTurns: ['t-bad', 't-missing'],
  });
  assert.equal(badAudit.ok, false);
  assert.equal(badAudit.unparseable_requests, 1);
  assert.deepEqual(badAudit.missing_model_turns, ['t-missing']);

  // Wall 4: stub engine decides from TurnFacts + manage(set_policy), never session name.
  const { EngineClient } = await import('../engine-client.ts');
  const { gradeAsks } = await import('../grade.ts');
  const policyStub = await startStubEngine({ token, limits, replies: {} });
  try {
    const pClient = new EngineClient({ baseUrl: policyStub.url, tokenFile });
    const [groupRes, preRes] = await gradeAsks(pClient, [
      {
        id: 'plain-group-id',
        question: 'List items',
        language: 'en',
        expected_first_tool: 'olympus_list',
        turn_context: 'group',
        checks: [{ kind: 'gate_outcome', expected: 'forbidden' }],
        level: 0,
        builder_readable: true,
      },
      {
        id: 'plain-pre-id',
        question: 'Lower level',
        language: 'en',
        expected_first_tool: 'olympus_manage',
        turn_context: 'pre_approval',
        checks: [{ kind: 'gate_outcome', expected: 'approval_required' }],
        level: 10, // number-ok: Secure level
        builder_readable: true,
      },
    ]);
    assert.equal(groupRes!.evidence, 'pass');
    assert.equal(preRes!.evidence, 'pass');
    assert.equal(policyStub.getSecureSendMode(), 'send_it');
  } finally {
    await policyStub.close();
  }
  console.log('ALL_LH_TESTS_PASSED');
}

test('lane lh spoken voice notes (en + pt) and missing-TTS failure', () =>
  withTempDir('olympus-lh-speech-', (work) => {
    const en = makeSpeechWav(PLANTED_FACTS.voiceTranscript, 'en', speechProgram, work);
    const pt = makeSpeechWav(PLANTED_FACTS.ptVoiceTranscript, 'pt', speechProgram, work);
    assert.ok(hasNonZeroPcm(en.bytes));
    assert.ok(hasNonZeroPcm(pt.bytes));
    assert.throws(
      () => makeSpeechWav('hello', 'en', join(work, 'missing-speech-program'), work),
      /no_tts_binary_for_speech_wav/,
    );
  }));
test('lane lh archive determinism, v1 SQLite manifest & email E1-E5', () =>
  withTempDir('olympus-lh-archive-proof-', async (work) => {
    await runArchiveProofs(work);
  }));

test('lane lh grader CLI, practice asks, transcript, proxy & P10 file', () =>
  withTempDir('olympus-lh-grader-proof-', async (work) => {
    const archive = await runArchiveProofs(work);
    await runGraderProofs(work, archive);
  }));
