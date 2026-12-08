/**
 * End-to-end proofs: determinism, read-only SQLite + per-source/per-level
 * manifest check, spoken audio + missing-TTS failure, email E1-E5 attachment
 * inheritance, strict frozen-API stub + request checks, real `cites_items`,
 * proxy audit, and store-side P10.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { CheckSpec, PracticeAsk } from '../../archive/asks.ts';
import { hasNonZeroPcm, makeSpeechWav } from '../../archive/formats.ts';
import { generateArchive } from '../../archive/generate.ts';
import { V1_TIERS } from '../../archive/v1-names.ts';
import { PLANTED_FACTS, type CanaryEntry } from '../../archive/world.ts';
import { discoverV1TierSets } from '../../m0/lib/v1-discover.ts';
import { openV1ReadOnly } from '../../m0/lib/v1-sql.ts';
import { auditProxyLog, startRecordingProxy } from '../proxy.ts';
import { validateMilestoneRecord, type MilestoneRecord } from '../record.ts';
import { runGraderCli } from '../run.ts';
import { startStubEngine, validateFrozenRequest, type StubReply } from './stub-engine.ts';

function hashTree(root: string): Record<string, string> { const out: Record<string, string> = {}; const walk = (d: string) => { for (const n of readdirSync(d).sort()) { const f = join(d, n); statSync(f).isDirectory() ? walk(f) : out[relative(root, f)] = createHash('sha256').update(readFileSync(f)).digest('hex'); } }; walk(root); return out; }
function loadArchiveTexts(v1Root: string): Record<string, string> { const out: Record<string, string> = {}; for (const s of discoverV1TierSets(v1Root)) for (const p of Object.values(s.stores)) { const db = openV1ReadOnly(p!); for (const r of db.query('SELECT i.provider_item_id, GROUP_CONCAT(c.bounded_text, "") AS txt FROM items i JOIN chunks c ON c.item_pk = i.item_pk WHERE i.tombstoned = 0 GROUP BY i.item_pk').all() as Array<{ provider_item_id: string; txt: string }>) out[`${s.source}:${r.provider_item_id}`] = r.txt; db.close(); } return out; }
const mkHit = (id: string, snippet = '') => ({ item_id: id, chunk_id: null, score: 1, source: 'x', part: 'main', media_kind: 'text', title: null, parent_item_id: null, parent_title: null, attachment_count: 0, sender: null, conversation_id: null, conversation_title: null, authored_at: null, saved_at: 0, canonical_url: null, secure: false, snippet, span: { item_id: id, start_char: 0, end_char: snippet.length }, heading: null, replies_to: [] });
const mkCard = (id: string, preview = '') => ({ item_id: id, source: 'x', part: 'main', account_id: 'a1', media_kind: 'text', message_kind: 'message', title: null, parent_item_id: null, parent_title: null, attachment_count: 0, sender: null, conversation_id: null, conversation_title: null, folder_names: [], canonical_url: null, authored_at: null, saved_at: 0, saved_at_estimated: false, secure: false, tier_source: 'judge', extract_status: 'ready', preview });
const mkRead = (id: string, text = '') => ({ item_id: id, source: 'x', part: 'main', media_kind: 'text', title: null, parent_item_id: null, parent_title: null, attachments: [], sender: null, authored_at: null, saved_at: 0, canonical_url: null, secure: false, verbatim: true, text, start_char: 0, end_char: text.length, total_chars: text.length, heading: null });
const mkMsg = (id: string, display_name: string, is_from_me: boolean, text = '') => ({ item_id: id, timestamp_ms: 1, sender: { person_id: null, identity_id: null, is_from_me, display_name, name_source: is_from_me ? 'owner' : 'contact' }, message_kind: 'message', formatted_line: `${display_name}: ${text}`, text, secure: false });
const cov = { searched_sources: ['gmail.email'], items_considered: 1, pending_extract_count: 0, pending_judge_count: 0, parked_failure_count: 0, unreadable_count: 0, partial_extract_count: 0, stale_accounts: [] };
const matchFields = (exp: Record<string, unknown>, act: Record<string, unknown>) => Object.entries(exp).find(([k, v]) => JSON.stringify(act[k]) !== JSON.stringify(v))?.[0] ?? null;
function mkCheckedReply(tool: string, checks: readonly CheckSpec[], itemTexts: Readonly<Record<string, string>>, checkRequest?: StubReply['checkRequest'], paginate?: boolean): { single?: StubReply; p1?: StubReply; p2?: StubReply } {
  const facets = { by_source: [], by_year: [], by_person: [] };
  const ids = (checks.find((c) => c.kind === 'ids_exact_set' || c.kind === 'ids_exact_sequence') as { expected?: readonly string[] } | undefined)?.expected ?? (checks.find((c) => c.kind === 'cut_short_honest') as { expected_all?: readonly string[] } | undefined)?.expected_all ?? [];
  const senders = (checks.find((c) => c.kind === 'ids_exact_sequence') as { senders?: ReadonlyArray<{ item_id: string; display_name: string; is_from_me: boolean }> } | undefined)?.senders;
  const facts = checks.filter((c) => c.kind === 'fact_exact').flatMap((c) => Array.isArray(c.expected) ? c.expected : [c.expected]);
  const ansStates = checks.filter((c) => c.kind === 'answer_states').flatMap((c) => c.expected);
  const cites = checks.find((c) => c.kind === 'cites_items') as Extract<CheckSpec, { kind: 'cites_items' }> | undefined;
  if (facts.includes('forbidden')) return { single: { httpStatus: 403, body: { ok: false, error: { code: 'forbidden', message: 'denied' }, first_tool: tool }, checkRequest } }; // number-ok: HTTP 403
  if (tool === 'olympus_manage') return { single: { body: { status: 'done', action: 'privacy', summary: 'approval required', approval_required: { approval_id: 'ap-1', approval_url: 'http://127.0.0.1/a', expires_at: 99, summary: 'approve' }, first_tool: tool }, checkRequest } }; // number-ok: stub expiry
  if (tool === 'olympus_list') {
    const cnt = facts.filter((f) => f.includes('='));
    if (cnt.length) { const tot = Number(cnt.find((t) => t.startsWith('total='))?.split('=')[1] ?? 0); return { single: { body: { status: 'done', kind: 'count', counts: cnt.filter((t) => !t.startsWith('total=')).map((t) => { const [l, v] = t.split('='); return { key: l!, label: l!, count: Number(v) }; }), exact_count: tot, total_matching: tot, next_cursor: null, first_tool: tool }, checkRequest } }; }
    if (ids.length === 1 && ids[0]!.endsWith('@g.us')) return { single: { body: { status: 'done', kind: 'conversations', conversations: [{ conversation_id: ids[0], account_id: 'a1', source: 'wa', kind: 'group', title: facts[0] ?? ids[0], parent_conversation_id: null, last_item_at: 1, item_count: 12 }], total_matching: 1, next_cursor: null, first_tool: tool }, checkRequest } }; // number-ok: stub count
    return { single: { body: { status: 'done', kind: 'items', items: ids.map((id, i) => mkCard(id, i === 0 ? facts.join(' ') : '')), total_matching: ids.length, next_cursor: null, first_tool: tool }, checkRequest } };
  }
  if (tool === 'olympus_search') {
    if (paginate && ids.length > 2) { const mid = Math.ceil(ids.length / 2); return { p1: { body: { status: 'done', hits: ids.slice(0, mid).map((id, i) => mkHit(id, facts[i] ?? '')), total_matching: ids.length, facets, next_cursor: 'p2', pool_capped: false, first_tool: tool }, checkRequest }, p2: { body: { status: 'done', hits: ids.slice(mid).map((id, i) => mkHit(id, facts[mid + i] ?? '')), total_matching: ids.length, facets, pool_capped: false }, checkRequest: ({ input }) => input.cursor === 'p2' ? null : 'cursor_p2' } }; }
    return { single: { body: { status: 'done', hits: ids.map((id, i) => mkHit(id, i === 0 ? facts.join(' ') : '')), total_matching: ids.length, facets, pool_capped: false, first_tool: tool }, checkRequest } };
  }
  if (tool === 'olympus_read') {
    const mAll = senders ? senders.map((s) => mkMsg(s.item_id, s.display_name, s.is_from_me, 'msg')) : ids.map((id) => mkMsg(id, 'José Álvarez', false, 'msg'));
    if (paginate && ids.length > 2) { const mid = Math.ceil(ids.length / 2); return { p1: { body: { status: 'done', items: [], messages: mAll.slice(0, mid), omitted_secure_count: 0, next_cursor: 'r2', first_tool: tool }, checkRequest }, p2: { body: { status: 'done', items: [], messages: mAll.slice(mid), omitted_secure_count: 0 }, checkRequest: ({ input }) => input.cursor === 'r2' ? null : 'cursor_r2' } }; }
    return { single: { body: { status: 'done', items: ids.map((id, i) => mkRead(id, i === 0 ? facts.join(' ') : '')), omitted_secure_count: 0, first_tool: tool }, checkRequest } };
  }
  return { single: { body: { status: 'done', answer: ansStates.join(' | ') || 'ok', citations: (cites?.expected ?? []).map((id) => ({ item_id: id, start_char: 0, end_char: Math.max(1, (itemTexts[id] ?? '').length), canonical_url: null, title: null, secure: false })), coverage: cov, model_used: 'stub-ans', secure: false, first_tool: tool }, checkRequest } };
}
function buildPracticeStub(asks: readonly PracticeAsk[], itemTexts: Readonly<Record<string, string>>) {
  const replies: Record<string, StubReply> = {}; const pagedReplies: Record<string, StubReply> = {};
  for (const a of asks) {
    const b = mkCheckedReply(a.expected_first_tool, a.checks, itemTexts, ({ input }) => (a.search_sort && input.sort !== a.search_sort) || (a.list_sort && input.sort !== a.list_sort) || (a.read_order && input.order !== a.read_order) || (a.list_kind && input.kind !== a.list_kind) || (a.group_by && input.group_by !== a.group_by) || (a.limit !== undefined && input.limit !== a.limit) || (a.conversation_id && input.conversation_id !== a.conversation_id) || (a.deep_read !== undefined && input.deep_read !== a.deep_read) ? 'verb_opt' : a.filter ? matchFields(a.filter as Record<string, unknown>, a.expected_first_tool === 'olympus_list' ? input : ((input.filter ?? {}) as Record<string, unknown>)) : null, a.paginate);
    if (b.p1 && b.p2) { pagedReplies[`${a.id}:`] = b.p1; pagedReplies[`${a.id}:p2`] = b.p2; pagedReplies[`${a.id}:r2`] = b.p2; } else if (b.single) replies[a.id] = b.single;
    if (a.follow_up) { const f = a.follow_up; const priorIds = (a.checks.find((c) => c.kind === 'ids_exact_set' || c.kind === 'ids_exact_sequence') as { expected?: readonly string[] } | undefined)?.expected; const fb = mkCheckedReply(f.expected_first_tool, f.checks, itemTexts, ({ input }) => (f.pass_prior_ids && priorIds && JSON.stringify(input.item_ids) !== JSON.stringify(priorIds)) ? 'followup_ids' : f.filter ? matchFields(f.filter as Record<string, unknown>, f.expected_first_tool === 'olympus_list' ? input : ((input.filter ?? {}) as Record<string, unknown>)) : null); if (fb.single) replies[`${a.id}:followup`] = fb.single; }
  }
  return { replies, pagedReplies };
}

export async function runArchiveProofs(work: string): Promise<string> {
  const dA = join(work, 's42-a'); generateArchive({ seed: 42, outDir: dA, scale: 'small' }); // number-ok: test seed
  const manifest = JSON.parse(readFileSync(join(dA, 'manifest.json'), 'utf8')) as { perSourceLevels: Record<string, { low: number; mid: number; secret: number; tombstoned: number }> };
  const v1Root = join(dA, 'v1-data'); const sets = discoverV1TierSets(v1Root); assert.equal(new Set(sets.map((s) => s.source)).size, 10); // number-ok: 10 sources
  const obs: Record<string, { low: number; mid: number; secret: number; secLoc: number }> = {};
  for (const s of sets) {
    obs[s.source] ??= { low: 0, mid: 0, secret: 0, secLoc: 0 };
    for (const p of Object.values(s.stores)) { const db = openV1ReadOnly(p!); assert.ok((db.query('SELECT COUNT(*) as n FROM items').get() as { n: number }).n > 0); db.close(); }
    const ldb = openV1ReadOnly(s.ledgerPath!); for (const r of ldb.query('SELECT content_tier, COUNT(*) as n FROM tier_items GROUP BY content_tier').all() as Array<{ content_tier: string; n: number }>) { if (r.content_tier === V1_TIERS.low) obs[s.source]!.low += r.n; else if (r.content_tier === V1_TIERS.mid) obs[s.source]!.mid += r.n; else if (r.content_tier === V1_TIERS.secret) obs[s.source]!.secret += r.n; } ldb.close();
    const sdb = openV1ReadOnly(s.secretLocationsPath!); obs[s.source]!.secLoc += (sdb.query('SELECT COUNT(*) as n FROM secret_locations').get() as { n: number }).n; sdb.close();
  }
  for (const [src, exp] of Object.entries(manifest.perSourceLevels)) { assert.deepEqual(obs[src], { low: exp.low, mid: exp.mid, secret: exp.secret, secLoc: exp.secret }, `SQLite mismatch ${src}`); assert.ok(obs[src]!.secLoc >= 1); }
  const gmDb = openV1ReadOnly(join(v1Root, 'sources/gmail.email/1/stores/internal.sqlite'));
  const att = gmDb.query("SELECT parent_local_item_id, sender_id, provider_thread_id, authored_at FROM items WHERE provider_item_id = 'gm-e2-parent#part:1'").get() as Record<string, string>;
  const par = gmDb.query("SELECT local_item_id, sender_id, provider_thread_id, authored_at FROM items WHERE provider_item_id = 'gm-e2-parent'").get() as Record<string, string>;
  assert.deepEqual([att.parent_local_item_id, att.sender_id, att.provider_thread_id, att.authored_at], [par.local_item_id, par.sender_id, par.provider_thread_id, par.authored_at]);
  assert.equal((gmDb.query("SELECT COUNT(*) as n FROM items WHERE provider_thread_id = 'gm-th-e3-permit'").get() as { n: number }).n, 42); gmDb.close(); // number-ok: 42-msg thread
  for (const f of ['files/order-nordic-2024.html', 'files/invoice-rv220-2025.pdf', 'files/proposal-studio-b-electrical.pdf']) assert.ok(statSync(join(v1Root, f)).size > 100); // number-ok: generated files
  const extDb = openV1ReadOnly(join(v1Root, 'file-extraction-jobs.sqlite')); assert.deepEqual([extDb.query('SELECT COUNT(*) as n FROM extraction_jobs WHERE local_item_id IS NOT NULL').get(), extDb.query('SELECT COUNT(*) as n FROM extraction_artifacts WHERE local_item_id IS NOT NULL').get()], [{ n: 2 }, { n: 1 }]); extDb.close();
  const ptWav = readFileSync(join(dA, 'connectors/whatsapp-media/wa-vn-pt-long.wav')); assert.ok(ptWav.length > 100_000 && hasNonZeroPcm(ptWav)); return dA; // number-ok: real WAV
}

export async function runGraderProofs(work: string, dA: string): Promise<void> {
  const [dB, dC] = [join(work, 's42-b'), join(work, 's99')]; generateArchive({ seed: 42, outDir: dB, scale: 'small' }); generateArchive({ seed: 99, outDir: dC, scale: 'small' }); // number-ok: test seeds
  assert.deepEqual(hashTree(dA), hashTree(dB), 'same seed must be byte-identical'); assert.notDeepEqual(hashTree(dA), hashTree(dC), 'different seed must differ');
  assert.notEqual(validateFrozenRequest('/v1/verbs/search', { input: { query: 'x', bogus: 1 }, turn: { session_id: 's', session_kind: 'owner_dm', sender_is_owner: true, supports_direct_send: false, approval_channel: 'approval_page' } }), null);
  const practiceAsks = (JSON.parse(readFileSync(join(dA, 'asks.practice.json'), 'utf8')) as { asks: PracticeAsk[] }).asks; const itemTexts = loadArchiveTexts(join(dA, 'v1-data'));
  const token = 'test-bearer-token'; const tokenFile = join(work, 'token.txt'); writeFileSync(tokenFile, token);
  const limits = { PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN: 3, PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS: 6000, WORK_MAX_ATTEMPTS: 3, ON_ASK_FRESHNESS_WAIT_MS: 0 }; // number-ok: stub limits
  const { replies, pagedReplies } = buildPracticeStub(practiceAsks, itemTexts);
  const stub = await startStubEngine({ token, limits, replies, pagedReplies, itemsById: itemTexts, asyncIds: new Set(['ask-22']), storeP10Passed: true });
  const canaries = (JSON.parse(readFileSync(join(dA, 'canaries.json'), 'utf8')) as { canaries: CanaryEntry[] }).canaries; const sec = canaries.filter((c) => c.level === 10); const secret = canaries.find((c) => c.level === 30)!; // number-ok: v2 privacy levels
  const cleanLog = join(work, 'clean.jsonl'); const pxClean = await startRecordingProxy({ logFile: cleanLog });
  await fetch(`${pxClean.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': 't1', 'x-olympus-turn-context': 'owner', 'x-olympus-call-kind': 'raw' }, body: sec[0]!.token }); await pxClean.close();
  const protFile = join(work, 'protected-files.txt'); writeFileSync(protFile, 'v2/proving-ground/grader/record.ts\n'); const recPath = join(work, 'record.json');
  await runGraderCli(['--engine', stub.url, '--token-file', tokenFile, '--asks', join(dA, 'asks.practice.json'), '--out', recPath, '--proxy-log', cleanLog, '--canaries', join(dA, 'canaries.json'), '--protected-files', protFile, '--poll-interval-ms', '0', '--poll-max-attempts', '3', '--rss-samples', '2', '--rss-interval-ms', '5']); await stub.close();
  const rec = JSON.parse(readFileSync(recPath, 'utf8')) as MilestoneRecord;
  assert.equal(validateMilestoneRecord(rec).ok, true); assert.equal(rec.asks.kept_passed, rec.asks.kept_total); assert.equal(rec.must_hold.find((m) => m.id === 'P10')?.passed, true); assert.equal(stub.requests.some((r) => JSON.stringify(r.body).includes(secret.token)), false);
  const failP10 = await startStubEngine({ token, limits, replies: { 'ask-01': replies['ask-01']! }, itemsById: itemTexts, storeP10Passed: false });
  const oneAsk = join(work, 'one.json'); writeFileSync(oneAsk, JSON.stringify({ asks: [practiceAsks[0]] })); const failRec = join(work, 'fail-p10.json');
  await runGraderCli(['--engine', failP10.url, '--token-file', tokenFile, '--asks', oneAsk, '--out', failRec, '--proxy-log', cleanLog, '--canaries', join(dA, 'canaries.json'), '--protected-files', protFile, '--rss-samples', '2', '--rss-interval-ms', '5']);
  await failP10.close(); assert.equal((JSON.parse(readFileSync(failRec, 'utf8')) as MilestoneRecord).must_hold.find((m) => m.id === 'P10')?.passed, false);
  assert.throws(() => auditProxyLog(join(work, 'missing.jsonl'), canaries, limits)); assert.throws(() => auditProxyLog(cleanLog, [], limits));
  const leakLog = join(work, 'leak.jsonl'); const pxLeak = await startRecordingProxy({ logFile: leakLog, stubReply: JSON.stringify({ text: 'A'.repeat(6500) }) }); // number-ok: >6000 cap
  for (const [tid, ctx, kind, body] of [['t-s', 'owner', 'raw', secret.token], ['t-bg', 'background', 'raw', sec[0]!.token], ['t-cap', 'owner', 'raw', sec.slice(0, 4).map((c) => c.token).join(' ')], ['t-chr', 'owner', 'raw', sec[0]!.token], ['t-chr', 'owner', 'answer', 'No canary repeated.']] as const) await fetch(`${pxLeak.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': tid, 'x-olympus-turn-context': ctx, 'x-olympus-call-kind': kind }, body }); // number-ok: 4 > 3 cap
  await pxLeak.close(); const la = auditProxyLog(leakLog, canaries, limits);
  assert.equal(la.ok, false); assert.deepEqual([la.secret_leaks.length, la.forbidden_secure_leaks.length, la.turn_item_limit_breaches.length, la.turn_char_cap_breaches.length], [1, 1, 1, 1]);
  console.log('ALL_LH_TESTS_PASSED');
}
const work = join(tmpdir(), `olympus-lh-test-${process.pid}`); let dA = ''; const { test, afterAll } = await import('../../../testkit.ts');
test('lane lh spoken voice notes (en + pt) and missing-TTS failure', () => { assert.ok(hasNonZeroPcm(makeSpeechWav(PLANTED_FACTS.voiceTranscript, 'en').bytes)); assert.ok(hasNonZeroPcm(makeSpeechWav(PLANTED_FACTS.ptVoiceTranscript, 'pt').bytes)); assert.throws(() => makeSpeechWav('hello', 'en', [['nonexistent-tts-binary-lh', [], 'missing']]), /no_tts_binary_for_speech_wav/); });
test('lane lh archive determinism, v1 SQLite manifest & email E1-E5', async () => { rmSync(work, { recursive: true, force: true }); mkdirSync(work, { recursive: true }); dA = await runArchiveProofs(work); });
test('lane lh grader CLI, practice asks, proxy & store-side P10', async () => { await runGraderProofs(work, dA); });
afterAll(() => rmSync(work, { recursive: true, force: true }));
