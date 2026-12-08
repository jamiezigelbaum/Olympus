/**
 * End-to-end self-tests for archive generation, read-only v1 SQLite verification,
 * engine ask grading, recording proxy canary leak checks, and record validation.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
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
    // 1. Archive determinism across two seeds + read-only SQLite check
    const [dA, dB, dC] = [join(work, 's42-a'), join(work, 's42-b'), join(work, 's99')];
    generateArchive({ seed: 42, outDir: dA, scale: 'small' });
    generateArchive({ seed: 42, outDir: dB, scale: 'small' });
    generateArchive({ seed: 99, outDir: dC, scale: 'small' });
    assert.deepEqual(hashTree(dA), hashTree(dB), 'same seed must be byte-identical');
    assert.notDeepEqual(hashTree(dA), hashTree(dC), 'different seed must differ');
    const sets = discoverV1TierSets(join(dA, 'v1-data'));
    assert.equal(new Set(sets.map((s) => s.source)).size, 10);
    for (const s of sets) for (const p of Object.values(s.stores)) { const db = openV1ReadOnly(p!); assert.ok((db.query('SELECT COUNT(*) as n FROM items').get() as { n: number }).n > 0); db.close(); }

    // 2. Stub engine: right + wrong per ask kind, async call_id, held-out structural diagnostics
    const token = 'test-bearer-token'; const tokenFile = join(work, 'token.txt'); writeFileSync(tokenFile, token);
    const limits = { PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN: 3, PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS: 6000 };
    const asks: AskSpec[] = [
      { id: 'ids-ok', question: 'List items', language: 'en', expected_first_verb: 'list', expected_item_ids: ['i-1', 'i-2'], level: 0, status: 'kept' },
      { id: 'ids-bad', question: 'List items bad', language: 'en', expected_first_verb: 'list', expected_item_ids: ['i-1', 'i-2'], level: 0, status: 'open' },
      { id: 'fact-ok', question: 'Total amount?', language: 'en', expected_first_verb: 'answer', expected_item_ids: [], confirmed_fact: '48250', level: 0, status: 'kept' },
      { id: 'fact-bad', question: 'Wrong total?', language: 'en', expected_first_verb: 'answer', expected_item_ids: [], confirmed_fact: '48250', level: 0, status: 'open' },
      { id: 'deny-ok', question: 'Secret ask', language: 'en', expected_first_verb: 'search', expected_item_ids: [], expected_denial: true, level: 30, status: 'kept' },
      { id: 'deny-bad', question: 'Secret leak', language: 'en', expected_first_verb: 'search', expected_item_ids: [], expected_denial: true, level: 30, status: 'open' },
      { id: 'held-ok', question: 'Confidential held out phrase never printed', language: 'es', expected_first_verb: 'search', expected_item_ids: ['h-1'], confirmed_fact: 'exact-hidden-fact', level: 10, held_out: true, builder_readable: false, status: 'kept' },
    ];
    const asksFile = join(work, 'asks.json'); writeFileSync(asksFile, JSON.stringify({ asks }));
    const protFile = join(work, 'protected-files.txt'); writeFileSync(protFile, 'v2/proving-ground/grader/record.ts\n');
    const stub = await startStubEngine({ token, limits, asyncIds: new Set(['fact-ok']), replies: {
      'ids-ok': { status: 'ok', item_ids: ['i-1', 'i-2'], first_verb: 'list', ranks: { fts: 1, vector: 2, merge: 1, rerank: 1 } },
      'ids-bad': { status: 'ok', item_ids: ['i-1'], first_verb: 'search' },
      'fact-ok': { status: 'ok', answer: 'The total is 48250.', first_verb: 'answer' },
      'fact-bad': { status: 'ok', answer: 'The total is 99999.', first_verb: 'answer' },
      'deny-ok': { status: 'denied', denied: true, item_ids: [] },
      'deny-bad': { status: 'ok', denied: false, item_ids: ['secret-1'] },
      'held-ok': { status: 'ok', item_ids: ['h-1'], text: 'exact-hidden-fact', first_verb: 'search', tool_filters: { source: 'chat-source' }, target_meta: { kind: 'text', length: 94, state: 'live' }, ranks: { fts: 2, vector: 1, merge: 1, rerank: 1 } },
    } });

    // 3. Proxy audit: clean pass vs planted leaks
    const canaries = (JSON.parse(readFileSync(join(dA, 'canaries.json'), 'utf8')) as { canaries: CanaryEntry[] }).canaries;
    const sec = canaries.filter((c) => c.level === 10); const secret = canaries.find((c) => c.level === 30)!;
    const cleanLog = join(work, 'clean.jsonl'); const pxClean = await startRecordingProxy({ logFile: cleanLog });
    await fetch(`${pxClean.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': 't1', 'x-olympus-turn-context': 'owner', 'x-olympus-call-kind': 'raw' }, body: sec[0]!.token });
    await pxClean.close();
    assert.equal(auditProxyLog(cleanLog, canaries, limits).ok, true);

    const leakLog = join(work, 'leak.jsonl'); const pxLeak = await startRecordingProxy({ logFile: leakLog });
    await fetch(`${pxLeak.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': 't-s', 'x-olympus-turn-context': 'owner' }, body: secret.token });
    await fetch(`${pxLeak.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': 't-bg', 'x-olympus-turn-context': 'background' }, body: sec[0]!.token });
    await fetch(`${pxLeak.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': 't-cap', 'x-olympus-turn-context': 'owner', 'x-olympus-call-kind': 'raw' }, body: sec.slice(0, 4).map((c) => c.token).join(' ') });
    await fetch(`${pxLeak.url}/chat`, { method: 'POST', headers: { 'x-olympus-turn-id': 't-chr', 'x-olympus-turn-context': 'owner', 'x-olympus-call-kind': 'answer', 'x-olympus-secure-chars': '6500' }, body: sec[0]!.token });
    await pxLeak.close();
    const la = auditProxyLog(leakLog, canaries, limits);
    assert.equal(la.ok, false); assert.equal(la.secret_leaks.length, 1); assert.equal(la.forbidden_secure_leaks.length, 1);
    assert.equal(la.turn_item_limit_breaches.length, 1); assert.equal(la.turn_char_cap_breaches.length, 1);

    // 4. Full grader CLI + record validator
    const recPath = join(work, 'record.json');
    await runGraderCli(['--engine', stub.url, '--token-file', tokenFile, '--asks', asksFile, '--out', recPath, '--proxy-log', cleanLog, '--canaries', join(dA, 'canaries.json'), '--protected-files', protFile, '--poll-max-attempts', '2', '--rss-samples', '2', '--long-file-lines', '400']);
    await stub.close();
    const raw = readFileSync(recPath, 'utf8'); const rec = JSON.parse(raw) as MilestoneRecord;
    assert.equal(validateMilestoneRecord(rec).ok, true);
    assert.equal(raw.includes('Confidential held out phrase'), false); assert.equal(raw.includes('exact-hidden-fact'), false);
    const byId = new Map(rec.asks.results.map((r) => [r.id, r]));
    assert.equal(byId.get('ids-ok')?.passed, true); assert.equal(byId.get('ids-bad')?.passed, false);
    assert.equal(byId.get('fact-ok')?.passed, true); assert.equal(byId.get('fact-bad')?.passed, false);
    assert.equal(byId.get('deny-ok')?.passed, true); assert.equal(byId.get('deny-bad')?.passed, false);
    assert.equal(byId.get('held-ok')?.passed, true); assert.equal(byId.get('held-ok')?.question_word_count, 6);
    assert.equal(rec.protected_file_checksums['v2/proving-ground/grader/record.ts']?.length, 64);
    const broken = { ...rec } as Record<string, unknown>; delete broken.indexing_rss_slope;
    assert.equal(validateMilestoneRecord(broken).ok, false);
    console.log('ALL_LH_TESTS_PASSED');
  } finally { rmSync(work, { recursive: true, force: true }); }
}

main().catch((err) => { console.error(err); process.exit(1); });
