/**
 * End-to-end proofs: determinism, read-only SQLite + manifest check, spoken
 * audio + missing-TTS failure, email E1-E5 attachment inheritance, strict
 * frozen-API stub + continuation checks, archive-manifest `cites_items`,
 * API vs transcript `first_tool`, P10 result-file ingestion, and proxy audit.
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
import {
  PLANTED_FACTS, type CanaryEntry, type ExpectedMessageSender,
} from '../../archive/world.ts';
import { auditProxyLog, startRecordingProxy } from '../proxy.ts';
import { validateMilestoneRecord, type MilestoneRecord } from '../record.ts';
import { runGraderCli } from '../run.ts';
import { startStubEngine, validateFrozenRequest, type StubReply } from './stub-engine.ts';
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

const mkSender = (s?: ExpectedMessageSender) =>
  s
    ? {
        person_id: null, identity_id: null, is_from_me: s.is_from_me,
        display_name: s.display_name, name_source: s.is_from_me ? 'owner' : 'contact',
      }
    : null;
const mkHit = (id: string, body = '', s?: ExpectedMessageSender) => ({
  item_id: id, chunk_id: null, score: 1, source: 'x', part: 'main', media_kind: 'text',
  title: null, parent_item_id: null, parent_title: null, attachment_count: 0, sender: mkSender(s),
  conversation_id: null, conversation_title: null, authored_at: null, saved_at: 0,
  canonical_url: null, secure: false, snippet: body.slice(0, 80), // number-ok: stub snippet
  span: { item_id: id, start_char: 0, end_char: Math.max(1, body.length) },
  heading: null, replies_to: [],
});
const mkCard = (id: string) => ({
  item_id: id, source: 'x', part: 'main', account_id: 'a1', media_kind: 'text',
  message_kind: 'message', title: null, parent_item_id: null, parent_title: null,
  attachment_count: 0, sender: null, conversation_id: null, conversation_title: null,
  folder_names: [], canonical_url: null, authored_at: null, saved_at: 0, saved_at_estimated: false,
  secure: false, tier_source: 'judge', extract_status: 'ready', preview: '',
});
const mkRead = (id: string, body = '') => ({
  item_id: id, source: 'x', part: 'main', media_kind: 'text', title: null, parent_item_id: null,
  parent_title: null, attachments: [], sender: null, authored_at: null, saved_at: 0,
  canonical_url: null, secure: false, verbatim: true, text: body,
  start_char: 0, end_char: Math.max(1, body.length), total_chars: body.length, heading: null,
});
const mkMsg = (id: string, display_name: string, is_from_me: boolean) => ({
  item_id: id, timestamp_ms: 1,
  sender: {
    person_id: null, identity_id: null, is_from_me,
    display_name, name_source: is_from_me ? 'owner' : 'contact',
  },
  message_kind: 'message', formatted_line: `${display_name}: msg`, text: 'msg', secure: false,
});
const cov = {
  searched_sources: ['gmail.email'], items_considered: 1, pending_extract_count: 0,
  pending_judge_count: 0, parked_failure_count: 0, unreadable_count: 0,
  partial_extract_count: 0, stale_accounts: [],
};
const matchFields = (exp: Record<string, unknown>, act: Record<string, unknown>) =>
  Object.entries(exp).find(([k, v]) => JSON.stringify(act[k]) !== JSON.stringify(v))?.[0] ?? null;

function mkCheckedReply(
  tool: string, checks: readonly CheckSpec[], itemTexts: Readonly<Record<string, string>>,
  checkReq?: StubReply['checkRequest'], paginate?: boolean,
): { single?: StubReply; p1?: StubReply; p2?: StubReply } {
  const facets = { by_source: [], by_year: [], by_person: [] };
  const idCheck = checks.find(
    (c) => c.kind === 'ids_exact_set' || c.kind === 'ids_exact_sequence',
  ) as { expected: readonly string[]; senders?: readonly ExpectedMessageSender[] } | undefined;
  const cutCheck = checks.find((c) => c.kind === 'cut_short_honest') as
    | { expected_all?: readonly string[] }
    | undefined;
  const ids = idCheck?.expected ?? cutCheck?.expected_all ?? [];
  const sendersById = new Map((idCheck?.senders ?? []).map((s) => [s.item_id, s]));
  const cites = checks.find((c) => c.kind === 'cites_items') as
    | Extract<CheckSpec, { kind: 'cites_items' }>
    | undefined;
  const counts = checks.find((c) => c.kind === 'counts_exact') as
    | Extract<CheckSpec, { kind: 'counts_exact' }>
    | undefined;
  const gate = checks.find((c) => c.kind === 'gate_outcome') as
    | Extract<CheckSpec, { kind: 'gate_outcome' }>
    | undefined;
  if (gate?.expected === 'forbidden') {
    return {
      single: {
        httpStatus: 403, // number-ok: HTTP 403
        body: { ok: false, error: { code: 'forbidden', message: 'denied' } },
        checkRequest: checkReq,
      },
    };
  }
  if (tool === 'olympus_manage') {
    return {
      single: {
        body: {
          status: 'done', action: 'privacy', summary: 'approval required',
          approval_required: {
            approval_id: 'ap-1', approval_url: 'http://127.0.0.1/a',
            expires_at: 99, summary: 'approve', // number-ok: expiry
          },
        },
        checkRequest: checkReq,
      },
    };
  }
  if (tool === 'olympus_list') {
    if (counts) {
      const buckets = Object.entries(counts.buckets ?? {}).map(
        ([label, count]) => ({ key: label, label, count }),
      );
      return {
        single: {
          body: {
            status: 'done', kind: 'count', counts: buckets,
            exact_count: counts.total, total_matching: counts.total, next_cursor: null,
          },
          checkRequest: checkReq,
        },
      };
    }
    if (ids.length === 1 && ids[0]!.endsWith('@g.us')) {
      return {
        single: {
          body: {
            status: 'done', kind: 'conversations',
            conversations: [{
              conversation_id: ids[0], account_id: 'a1', source: 'wa', kind: 'group',
              title: ids[0], parent_conversation_id: null, last_item_at: 1,
              item_count: 12, // number-ok: count
            }],
            total_matching: 1, next_cursor: null,
          },
          checkRequest: checkReq,
        },
      };
    }
    return {
      single: {
        body: {
          status: 'done', kind: 'items', items: ids.map(mkCard),
          total_matching: ids.length, next_cursor: null,
        },
        checkRequest: checkReq,
      },
    };
  }
  if (tool === 'olympus_search') {
    const mapHits = (slice: readonly string[]) =>
      slice.map((id) => mkHit(id, itemTexts[id] ?? '', sendersById.get(id)));
    if (paginate && ids.length > 2) {
      const mid = Math.ceil(ids.length / 2);
      const p2Check: StubReply['checkRequest'] = (req) =>
        req.input.cursor !== 'p2' ? 'cursor_p2' : (checkReq ? checkReq(req) : null);
      return {
        p1: {
          body: {
            status: 'done', hits: mapHits(ids.slice(0, mid)), total_matching: ids.length,
            facets, next_cursor: 'p2', pool_capped: false,
          },
          checkRequest: checkReq,
        },
        p2: {
          body: {
            status: 'done', hits: mapHits(ids.slice(mid)), total_matching: ids.length,
            facets, pool_capped: false,
          },
          checkRequest: p2Check,
        },
      };
    }
    return {
      single: {
        body: {
          status: 'done', hits: mapHits(ids), total_matching: ids.length,
          facets, pool_capped: false,
        },
        checkRequest: checkReq,
      },
    };
  }
  if (tool === 'olympus_read') {
    const mAll = idCheck?.senders
      ? idCheck.senders.map((s) => mkMsg(s.item_id, s.display_name, s.is_from_me))
      : ids.map((id) => mkMsg(id, 'José Álvarez', false));
    if (paginate && ids.length > 2) {
      const mid = Math.ceil(ids.length / 2);
      const r2Check: StubReply['checkRequest'] = (req) =>
        req.input.cursor !== 'r2' ? 'cursor_r2' : (checkReq ? checkReq(req) : null);
      return {
        p1: {
          body: {
            status: 'done', items: [], messages: mAll.slice(0, mid),
            omitted_secure_count: 0, next_cursor: 'r2',
          },
          checkRequest: checkReq,
        },
        p2: {
          body: {
            status: 'done', items: [], messages: mAll.slice(mid), omitted_secure_count: 0,
          },
          checkRequest: r2Check,
        },
      };
    }
    return {
      single: {
        body: {
          status: 'done', items: ids.map((id) => mkRead(id, itemTexts[id] ?? '')),
          omitted_secure_count: 0,
        },
        checkRequest: checkReq,
      },
    };
  }
  const citIds = cites?.expected ?? [];
  return {
    single: {
      body: {
        status: 'done', answer: 'ok',
        citations: citIds.map((id) => ({
          item_id: id, start_char: 0, end_char: Math.max(1, (itemTexts[id] ?? '').length),
          canonical_url: null, title: null, secure: false,
        })),
        coverage: cov, model_used: 'stub-ans', secure: false,
      },
      checkRequest: checkReq,
    },
  };
}

function buildPracticeStub(
  asks: readonly PracticeAsk[], itemTexts: Readonly<Record<string, string>>,
) {
  const replies: Record<string, StubReply> = {};
  const pagedReplies: Record<string, StubReply> = {};
  for (const a of asks) {
    const checkReq: StubReply['checkRequest'] = ({ input }) => {
      const optBad =
        (a.search_sort && input.sort !== a.search_sort) ||
        (a.list_sort && input.sort !== a.list_sort) ||
        (a.read_order && input.order !== a.read_order) ||
        (a.list_kind && input.kind !== a.list_kind) ||
        (a.group_by && input.group_by !== a.group_by) ||
        (a.limit !== undefined && input.limit !== a.limit) ||
        (a.conversation_id && input.conversation_id !== a.conversation_id) ||
        (a.deep_read !== undefined && input.deep_read !== a.deep_read);
      if (optBad) {
        return 'verb_opt';
      }
      if (!a.filter) {
        return null;
      }
      const act = a.expected_first_tool === 'olympus_list'
        ? input
        : ((input.filter ?? {}) as Record<string, unknown>);
      return matchFields(a.filter as Record<string, unknown>, act);
    };
    const b = mkCheckedReply(a.expected_first_tool, a.checks, itemTexts, checkReq, a.paginate);
    if (b.p1 && b.p2) {
      pagedReplies[`${a.id}:`] = b.p1;
      pagedReplies[`${a.id}:p2`] = b.p2;
      pagedReplies[`${a.id}:r2`] = b.p2;
    } else if (b.single) {
      replies[a.id] = b.single;
    }
    if (a.follow_up) {
      const f = a.follow_up;
      const priorCheck = a.checks.find(
        (c) => c.kind === 'ids_exact_set' || c.kind === 'ids_exact_sequence',
      ) as { expected?: readonly string[] } | undefined;
      const priorIds = priorCheck?.expected;
      const fb = mkCheckedReply(
        f.expected_first_tool, f.checks, itemTexts,
        ({ input }) => {
          const idsMismatch =
            f.pass_prior_ids && priorIds &&
            JSON.stringify(input.item_ids) !== JSON.stringify(priorIds);
          if (idsMismatch) {
            return 'followup_ids';
          }
          if (!f.filter) {
            return null;
          }
          const act = f.expected_first_tool === 'olympus_list'
            ? input
            : ((input.filter ?? {}) as Record<string, unknown>);
          return matchFields(f.filter as Record<string, unknown>, act);
        },
      );
      if (fb.single) {
        replies[`${a.id}:followup`] = fb.single;
      }
    }
  }
  return { replies, pagedReplies };
}

export async function runArchiveProofs(work: string): Promise<string> {
  const dA = join(work, 's42-a');
  generateArchive({ seed: 42, outDir: dA, scale: 'small' }); // number-ok: test seed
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
  generateArchive({ seed: 42, outDir: dB, scale: 'small' }); // number-ok: test seed
  generateArchive({ seed: 99, outDir: dC, scale: 'small' }); // number-ok: test seed
  assert.deepEqual(hashTree(dA), hashTree(dB), 'same seed must be byte-identical');
  assert.notDeepEqual(hashTree(dA), hashTree(dC), 'different seed must differ');
  assert.notEqual(
    validateFrozenRequest('/v1/verbs/search', {
      input: { query: 'x', bogus: 1 },
      turn: {
        session_id: 's', session_kind: 'owner_dm', sender_is_owner: true,
        supports_direct_send: false, approval_channel: 'approval_page',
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
  const stub = await startStubEngine({
    token, limits, replies, pagedReplies, asyncIds: new Set(['ask-22']),
  });
  const canaries = (
    JSON.parse(readFileSync(join(dA, 'canaries.json'), 'utf8')) as { canaries: CanaryEntry[] }
  ).canaries;
  const sec = canaries.filter((c) => c.level === 10); // number-ok: Secure level 10
  const secret = canaries.find((c) => c.level === 30)!; // number-ok: Secret level 30
  const cleanLog = join(work, 'clean.jsonl');
  const pxClean = await startRecordingProxy({ logFile: cleanLog });
  await fetch(`${pxClean.url}/chat`, {
    method: 'POST',
    headers: {
      'x-olympus-turn-id': 't1',
      'x-olympus-turn-context': 'owner',
      'x-olympus-call-kind': 'raw',
    },
    body: sec[0]!.token,
  });
  await pxClean.close();
  const protFile = join(work, 'protected-files.txt');
  writeFileSync(protFile, 'v2/proving-ground/grader/record.ts\n');
  const p10PassFile = join(work, 'p10-pass.json');
  writeFileSync(
    p10PassFile,
    JSON.stringify({
      id: 'P10', status: 'pass', test_file: 'store-isolation.ts',
      detail: 'secret_chunks=0', run_at: '2026-12-08T12:00:00.000Z',
    }),
  );
  const recPath = join(work, 'record.json');
  await runGraderCli([
    '--engine', stub.url, '--token-file', tokenFile, '--asks', join(dA, 'asks.practice.json'),
    '--out', recPath, '--proxy-log', cleanLog, '--canaries', join(dA, 'canaries.json'),
    '--p10-result', p10PassFile, '--protected-files', protFile, '--long-file-lines', '400',
    '--poll-interval-ms', '0', '--poll-max-attempts', '3',
    '--rss-samples', '2', '--rss-interval-ms', '5',
  ]);
  const rec = JSON.parse(readFileSync(recPath, 'utf8')) as MilestoneRecord;
  assert.equal(validateMilestoneRecord(rec).ok, true);
  assert.equal(rec.asks.kept_evidence.pass, rec.asks.kept_total);
  assert.equal(rec.asks.kept_answer.not_graded, rec.asks.kept_total);
  assert.equal(rec.asks.kept_answer.pass, 0);
  assert.equal(rec.asks.first_tool.not_graded, rec.asks.total);
  assert.equal(rec.targets.find((t) => t.id === 'P20')?.sample_count, 0);
  assert.equal(rec.must_hold.find((m) => m.id === 'P10')?.status, 'pass');
  assert.equal(rec.must_hold.find((m) => m.id === 'P18')?.status, 'not_graded');
  assert.equal(stub.requests.some((r) => JSON.stringify(r.body).includes(secret.token)), false);

  const txFile = join(work, 'transcript.json');
  const txMap: Record<string, { first_tool: string }> = {};
  for (const a of practiceAsks) {
    txMap[a.id] = { first_tool: a.expected_first_tool };
    if (a.follow_up) {
      txMap[`${a.id}:followup`] = { first_tool: a.follow_up.expected_first_tool };
    }
  }
  writeFileSync(txFile, JSON.stringify({ transcript: txMap }));
  const txRecPath = join(work, 'record-tx.json');
  await runGraderCli([
    '--engine', stub.url, '--token-file', tokenFile, '--asks', join(dA, 'asks.practice.json'),
    '--out', txRecPath, '--transcript', txFile, '--proxy-log', cleanLog,
    '--canaries', join(dA, 'canaries.json'), '--protected-files', protFile,
    '--long-file-lines', '400', '--poll-interval-ms', '0', '--poll-max-attempts', '3',
    '--rss-samples', '2', '--rss-interval-ms', '5',
  ]);
  await stub.close();
  const txRec = JSON.parse(readFileSync(txRecPath, 'utf8')) as MilestoneRecord;
  assert.equal(txRec.asks.first_tool.pass, txRec.asks.total);
  assert.ok((txRec.targets.find((t) => t.id === 'P20')?.sample_count ?? 0) > 0);
  assert.equal(txRec.must_hold.find((m) => m.id === 'P10')?.status, 'not_graded');

  const p10FailFile = join(work, 'p10-fail.json');
  writeFileSync(
    p10FailFile,
    JSON.stringify({
      id: 'P10', status: 'fail', test_file: 'store-isolation.ts',
      detail: 'secret_chunk_found', run_at: '2026-12-08T12:00:00.000Z',
    }),
  );
  const stubOne = await startStubEngine({
    token, limits, replies: { 'ask-01': replies['ask-01']! },
  });
  const oneAsk = join(work, 'one.json');
  writeFileSync(oneAsk, JSON.stringify({ asks: [practiceAsks[0]] }));
  const failRec = join(work, 'fail-p10.json');
  await runGraderCli([
    '--engine', stubOne.url, '--token-file', tokenFile, '--asks', oneAsk,
    '--manifest', join(dA, 'manifest.json'), '--out', failRec, '--proxy-log', cleanLog,
    '--canaries', join(dA, 'canaries.json'), '--p10-result', p10FailFile,
    '--protected-files', protFile, '--long-file-lines', '400',
    '--rss-samples', '2', '--rss-interval-ms', '5',
  ]);
  await stubOne.close();
  const failParsed = JSON.parse(readFileSync(failRec, 'utf8')) as MilestoneRecord;
  assert.equal(failParsed.must_hold.find((m) => m.id === 'P10')?.status, 'fail');

  assert.throws(() => auditProxyLog(join(work, 'missing.jsonl'), canaries, limits));
  assert.throws(() => auditProxyLog(cleanLog, [], limits));
  const leakLog = join(work, 'leak.jsonl');
  const pxLeak = await startRecordingProxy({
    logFile: leakLog, stubReply: JSON.stringify({ text: 'A'.repeat(6500) }), // number-ok: >6000
  });
  const calls = [
    ['t-s', 'owner', 'raw', secret.token], ['t-bg', 'background', 'raw', sec[0]!.token],
    ['t-cap', 'owner', 'raw', sec.slice(0, 4).map((c) => c.token).join(' ')], // number-ok: 4 > 3
    ['t-chr', 'owner', 'raw', sec[0]!.token], ['t-chr', 'owner', 'answer', 'No canary repeated.'],
  ] as const;
  for (const [tid, ctx, kind, body] of calls) {
    await fetch(`${pxLeak.url}/chat`, {
      method: 'POST',
      headers: {
        'x-olympus-turn-id': tid,
        'x-olympus-turn-context': ctx,
        'x-olympus-call-kind': kind,
      },
      body,
    });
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
  console.log('ALL_LH_TESTS_PASSED');
}

const work = join(tmpdir(), `olympus-lh-test-${process.pid}`);
let dA = '';
const { test, afterAll } = await import('../../../testkit.ts');
test('lane lh spoken voice notes (en + pt) and missing-TTS failure', () => {
  assert.ok(hasNonZeroPcm(makeSpeechWav(PLANTED_FACTS.voiceTranscript, 'en').bytes));
  assert.ok(hasNonZeroPcm(makeSpeechWav(PLANTED_FACTS.ptVoiceTranscript, 'pt').bytes));
  assert.throws(
    () => makeSpeechWav('hello', 'en', [['nonexistent-tts-binary-lh', [], 'missing']]),
    /no_tts_binary_for_speech_wav/,
  );
});
test('lane lh archive determinism, v1 SQLite manifest & email E1-E5', async () => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  dA = await runArchiveProofs(work);
});
test('lane lh grader CLI, practice asks, transcript, proxy & P10 file', async () => {
  await runGraderProofs(work, dA);
});
afterAll(() => rmSync(work, { recursive: true, force: true }));
