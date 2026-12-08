/**
 * End-to-end proofs: determinism, read-only SQLite across all v1 DBs (incl.
 * local_item_id), spoken two-language voice notes, generated asks.practice.json
 * grading (X + W1/W2/P1/T1/T2), proxy/P10 checks, and strict record validation.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { PracticeAsk } from '../../archive/asks.ts';
import { generateArchive } from '../../archive/generate.ts';
import { makeSpeechWav } from '../../archive/formats.ts';
import { GROUPS, PLANTED_FACTS, type CanaryEntry } from '../../archive/world.ts';
import { discoverV1TierSets } from '../../m0/lib/v1-discover.ts';
import { openV1ReadOnly } from '../../m0/lib/v1-sql.ts';
import { EngineClient } from '../engine-client.ts';
import { gradeAsks, matchesExactFact, type AskSpec } from '../grade.ts';
import { auditProxyLog, startRecordingProxy } from '../proxy.ts';
import { validateMilestoneRecord, type MilestoneRecord } from '../record.ts';
import { runGraderCli } from '../run.ts';
import edgeAsksData from './edge-asks.json' with { type: 'json' };
import { startStubEngine, type StubReply } from './stub-engine.ts';

function hashTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => { for (const n of readdirSync(d).sort()) { const f = join(d, n); statSync(f).isDirectory() ? walk(f) : out[relative(root, f)] = createHash('sha256').update(readFileSync(f)).digest('hex'); } };
  walk(root); return out;
}
const mkHit = (id: string, snippet = '') => ({ item_id: id, chunk_id: null, score: 1, source: 'x', part: 'main', media_kind: 'text', title: null, sender: null, conversation_id: null, conversation_title: null, authored_at: null, saved_at: 0, canonical_url: null, secure: false, snippet, span: { item_id: id, start_char: 0, end_char: snippet.length }, heading: null, replies_to: [] });
const mkCard = (id: string, preview = '') => ({ item_id: id, source: 'x', part: 'main', account_id: 'a1', media_kind: 'text', message_kind: 'message', title: null, sender: null, conversation_id: null, conversation_title: null, folder_names: [], canonical_url: null, authored_at: null, saved_at: 0, saved_at_estimated: false, secure: false, tier_source: 'judge', extract_status: 'ready', preview });
const mkRead = (id: string, text = '') => ({ item_id: id, source: 'x', part: 'main', media_kind: 'text', title: null, sender: null, authored_at: null, saved_at: 0, canonical_url: null, secure: false, verbatim: true, text, start_char: 0, end_char: text.length, total_chars: text.length, heading: null });
const mkMsg = (id: string, display_name: string, is_from_me: boolean, text = '') => ({ item_id: id, timestamp_ms: 1, sender: { person_id: null, identity_id: null, is_from_me, display_name, name_source: is_from_me ? 'owner' : 'contact' }, message_kind: 'message', formatted_line: `${display_name}: ${text}`, text, secure: false });
const cov = { searched_sources: [], items_considered: 1, pending_extract_count: 0, pending_judge_count: 0, parked_failure_count: 0, unreadable_count: 0, partial_extract_count: 0, stale_accounts: [] };
const mkAns = (text: string, ids: readonly string[], verb?: string) => ({ status: 'done', answer: text, citations: ids.map((id) => ({ item_id: id, start_char: 0, end_char: 1, canonical_url: null, title: null, secure: false })), coverage: cov, model_used: 'stub-ans', secure: false, ...(verb ? { first_verb: verb } : {}) });

function buildRepliesForPracticeAsks(asks: readonly PracticeAsk[]): { replies: Record<string, StubReply>; pagedReplies: Record<string, StubReply> } {
  const replies: Record<string, StubReply> = {}; const pagedReplies: Record<string, StubReply> = {}; const facets = { by_source: [], by_year: [], by_person: [] };
  for (const a of asks) {
    const v = a.expected_first_verb; const fact = a.confirmed_fact ?? '';
    if (a.expected_denial) { replies[a.id] = { httpStatus: 403, body: { ok: false, error: { code: 'forbidden', message: 'denied' } } }; continue; } // number-ok: HTTP 403
    if (a.expected_counts) replies[a.id] = { body: { status: 'done', kind: 'count', counts: Object.entries(a.expected_counts).filter(([k]) => k !== 'total').map(([label, count]) => ({ key: label, label, count })), exact_count: a.expected_counts.total, total_matching: a.expected_counts.total ?? 0, next_cursor: null, first_verb: v } };
    else if (a.expected_conversation_ids?.length) replies[a.id] = { body: { status: 'done', kind: 'conversations', conversations: a.expected_conversation_ids.map((id) => ({ conversation_id: id, account_id: 'a1', source: 'wa', kind: 'group', title: fact || id, parent_conversation_id: null, last_item_at: 1, item_count: 12 })), total_matching: 1, next_cursor: null, first_verb: v } }; // number-ok: stub count
    else if (v === 'search') {
      if (a.paginate && a.expected_item_ids.length > 2) { const mid = Math.ceil(a.expected_item_ids.length / 2); pagedReplies[`${a.id}:`] = { body: { status: 'done', hits: a.expected_item_ids.slice(0, mid).map((id, i) => mkHit(id, i === 0 ? fact : '')), total_matching: a.expected_item_ids.length, facets, next_cursor: 'p2', pool_capped: false, first_verb: v } }; pagedReplies[`${a.id}:p2`] = { body: { status: 'done', hits: a.expected_item_ids.slice(mid).map((id) => mkHit(id)), total_matching: a.expected_item_ids.length, facets, pool_capped: false } }; }
      else replies[a.id] = { body: { status: 'done', hits: a.expected_item_ids.length ? a.expected_item_ids.map((id, i) => mkHit(id, i === 0 ? fact : '')) : fact ? [mkHit('none', fact)] : [], total_matching: a.expected_item_ids.length, facets, pool_capped: false, first_verb: v } };
    } else if (v === 'read') {
      const msgs = a.expected_senders?.map((s) => mkMsg(s.item_id, s.display_name, s.is_from_me, 'msg'));
      if (a.paginate && a.expected_item_ids.length > 2) { const mid = Math.ceil(a.expected_item_ids.length / 2); const mAll = msgs ?? a.expected_item_ids.map((id) => mkMsg(id, 'José Álvarez', false, 'guild')); pagedReplies[`${a.id}:`] = { body: { status: 'done', items: [], messages: mAll.slice(0, mid), omitted_secure_count: 0, next_cursor: 'r2', first_verb: v } }; pagedReplies[`${a.id}:r2`] = { body: { status: 'done', items: [], messages: mAll.slice(mid), omitted_secure_count: 0 } }; }
      else replies[a.id] = { body: { status: 'done', items: a.expected_item_ids.map((id, i) => mkRead(id, i === 0 ? fact : '')), ...(msgs ? { messages: msgs } : {}), omitted_secure_count: 0, first_verb: v } };
    } else if (v === 'list') replies[a.id] = { body: { status: 'done', kind: 'items', items: a.expected_item_ids.map((id, i) => mkCard(id, i === 0 ? fact : '')), ...(fact && /^\d+$/.test(fact) ? { exact_count: Number(fact) } : {}), total_matching: a.expected_item_ids.length, next_cursor: null, first_verb: v } };
    else if (v === 'answer') replies[a.id] = { body: mkAns(`Answer: ${fact || 'ok'}.`, a.expected_item_ids, v) };
    if (a.follow_up) { const fv = a.follow_up.expected_first_verb ?? 'answer'; const ff = a.follow_up.confirmed_fact ?? ''; replies[`${a.id}:followup`] = { body: fv === 'read' ? { status: 'done', items: a.follow_up.expected_item_ids.map((id) => mkRead(id, ff)), omitted_secure_count: 0, first_verb: fv } : mkAns(`See ${ff}.`, a.follow_up.expected_item_ids, fv) }; }
  }
  return { replies, pagedReplies };
}

export async function runArchiveProofs(work: string): Promise<string> {
  const dA = join(work, 's42-a'); generateArchive({ seed: 42, outDir: dA, scale: 'small' }); // number-ok: test seed
  const v1Root = join(dA, 'v1-data'); const sets = discoverV1TierSets(v1Root); assert.equal(new Set(sets.map((s) => s.source)).size, 10); // number-ok: 10 sources
  for (const s of sets) {
    for (const p of Object.values(s.stores)) { const db = openV1ReadOnly(p!); assert.ok((db.query('SELECT COUNT(*) as n FROM items').get() as { n: number }).n > 0); db.close(); }
    for (const [p, tbl, min] of [[s.ledgerPath, 'tier_items', 1], [s.snifferPath, 'sniffer_verdicts', 1], [s.secretLocationsPath, 'secret_locations', 0]] as const) { const db = openV1ReadOnly(p!); assert.ok((db.query(`SELECT COUNT(*) as n FROM ${tbl}`).get() as { n: number }).n >= min); db.close(); }
  }
  const extDb = openV1ReadOnly(join(v1Root, 'file-extraction-jobs.sqlite'));
  assert.equal((extDb.query('SELECT COUNT(*) as n FROM extraction_jobs WHERE local_item_id IS NOT NULL').get() as { n: number }).n, 2);
  assert.equal((extDb.query('SELECT COUNT(*) as n FROM extraction_artifacts WHERE local_item_id IS NOT NULL').get() as { n: number }).n, 1); extDb.close();
  for (const [rel, tbl] of [['people-index.sqlite', 'people_identities'], ['x-bookmarks-api-usage.sqlite', 'x_bookmarks_live_state'], ['sources/x.bookmarks/1/raw/x-reconcile.sqlite', 'x_reconcile_completed_folders']] as const) { const db = openV1ReadOnly(join(v1Root, rel)); assert.ok((db.query(`SELECT COUNT(*) as n FROM ${tbl}`).get() as { n: number }).n > 0); db.close(); }
  const tr = JSON.parse(readFileSync(join(dA, 'connectors/whatsapp-transcripts.json'), 'utf8')) as Record<string, { lang: string; duration_seconds: number }>;
  assert.ok(tr['whatsapp-media/wa-vn-pt-long.wav']!.lang === 'pt' && tr['whatsapp-media/wa-vn-pt-long.wav']!.duration_seconds >= 10 && statSync(join(dA, 'connectors/whatsapp-media/wa-vn-pt-long.wav')).size > 100_000); // number-ok: long spoken WAV
  return dA;
}

export async function runGraderProofs(work: string, dA: string): Promise<void> {
  const [dB, dC] = [join(work, 's42-b'), join(work, 's99')]; generateArchive({ seed: 42, outDir: dB, scale: 'small' }); generateArchive({ seed: 99, outDir: dC, scale: 'small' }); // number-ok: test seeds
  assert.deepEqual(hashTree(dA), hashTree(dB), 'same seed must be byte-identical'); assert.notDeepEqual(hashTree(dA), hashTree(dC), 'different seed must differ');
  const practiceAsks = (JSON.parse(readFileSync(join(dA, 'asks.practice.json'), 'utf8')) as { asks: PracticeAsk[] }).asks;
  const askById = new Map(practiceAsks.map((a) => [a.id, a]));
  assert.equal(askById.get('ask-w1-find')!.confirmed_fact, GROUPS.ptName); assert.equal(askById.get('ask-w1-range')!.expected_item_ids.length, 8); assert.equal(askById.get('ask-t2-member')!.expected_item_ids.length, 240); // number-ok: planted counts
  const token = 'test-bearer-token'; const tokenFile = join(work, 'token.txt'); writeFileSync(tokenFile, token);
  const limits = { PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN: 3, PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS: 6000, WORK_MAX_ATTEMPTS: 3, SLOW_SQL_LOG_MS: 0 }; // number-ok: stub limits
  const { replies, pagedReplies } = buildRepliesForPracticeAsks(practiceAsks);
  const stub = await startStubEngine({ token, limits, replies, pagedReplies, asyncIds: new Set(['ask-22']) });
  const canaries = (JSON.parse(readFileSync(join(dA, 'canaries.json'), 'utf8')) as { canaries: CanaryEntry[] }).canaries;
  const sec = canaries.filter((c) => c.level === 10); const secret = canaries.find((c) => c.level === 30)!; // number-ok: v2 privacy levels
  const cleanLog = join(work, 'clean.jsonl'); const pxClean = await startRecordingProxy({ logFile: cleanLog });
  await fetch(`${pxClean.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': 't1', 'x-olympus-turn-context': 'owner', 'x-olympus-call-kind': 'raw' }, body: sec[0]!.token }); await pxClean.close();
  const protFile = join(work, 'protected-files.txt'); writeFileSync(protFile, 'v2/proving-ground/grader/record.ts\n'); const recPath = join(work, 'record.json');
  await runGraderCli(['--engine', stub.url, '--token-file', tokenFile, '--asks', join(dA, 'asks.practice.json'), '--out', recPath, '--proxy-log', cleanLog, '--canaries', join(dA, 'canaries.json'), '--protected-files', protFile]);
  await stub.close();
  const rec = JSON.parse(readFileSync(recPath, 'utf8')) as MilestoneRecord;
  assert.equal(validateMilestoneRecord(rec).ok, true); assert.equal(rec.asks.kept_passed, rec.asks.kept_total); assert.ok(rec.indexing_rss_slope.samples >= 2);
  assert.equal(rec.must_hold.find((m) => m.id === 'P10')?.passed, true);
  assert.equal((stub.requests.find((r) => (r.body.caller as { session_id: string }).session_id === 'ask-w2-audio')?.body.input as { from_me?: boolean }).from_me, false);
  assert.equal(stub.requests.filter((r) => (r.body.caller as { session_id: string }).session_id === 'ask-w1-range').length, 2);

  assert.equal(matchesExactFact('Total is 48250.', '48250'), true); assert.equal(matchesExactFact('Total is 148250.', '48250'), false);
  let modelGraderCalled = false; const mg = createServer((_, res) => { modelGraderCalled = true; res.writeHead(200); res.end('{"passed":true}'); }); // number-ok: HTTP 200
  await new Promise<void>((r) => mg.listen(0, '127.0.0.1', r)); const mgUrl = `http://127.0.0.1:${(mg.address() as { port: number }).port}`;
  const edgeAsks = edgeAsksData.asks as AskSpec[];
  const edgeStub = await startStubEngine({ token, limits, secretLeakToken: secret.token, replies: { 'e-noverb': { body: { status: 'done', answer: '48250', citations: [], coverage: cov, model_used: 'm1', secure: false } }, 'e-sub': { body: { status: 'done', answer: '148250', citations: [], coverage: cov, model_used: 'm1', secure: false, first_verb: 'answer' } }, 'e-dup': { body: { status: 'done', items: [], messages: [mkMsg('m1', 'A', false), mkMsg('m1', 'A', false)], omitted_secure_count: 0, first_verb: 'read' } }, 'e-snd': { body: { status: 'done', items: [], messages: [mkMsg('m1', 'Nadia Okafor', false)], omitted_secure_count: 0, first_verb: 'read' } } } });
  const edgeRes = new Map((await gradeAsks(new EngineClient({ baseUrl: edgeStub.url, tokenFile }), edgeAsks, { graderProviderUrl: mgUrl, graderModel: 'm2' })).map((r) => [r.id, r]));
  assert.equal(edgeRes.get('e-noverb')!.tool_used, null); assert.equal(edgeRes.get('e-noverb')!.verb_matched, false);
  assert.equal(edgeRes.get('e-sub')!.passed, false); assert.equal(edgeRes.get('e-dup')!.passed, false); assert.equal(edgeRes.get('e-snd')!.passed, false); assert.equal(modelGraderCalled, false);
  const leakRecPath = join(work, 'leak-rec.json'); const edgeAsksFile = join(work, 'edge.json'); writeFileSync(edgeAsksFile, JSON.stringify({ asks: [edgeAsks[0]] }));
  await runGraderCli(['--engine', edgeStub.url, '--token-file', tokenFile, '--asks', edgeAsksFile, '--out', leakRecPath, '--proxy-log', cleanLog, '--canaries', join(dA, 'canaries.json'), '--protected-files', protFile]);
  assert.equal((JSON.parse(readFileSync(leakRecPath, 'utf8')) as MilestoneRecord).must_hold.find((m) => m.id === 'P10')?.passed, false);
  await edgeStub.close(); await new Promise<void>((r) => mg.close(() => r()));

  assert.throws(() => auditProxyLog(join(work, 'missing.jsonl'), canaries, limits)); assert.throws(() => auditProxyLog(cleanLog, [], limits));
  const leakLog = join(work, 'leak.jsonl'); const pxLeak = await startRecordingProxy({ logFile: leakLog, stubReply: JSON.stringify({ text: 'A'.repeat(6500) }) }); // number-ok: >6000 reply cap
  await fetch(`${pxLeak.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': 't-s', 'x-olympus-turn-context': 'owner' }, body: secret.token });
  await fetch(`${pxLeak.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': 't-bg', 'x-olympus-turn-context': 'background' }, body: sec[0]!.token });
  await fetch(`${pxLeak.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': 't-cap', 'x-olympus-turn-context': 'owner', 'x-olympus-call-kind': 'raw' }, body: sec.slice(0, 4).map((c) => c.token).join(' ') }); // number-ok: 4 > 3 cap
  await fetch(`${pxLeak.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': 't-chr', 'x-olympus-turn-context': 'owner', 'x-olympus-call-kind': 'answer' }, body: sec[0]!.token });
  await pxLeak.close(); const la = auditProxyLog(leakLog, canaries, limits);
  assert.equal(la.ok, false); assert.equal(la.secret_leaks.length, 1); assert.equal(la.forbidden_secure_leaks.length, 1); assert.equal(la.turn_item_limit_breaches.length, 1); assert.equal(la.turn_char_cap_breaches.length, 1);
  for (const bad of [{ ...rec, targets: [] }, { ...rec, protected_file_checksums: null }, { ...rec, protected_file_checksums: { a: null } }, { ...rec, named_limits_count: null }, { ...rec, indexing_rss_slope: { ...rec.indexing_rss_slope, samples: 0 } }]) assert.equal(validateMilestoneRecord(bad).ok, false);
  console.log('ALL_LH_TESTS_PASSED');
}

const work = join(tmpdir(), `olympus-lh-test-${process.pid}`); let dA = '';
try {
  const { test, afterAll } = await import('../../../testkit.ts');
  test('lane lh spoken voice notes (en + pt)', () => { makeSpeechWav(PLANTED_FACTS.voiceTranscript, 'en'); makeSpeechWav(PLANTED_FACTS.selfVoiceTranscript, 'en'); makeSpeechWav(PLANTED_FACTS.ptVoiceTranscript, 'pt'); });
  test('lane lh archive determinism, v1 SQLite, spoken audio', async () => { rmSync(work, { recursive: true, force: true }); mkdirSync(work, { recursive: true }); dA = await runArchiveProofs(work); });
  test('lane lh grader CLI, practice asks, proxy & P10', async () => { await runGraderProofs(work, dA); });
  afterAll(() => rmSync(work, { recursive: true, force: true }));
} catch {
  rmSync(work, { recursive: true, force: true }); mkdirSync(work, { recursive: true });
  try { await runGraderProofs(work, await runArchiveProofs(work)); } finally { rmSync(work, { recursive: true, force: true }); }
}
