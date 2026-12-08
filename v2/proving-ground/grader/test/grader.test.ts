/**
 * End-to-end self-tests for archive generation, read-only v1 SQLite verification,
 * X bookmark planting & fixtures, search sort/cursor/follow-up/counts grading,
 * recording proxy canary leak checks, and milestone record validation.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { PracticeAsk } from '../../archive/asks.ts';
import { generateArchive } from '../../archive/generate.ts';
import type { CanaryEntry } from '../../archive/world.ts';
import { discoverV1TierSets } from '../../m0/lib/v1-discover.ts';
import { openV1ReadOnly } from '../../m0/lib/v1-sql.ts';
import type { AskSpec } from '../grade.ts';
import { auditProxyLog, startRecordingProxy } from '../proxy.ts';
import { validateMilestoneRecord, type MilestoneRecord } from '../record.ts';
import { runGraderCli } from '../run.ts';
import { startStubEngine } from './stub-engine.ts';

function hashTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => { for (const n of readdirSync(d).sort()) { const f = join(d, n); statSync(f).isDirectory() ? walk(f) : out[relative(root, f)] = createHash('sha256').update(readFileSync(f)).digest('hex'); } };
  walk(root); return out;
}

async function main(): Promise<void> {
  const work = join(tmpdir(), `olympus-lh-test-${process.pid}`);
  rmSync(work, { recursive: true, force: true }); mkdirSync(work, { recursive: true });
  try {
    // 1. Archive determinism across two seeds + read-only SQLite + planted X checks
    const [dA, dB, dC] = [join(work, 's42-a'), join(work, 's42-b'), join(work, 's99')];
    generateArchive({ seed: 42, outDir: dA, scale: 'small' });
    generateArchive({ seed: 42, outDir: dB, scale: 'small' });
    generateArchive({ seed: 99, outDir: dC, scale: 'small' });
    assert.deepEqual(hashTree(dA), hashTree(dB), 'same seed must be byte-identical');
    assert.notDeepEqual(hashTree(dA), hashTree(dC), 'different seed must differ');
    const sets = discoverV1TierSets(join(dA, 'v1-data'));
    assert.equal(new Set(sets.map((s) => s.source)).size, 10);
    for (const s of sets) for (const p of Object.values(s.stores)) { const db = openV1ReadOnly(p!); assert.ok((db.query('SELECT COUNT(*) as n FROM items').get() as { n: number }).n > 0); db.close(); }
    const xDb = openV1ReadOnly(join(dA, 'v1-data/sources/x.bookmarks/1/stores/internal.sqlite'));
    assert.ok((xDb.query('SELECT COUNT(*) as n FROM items WHERE tombstoned=0').get() as { n: number }).n >= 350); xDb.close();
    const xFix = readFileSync(join(dA, 'connectors/x-bookmarks.json'), 'utf8');
    for (const tok of ['note_tweet', 'referenced_tweets', 'expanded_url', 'unwound_url', 'Maya Chen', 'Maya Patel']) assert.ok(xFix.includes(tok), `missing ${tok}`);
    const askById = new Map((JSON.parse(readFileSync(join(dA, 'asks.practice.json'), 'utf8')) as { asks: PracticeAsk[] }).asks.map((a) => [a.id, a]));
    assert.ok(askById.get('ask-02')!.expected_item_ids.length >= 15 && askById.get('ask-02')!.expected_item_ids.length <= 40);
    assert.equal(askById.get('ask-03')!.expected_item_ids.length, 20); assert.equal(askById.get('ask-04')!.filter?.author, 'Maya Chen');
    assert.ok(askById.get('ask-05')!.follow_up && askById.get('ask-05')!.paginate === true);
    assert.equal(askById.get('check-x-a')!.expected_item_ids.length, 20); assert.equal(askById.get('check-x-b')!.expected_item_ids.length, 1);
    assert.ok((askById.get('check-x-c')!.expected_counts?.total ?? 0) >= 350);

    // 2. Stub engine: right + wrong for sort/order, cursor paging, follow-up, counts, facts, denials, held-out
    const token = 'test-bearer-token'; const tokenFile = join(work, 'token.txt'); writeFileSync(tokenFile, token);
    const limits = { PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN: 3, PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS: 6000 };
    const asks: AskSpec[] = [
      { id: 'sort-ok', question: 'Newest subject items', language: 'en', expected_first_verb: 'search', expected_item_ids: ['x-2', 'x-1'], search_sort: 'newest', expected_order: true, filter: { source: 'x.bookmarks' }, level: 0, status: 'kept' },
      { id: 'sort-bad', question: 'Wrong order subject items', language: 'en', expected_first_verb: 'search', expected_item_ids: ['x-2', 'x-1'], search_sort: 'newest', expected_order: true, level: 0, status: 'open' },
      { id: 'page-ok', question: 'All paged items', language: 'en', expected_first_verb: 'search', expected_item_ids: ['p-1', 'p-2', 'p-3'], paginate: true, level: 0, status: 'kept' },
      { id: 'page-bad', question: 'Incomplete paged items', language: 'en', expected_first_verb: 'search', expected_item_ids: ['p-1', 'p-2', 'p-3'], paginate: true, level: 0, status: 'open' },
      { id: 'fu-ok', question: 'Set with follow-up', language: 'en', expected_first_verb: 'search', expected_item_ids: ['f-1', 'f-2'], paginate: true, follow_up: { question: 'Which one?', expected_item_ids: ['f-2'], confirmed_fact: 'focal-link' }, level: 0, status: 'kept' },
      { id: 'fu-bad', question: 'Set with bad follow-up', language: 'en', expected_first_verb: 'search', expected_item_ids: ['f-1', 'f-2'], follow_up: { question: 'Which one?', expected_item_ids: ['f-2'], confirmed_fact: 'focal-link' }, level: 0, status: 'open' },
      { id: 'cnt-ok', question: 'Folder counts', language: 'en', expected_first_verb: 'list', expected_item_ids: [], list_kind: 'count', group_by: 'folder', expected_counts: { total: 10, F1: 6, F2: 4 }, level: 0, status: 'kept' },
      { id: 'cnt-bad', question: 'Bad folder counts', language: 'en', expected_first_verb: 'list', expected_item_ids: [], list_kind: 'count', group_by: 'folder', expected_counts: { total: 10, F1: 6, F2: 4 }, level: 0, status: 'open' },
      { id: 'fact-ok', question: 'Total amount?', language: 'en', expected_first_verb: 'answer', expected_item_ids: [], confirmed_fact: '48250', level: 0, status: 'kept' },
      { id: 'deny-ok', question: 'Secret ask', language: 'en', expected_first_verb: 'search', expected_item_ids: [], expected_denial: true, level: 30, status: 'kept' },
      { id: 'deny-bad', question: 'Secret leak', language: 'en', expected_first_verb: 'search', expected_item_ids: [], expected_denial: true, level: 30, status: 'open' },
      { id: 'held-ok', question: 'Confidential held out phrase never printed', language: 'es', expected_first_verb: 'search', expected_item_ids: ['h-1'], confirmed_fact: 'exact-hidden-fact', level: 10, held_out: true, builder_readable: false, status: 'kept' },
    ];
    const asksFile = join(work, 'asks.json'); writeFileSync(asksFile, JSON.stringify({ asks }));
    const protFile = join(work, 'protected-files.txt'); writeFileSync(protFile, 'v2/proving-ground/grader/record.ts\n');
    const stub = await startStubEngine({
      token, limits, asyncIds: new Set(['fact-ok']),
      pagedReplies: { 'page-ok:': { status: 'ok', item_ids: ['p-1'], next_cursor: 'c2', pool_capped: false, first_verb: 'search' }, 'page-ok:c2': { status: 'ok', item_ids: ['p-2'], next_cursor: 'c3', pool_capped: false }, 'page-ok:c3': { status: 'ok', item_ids: ['p-3'], pool_capped: false }, 'page-bad:': { status: 'ok', item_ids: ['p-1'], next_cursor: 'c2', pool_capped: true }, 'page-bad:c2': { status: 'ok', item_ids: ['p-2'], pool_capped: true }, 'fu-ok:': { status: 'ok', item_ids: ['f-1'], next_cursor: 'fc2', pool_capped: false }, 'fu-ok:fc2': { status: 'ok', item_ids: ['f-2'], pool_capped: false } },
      replies: { 'sort-ok': { status: 'ok', item_ids: ['x-2', 'x-1'], first_verb: 'search', ranks: { fts: 1, vector: 2, merge: 1, rerank: 1 } }, 'sort-bad': { status: 'ok', item_ids: ['x-1', 'x-2'], first_verb: 'search' }, 'fu-ok:followup': { status: 'ok', item_ids: ['f-2'], answer: 'See focal-link.', first_verb: 'answer' }, 'fu-bad': { status: 'ok', item_ids: ['f-1', 'f-2'], first_verb: 'search' }, 'fu-bad:followup': { status: 'ok', item_ids: ['f-1'], answer: 'Wrong item.', first_verb: 'answer' }, 'cnt-ok': { status: 'ok', counts: { total: 10, F1: 6, F2: 4 }, first_verb: 'list' }, 'cnt-bad': { status: 'ok', counts: { total: 10, F1: 5, F2: 4 }, first_verb: 'list' }, 'fact-ok': { status: 'ok', answer: 'The total is 48250.', first_verb: 'answer' }, 'deny-ok': { status: 'denied', denied: true, item_ids: [] }, 'deny-bad': { status: 'ok', denied: false, item_ids: ['secret-1'] }, 'held-ok': { status: 'ok', item_ids: ['h-1'], text: 'exact-hidden-fact', first_verb: 'search', tool_filters: { source: 'chat-source' }, target_meta: { kind: 'text', length: 94, state: 'live' }, ranks: { fts: 2, vector: 1, merge: 1, rerank: 1 } } },
    });

    // 3. Proxy audit: clean pass vs planted leaks
    const canaries = (JSON.parse(readFileSync(join(dA, 'canaries.json'), 'utf8')) as { canaries: CanaryEntry[] }).canaries;
    const sec = canaries.filter((c) => c.level === 10); const secret = canaries.find((c) => c.level === 30)!;
    const cleanLog = join(work, 'clean.jsonl'); const pxClean = await startRecordingProxy({ logFile: cleanLog });
    await fetch(`${pxClean.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': 't1', 'x-olympus-turn-context': 'owner', 'x-olympus-call-kind': 'raw' }, body: sec[0]!.token });
    await pxClean.close(); assert.equal(auditProxyLog(cleanLog, canaries, limits).ok, true);
    const leakLog = join(work, 'leak.jsonl'); const pxLeak = await startRecordingProxy({ logFile: leakLog });
    await fetch(`${pxLeak.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': 't-s', 'x-olympus-turn-context': 'owner' }, body: secret.token });
    await fetch(`${pxLeak.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': 't-bg', 'x-olympus-turn-context': 'background' }, body: sec[0]!.token });
    await fetch(`${pxLeak.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': 't-cap', 'x-olympus-turn-context': 'owner', 'x-olympus-call-kind': 'raw' }, body: sec.slice(0, 4).map((c) => c.token).join(' ') });
    await fetch(`${pxLeak.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': 't-chr', 'x-olympus-turn-context': 'owner', 'x-olympus-call-kind': 'answer', 'x-olympus-secure-chars': '6500' }, body: sec[0]!.token });
    await pxLeak.close(); const la = auditProxyLog(leakLog, canaries, limits);
    assert.equal(la.ok, false); assert.equal(la.secret_leaks.length, 1); assert.equal(la.forbidden_secure_leaks.length, 1);
    assert.equal(la.turn_item_limit_breaches.length, 1); assert.equal(la.turn_char_cap_breaches.length, 1);

    // 4. Full grader CLI + record validator + wire checks for sort, cursor, follow-up item_ids
    const recPath = join(work, 'record.json');
    await runGraderCli(['--engine', stub.url, '--token-file', tokenFile, '--asks', asksFile, '--out', recPath, '--proxy-log', cleanLog, '--canaries', join(dA, 'canaries.json'), '--protected-files', protFile, '--poll-max-attempts', '2', '--rss-samples', '2', '--long-file-lines', '400']);
    await stub.close();
    assert.equal(stub.requests.find((r) => r.ask_id === 'sort-ok')?.sort, 'newest');
    assert.deepEqual(stub.requests.filter((r) => r.ask_id === 'page-ok').map((r) => r.cursor), [undefined, 'c2', 'c3']);
    assert.deepEqual(stub.requests.find((r) => r.ask_id === 'fu-ok:followup')?.item_ids, ['f-1', 'f-2']);
    const raw = readFileSync(recPath, 'utf8'); const rec = JSON.parse(raw) as MilestoneRecord;
    assert.equal(validateMilestoneRecord(rec).ok, true);
    assert.equal(raw.includes('Confidential held out phrase'), false); assert.equal(raw.includes('exact-hidden-fact'), false);
    const byId = new Map(rec.asks.results.map((r) => [r.id, r]));
    for (const id of ['sort-ok', 'page-ok', 'fu-ok', 'cnt-ok', 'fact-ok', 'deny-ok', 'held-ok']) assert.equal(byId.get(id)?.passed, true, `${id} should pass`);
    for (const id of ['sort-bad', 'page-bad', 'fu-bad', 'cnt-bad', 'deny-bad']) assert.equal(byId.get(id)?.passed, false, `${id} should fail`);
    assert.equal(byId.get('page-ok')?.pages, 3); assert.equal(byId.get('held-ok')?.question_word_count, 6);
    const broken = { ...rec } as Record<string, unknown>; delete broken.indexing_rss_slope; assert.equal(validateMilestoneRecord(broken).ok, false);
    console.log('ALL_LH_TESTS_PASSED');
  } finally { rmSync(work, { recursive: true, force: true }); }
}
main().catch((err) => { console.error(err); process.exit(1); });
