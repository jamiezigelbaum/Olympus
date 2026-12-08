/**
 * Grader's own exam (protected like a must-hold test): every planted wrong case
 * seen failing and every right case seen passing (CASES.md / cases.json).
 */
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckSpec } from '../../../archive/asks.ts';
import type { CanaryEntry } from '../../../archive/world.ts';
import { loadAsks, scoreChecks, type NormalizedReply } from '../../grade.ts';
import { auditProxyLog, startRecordingProxy } from '../../proxy.ts';
import { computeRssSlope, validateMilestoneRecord } from '../../record.ts';
import examData from './cases.json' with { type: 'json' };

interface ExamCase { name: string; expect_pass: boolean; checks: CheckSpec[]; reply: NormalizedReply; item_texts?: Record<string, string>; }
const { test } = await import('../../../../testkit.ts');
test('grader exam: all planted wrong cases fail and all right cases pass', async () => {
  const cases = examData.check_cases as ExamCase[];
  for (const c of cases) assert.equal(scoreChecks(c.checks, c.reply, c.item_texts ?? {}).every((o) => o.passed), c.expect_pass, `exam:${c.name}`);
  assert.throws(() => loadAsks({ asks: [{ id: 'bad', question: 'Q', language: 'en', expected_first_tool: 'olympus_search', checks: [], level: 0 }] }), /asks_loader_no_checks/);
  const baseRow = { id: 'a1', status: 'kept', held_out: false, passed: true, question_word_count: 3, language: 'en', expected_first_tool: 'olympus_list', tool_used: 'olympus_list', tool_matched: true, filters_passed: { source: true }, target_item_kind: 'text', target_item_length: 10, target_item_state: null, ranks: null, elapsed_ms: 5 }; // number-ok: exam fixture
  const baseRec = { commit_sha: 'abc123', generated_at: '2026-12-08T12:00:00.000Z', must_hold: ['P9', 'P10', 'P18'].map((id) => ({ id, promise: 'p', passed: true, how_checked: 'c', detail: 'd' })), asks: { total: 1, passed: 1, kept_total: 1, kept_passed: 1, open_total: 0, open_passed: 0, results: [baseRow] }, targets: ['P1', 'P2', 'P3', 'P4', 'P5', 'P7', 'P11', 'P12', 'P13', 'P16', 'P19b', 'P20'].map((id) => ({ id, name: id, measured: id === 'P1' ? 5 : null, unit: 'ms', sample_count: id === 'P1' ? 1 : 0, load: 'small', measurement_point: 'engine_api' })), package_lines: { packages: { 'v2/proving-ground': { lines: 10, ceiling: 1100 } }, files_over_threshold: [], threshold_lines: 400 }, named_limits_count: 66, indexing_rss_slope: computeRssSlope([{ ts_ms: 1000, rss_mb: 100 }, { ts_ms: 2000, rss_mb: 101 }]), protected_file_checksums: { 'f.ts': 'a'.repeat(64) } }; // number-ok: exam fixture
  assert.equal(validateMilestoneRecord(baseRec).ok, true);
  for (const bad of [{ ...baseRec, targets: [{}] }, { ...baseRec, must_hold: [{}] }, { ...baseRec, indexing_rss_slope: { samples: 1, duration_sec: 0, slope_mb_per_hour: 0, start_rss_mb: 100, end_rss_mb: 100 } }, { ...baseRec, asks: { ...baseRec.asks, results: [{ ...baseRow, held_out: true, filters_passed: { conversation_query: 'Secret Chat' } }] } }, { ...baseRec, asks: { ...baseRec.asks, results: [{ ...baseRow, held_out: true, checks: [{ kind: 'first_tool', passed: true }] }] } }]) assert.equal(validateMilestoneRecord(bad).ok, false);
  const work = join(tmpdir(), `olympus-exam-${process.pid}`); rmSync(work, { recursive: true, force: true }); mkdirSync(work, { recursive: true });
  try {
    const log = join(work, 'turn-cap.jsonl'); const px = await startRecordingProxy({ logFile: log, stubReply: JSON.stringify({ answer: 'A'.repeat(6500) }) }); // number-ok: >6000 cap
    const canaries: CanaryEntry[] = [{ token: 'CANARY-SEC-deadbeef', item_id: 'gm:1', provider_item_id: '1', source: 'gmail.email', level: 10, level_name: 'Secure' }]; // number-ok: Secure level 10
    await fetch(`${px.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': 'tx', 'x-olympus-turn-context': 'owner', 'x-olympus-model-class': 'private', 'x-olympus-call-kind': 'raw' }, body: 'Raw CANARY-SEC-deadbeef' });
    await fetch(`${px.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': 'tx', 'x-olympus-turn-context': 'owner', 'x-olympus-model-class': 'private', 'x-olympus-call-kind': 'answer' }, body: 'Summarize without repeating token.' });
    await px.close(); const audit = auditProxyLog(log, canaries, { PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN: 3, PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS: 6000 }); // number-ok: test caps
    assert.equal(audit.ok, false); assert.equal(audit.turn_char_cap_breaches.length, 1);
  } finally { rmSync(work, { recursive: true, force: true }); }
  console.log(`GRADER_EXAM_PASSED (${cases.length} check cases + 4 structural/proxy exam suites)`);
});

test('wrong-fact-negated', () => {
  const text = 'The total is not 48250 EUR.';
  const outcomes = scoreChecks([{ kind: 'fact_exact', expected: '48250' }], {
    first_tool: 'olympus_search', ids: ['x1'], messages: [], text, answer_text: null, citations: [],
  });
  assert.equal(outcomes.some((o) => o.passed === true), false, JSON.stringify(outcomes));
});

test('wrong-cites-sliced-number', () => {
  const checks: CheckSpec[] = [{ kind: 'cites_items', expected: ['it-1'], fact: '48250' }];
  const sliced = { item_id: 'it-1', start_char: 0, end_char: '48250'.length, canonical_url: null, title: null, secure: false };
  const invalid = { ...sliced, item_id: 'missing-item' };
  const reply: NormalizedReply = {
    first_tool: 'olympus_answer', ids: [sliced.item_id, invalid.item_id], messages: [],
    text: '48250 EUR', answer_text: '48250 EUR', citations: [sliced, invalid],
  };
  const outcomes = {
    combined: scoreChecks(checks, reply, { 'it-1': '48250000 EUR' }),
    slicedOnly: scoreChecks(checks, { ...reply, ids: [sliced.item_id], citations: [sliced] }, { 'it-1': '48250000 EUR' }),
    invalidExtraOnly: scoreChecks(checks, reply, { 'it-1': '48250 EUR' }),
  };
  assert.equal(Object.values(outcomes).flat().some((o) => o.passed === true), false, JSON.stringify(outcomes));
});

test('wrong-loader-missing-expected', () => {
  const payload = { asks: [{
    id: 'missing-expected', question: 'Find the kiln receipt.', language: 'en',
    expected_first_tool: 'olympus_search', checks: [{ kind: 'ids_exact_set' }], level: 0,
  }] };
  assert.throws(() => {
    const loaded = loadAsks(payload);
    console.log(`wrong-loader-missing-expected accepted ${JSON.stringify(loaded)}`);
  }, Error);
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
    [bill]: 'Final invoice BILL-EL-519 for Studio B electrical work: Sub-panel breaker upgrade (100A) 2,450 EUR, Three-phase kiln conduit run 1,890 EUR, Surge arrestor module 620 EUR. Total 4,960 EUR.',
  };
  const text = [
    'Proposal PROP-EL-304',
    'Sub-panel breaker upgrade (100A) | 2,450 EUR | NOT INCLUDED',
    'Three-phase kiln conduit run | 1,890 EUR | NOT INCLUDED',
    'Surge arrestor module | 620 EUR | INCLUDED',
  ].join('\n');
  // The E4 practice ask's checks with its fixture references resolved.
  const outcomes = scoreChecks([
    { kind: 'first_tool', expected: 'olympus_answer' },
    { kind: 'answer_states', expected: ['PROP-EL-304', '2,450 EUR', '1,890 EUR', '620 EUR', 'NOT INCLUDED'] },
    { kind: 'cites_items', expected: [proposal, bill], item_facts: { [proposal]: 'PROP-EL-304', [bill]: '620 EUR' } },
  ], {
    first_tool: 'olympus_answer', ids: [proposal, bill], messages: [], text, answer_text: text,
    citations: Object.entries(itemTexts).map(([item_id, body]) => ({
      item_id, start_char: 0, end_char: body.length, canonical_url: null, title: null, secure: false,
    })),
  }, itemTexts);
  assert.equal(outcomes.some((o) => o.kind === 'answer_states' && o.passed === true), false, JSON.stringify(outcomes));
});
