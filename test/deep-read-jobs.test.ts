import { afterEach, describe, expect, test } from 'bun:test';
import { waitFor } from './helpers/test-clock.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Analyst, EvidencePack } from '../src/core/contracts.ts';
import { currentAnalystAbortSignal } from '../src/core/analyst.ts';
import type { SourceItemIdentity } from '../src/core/source-index/types.ts';
import { openWaitingPrivateQuestionStore, type WaitingQuestionStore } from '../src/core/waiting-private-questions.ts';
import { chooseDeepRead, createDeepReadJobs, DeepReadRefused, pickRelevantDays, pickRelevantDaysWithin, type DeepReadStore } from '../src/workers/engine/runtime/deep-read-jobs.ts';
import type { AnalystAnswerLanes } from '../src/workers/source-index/analyst-answer.ts';

const dirs: string[] = [];
const stores: WaitingQuestionStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function inbox(): WaitingQuestionStore {
  const dir = mkdtempSync(join(tmpdir(), 'deep-read-'));
  dirs.push(dir);
  const store = openWaitingPrivateQuestionStore(join(dir, 'waiting.sqlite'));
  stores.push(store);
  return store;
}

function item(n: number): { sourceItem: SourceItemIdentity; authoredAt: string } {
  return {
    sourceItem: { family: 'chat', provider: 'telegram', accountScope: 'me', providerItemId: `m${n}`, providerConversationId: 'wellness', localItemId: `l${n}` },
    authoredAt: `2023-0${(n % 9) + 1}-01T00:00:00Z`,
  };
}

/** Two tier legs of one source: messages 0-9 Personal, 10-14 Private, 15 Names only. */
function fixture(texts: (n: number) => string) {
  const personal: DeepReadStore = {
    corpusId: 'telegram.internal', family: 'chat',
    conversationItems: () => Array.from({ length: 10 }, (_, n) => item(n)).concat([item(15)]),
    activeLocalItemRow: () => ({}),
  };
  const priv: DeepReadStore = {
    corpusId: 'telegram.secure_local', family: 'chat',
    conversationItems: () => Array.from({ length: 5 }, (_, n) => item(n + 10)),
    activeLocalItemRow: () => ({}),
  };
  const domains: Record<string, string> = { 'telegram.internal': 'internal', 'telegram.secure_local': 'secure_local' };
  const lanes = {
    registry: { get: (id: string) => ({ trustDomain: domains[id] }) },
    contentProviders: Object.fromEntries(Object.keys(domains).map(id => [id, {
      async fetchLocalContent(request: { provenance: { sourceItem: SourceItemIdentity } }) {
        const n = Number(request.provenance.sourceItem.providerItemId.slice(1));
        if (n === 15) return { sensitivity: { trustTier: 'S1' }, chunks: [], namesOnly: true };
        return { sensitivity: { trustTier: id.endsWith('secure_local') ? 'S4' : 'S1' }, chunks: [texts(n)] };
      },
    }])),
  } as unknown as AnalystAnswerLanes;
  return { stores: [personal, priv], lanes };
}

function analyst(packs: EvidencePack[]): Analyst {
  return {
    async analyze(pack) {
      packs.push(pack);
      const hits = pack.candidates.filter(c => c.chunks.some(chunk => chunk.includes('heart')));
      return { answer: hits.length ? 'Members discussed heart health.' : 'Nothing here.', citations: hits.map(c => ({ provenance: c.provenance, claim: c.chunks[0]! })), unanswered: [] };
    },
  };
}

const set = { selected_item: { corpus_id: 'telegram.internal', family: 'chat', provider: 'telegram', account_scope: 'me', provider_item_id: 'm3', local_item_id: 'l3', provider_conversation_id: 'wellness', conversation_label: 'Wellness' }, whole: 'conversation' as const };

async function settled(jobs: ReturnType<typeof createDeepReadJobs>, id: string) {
  return waitFor(() => {
    const view = jobs.status(id)[0]!;
    return view.state === 'done' || view.state === 'failed' || view.state === 'cancelled' ? view : undefined;
  }, { description: 'deep read settled' });
}

describe('deep read jobs', () => {
  test('reads every readable message of the conversation across tier stores and lands the answer in Private answers', async () => {
    const { stores: deepStores, lanes } = fixture(n => (n === 4 || n === 12 ? `message ${n}: my heart doctor said ...` : `message ${n}: other things`));
    const packs: EvidencePack[] = [];
    const waiting = inbox();
    const jobs = createDeepReadJobs({
      stores: () => deepStores, lanes: () => lanes, inbox: () => waiting,
      model: async () => ({ analyst: analyst(packs), promptBytes: 13_500, modelId: 'qwen-35b' }),
    });
    const started = await jobs.start('What was said about heart disease?', set);
    expect(started).toMatchObject({ items: 16, unreadable: 1, model: 'qwen-35b', setLabel: 'Wellness' });
    const done = await settled(jobs, started.id);
    expect(done.state).toBe('done');
    const read = packs.slice(0, -1).flatMap(p => p.candidates.map(c => c.provenance.sourceItem.localItemId));
    expect(new Set(read).size).toBe(15);
    expect(packs.at(-1)!.candidates.map(c => c.provenance.sourceItem.localItemId)).toEqual(['l12', 'l4']); // authored order: l12 (April) before l4 (May)
    expect(packs.at(-1)!.candidates.map(c => c.trustDomain)).toEqual(['secure_local', 'internal']);
    const landed = waiting.get(done.inboxId!)!;
    expect(landed.result?.status).toBe('answered');
    expect(landed.result?.answer).toContain('with qwen-35b');
    expect(landed.result?.read.length).toBe(2);
  });

  test('never falls back to the built-in model: no private model refuses, a down one says so', async () => {
    const { stores: deepStores, lanes } = fixture(() => 'x');
    const none = createDeepReadJobs({ stores: () => deepStores, lanes: () => lanes, inbox: () => undefined, model: async () => undefined });
    await expect(none.start('q', set)).rejects.toMatchObject({ code: 'no_private_model' });
    const down = createDeepReadJobs({ stores: () => deepStores, lanes: () => lanes, inbox: () => undefined, model: async () => ({ unavailable: true, modelId: 'qwen-35b' }) });
    await expect(down.start('q', set)).rejects.toBeInstanceOf(DeepReadRefused);
  });

  test('steps aside for privacy judging, says so, and still moves on a standing backlog', async () => {
    const { stores: deepStores, lanes } = fixture(() => 'x');
    let t = 0;
    const jobs = createDeepReadJobs({
      stores: () => deepStores, lanes: () => lanes, inbox: () => undefined,
      model: async () => ({ analyst: analyst([]), promptBytes: 13_500, modelId: 'm' }),
      judgeBusy: () => true,
      now: () => new Date(t),
      sleep: async (ms) => { t += ms; await Promise.resolve(); },
    });
    const started = await jobs.start('q', set);
    const done = await settled(jobs, started.id);
    expect(done.state).toBe('done');
    expect(done.waitingOn).toBeUndefined();
  });

  test('prices both reads, takes the relevant days when unmeasured, says what it left unread, and learns the pace', async () => {
    const { stores: deepStores, lanes } = fixture(n => (n === 4 ? `message ${n}: my heart doctor said ...` : `message ${n}: other things`));
    const packs: EvidencePack[] = [];
    let t = 0;
    const timed = analyst(packs);
    const dir = mkdtempSync(join(tmpdir(), 'deep-read-pace-'));
    dirs.push(dir);
    const make = () => createDeepReadJobs({
      stores: () => deepStores, lanes: () => lanes, inbox: inbox,
      model: async () => ({ analyst: { analyze: async (pack, options) => { t += 10_000; return timed.analyze(pack, options); } }, promptBytes: 2_000, modelId: 'qwen-35b' }),
      relevantItems: async () => new Set(['m4']),
      paceFile: join(dir, 'pace.json'),
      now: () => new Date(t),
    });
    const jobs = make();
    const first = await jobs.start('What was said about heart disease?', set);
    expect(first.read).toBe('relevant_days');
    expect(first.choices.all).toMatchObject({ messageCount: 15 });
    expect(first.choices.all.seconds).toBeUndefined();
    expect(first.choices.relevantDays).toMatchObject({ messageCount: 2, days: 1, totalDays: 9 });
    expect(first.choiceSummary).toContain('All 15 messages. The days that mention this: 1 days of 9, 2 messages. Reading the days that mention this');
    const done = await settled(jobs, first.id);
    expect(done.state).toBe('done');
    expect(packs.at(-1)!.coverage.extractionGaps[0]).toContain('13 messages on other days were not read');
    expect(done.inboxId).toBeDefined();
    // A new engine reads the pace back: both reads are now priced, and the 15-minute budget picks the full read.
    const again = await make().start('What was said about heart disease?', set);
    expect(again.choices.all.seconds).toBeGreaterThan(0);
    expect(again.choices.relevantDays!.seconds).toBeLessThan(again.choices.all.seconds!);
    expect(again.read).toBe('all');
    expect(again.choiceSummary).toContain('the full read fits in 15 minutes');
  });

  test('waits for the owner\'s own questions before each model call, then resumes', async () => {
    const { stores: deepStores, lanes } = fixture(() => 'x');
    let t = 0;
    let looks = 0;
    const seen = new Set<string>();
    const jobs = createDeepReadJobs({
      stores: () => deepStores, lanes: () => lanes, inbox: () => undefined,
      model: async () => ({ analyst: analyst([]), promptBytes: 13_500, modelId: 'm' }),
      interactiveBusy: () => (looks += 1) <= 3,
      now: () => new Date(t),
      sleep: async (ms) => { t += ms; for (const job of jobs.status()) if (job.waitingOn) seen.add(job.waitingOn); await Promise.resolve(); },
    });
    const done = await settled(jobs, (await jobs.start('q', set)).id);
    expect(done.state).toBe('done');
    expect([...seen]).toEqual(['your questions']);
  });

  test('the owner can cancel a read in progress', async () => {
    const { stores: deepStores, lanes } = fixture(() => 'x');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const slow: Analyst = { analyze: async () => { await gate; return { answer: '', citations: [], unanswered: [] }; } };
    const jobs = createDeepReadJobs({ stores: () => deepStores, lanes: () => lanes, inbox: () => undefined, model: async () => ({ analyst: slow, promptBytes: 13_500, modelId: 'm' }) });
    const started = await jobs.start('q', set);
    expect(jobs.cancel(started.id)).toBe(true);
    release();
    expect((await settled(jobs, started.id)).state).toBe('cancelled');
  });

  test('marks the read as failed when the private model fails every section instead of reporting not_found', async () => {
    const { stores: deepStores, lanes } = fixture(() => 'body text');
    const waiting = inbox();
    const failingSections: Analyst = {
      async analyze(pack) {
        if (pack.candidates.length > 0) throw new Error('Compute error');
        return { answer: 'Nothing here.', citations: [], unanswered: [] };
      },
    };
    const jobs = createDeepReadJobs({
      stores: () => deepStores, lanes: () => lanes, inbox: () => waiting,
      model: async () => ({ analyst: failingSections, promptBytes: 13_500, modelId: 'm' }),
    });
    const started = await jobs.start('What was said?', set);
    const done = await settled(jobs, started.id);
    expect(done.state).toBe('failed');
    expect(done.failure).toContain('could not read any sections');
    expect(done.answerRelease).toBeUndefined();
    expect(done.inboxId).toBeUndefined();
  });

  test('revoking an item grant aborts the active model call and withholds its answer', async () => {
    const { stores: deepStores, lanes } = fixture(() => 'body text');
    const running = Promise.withResolvers<AbortSignal | undefined>();
    const release = Promise.withResolvers<void>();
    const waiting = inbox();
    let revoke: (() => void) | undefined;
    Object.assign(deepStores[0]!, {
      observeOnDemandRead(localItemId: string, _version: string | undefined, controller: AbortController) {
        if (localItemId !== 'l3') return undefined;
        revoke = () => controller.abort();
        return { check: () => !controller.signal.aborted, release() {} };
      },
    });
    const slow: Analyst = {
      async analyze() {
        running.resolve(currentAnalystAbortSignal());
        await release.promise;
        return { answer: 'body text', citations: [], unanswered: [] };
      },
    };
    const jobs = createDeepReadJobs({ stores: () => deepStores, lanes: () => lanes, inbox: () => waiting,
      model: async () => ({ analyst: slow, promptBytes: 13_500, modelId: 'm' }) });
    const started = await jobs.start('q', { ...set, whole: 'item' });
    const signal = await running.promise;
    revoke?.();
    release.resolve();
    expect(signal?.aborted).toBe(true);
    expect(await jobs.wait(started.id)).toBeUndefined();
    expect(jobs.status(started.id)[0]).toMatchObject({ state: 'cancelled' });
    expect(jobs.status(started.id)[0]?.inboxId).toBeUndefined();
  });

  test('collection withdraws a completed read and its progress after the item grant changes', async () => {
    const { stores: deepStores, lanes } = fixture(() => 'heart health');
    let granted = true;
    const waiting = inbox();
    Object.assign(deepStores[0]!, {
      observeOnDemandRead() {
        return { check: () => granted, release() {} };
      },
    });
    const jobs = createDeepReadJobs({ stores: () => deepStores, lanes: () => lanes, inbox: () => waiting,
      model: async () => ({ analyst: analyst([]), promptBytes: 13_500, modelId: 'm' }) });
    const started = await jobs.start('q', { ...set, whole: 'item' });
    expect((await jobs.wait(started.id))?.answer).toContain('heart health');
    expect(jobs.status(started.id)[0]).toMatchObject({ state: 'done', sectionsDone: 1, answerRelease: 'allow' });
    expect(jobs.status(started.id)[0]?.answer).toContain('heart health');
    expect(jobs.status(started.id)[0]?.citations?.length).toBeGreaterThan(0);
    granted = false;
    expect(await jobs.wait(started.id)).toBeUndefined();
    const [view] = jobs.status(started.id);
    expect(view).toMatchObject({ state: 'cancelled', sectionsDone: 0, sectionsTotal: 0, notes: 0,
      choices: { all: { sections: 0, messageCount: 0 } } });
    expect(view?.inboxId).toBeUndefined();
    expect(view?.answer).toBeUndefined();
    expect(view?.citations).toBeUndefined();
    expect(view?.answerRelease).toBeUndefined();
  });

  test('withholds secret-like text and uncited private text from the bounded deep-read status answer', async () => {
    const { stores: deepStores, lanes } = fixture(() => 'body');
    const secretAnalyst: Analyst = {
      async analyze(pack) {
        const first = pack.candidates[0]!;
        return {
          answer: 'Found api_key=ABCDEFGHIJKLMNOPQRSTUV in the document.',
          citations: [{ provenance: first.provenance, claim: 'Found api_key=ABCDEFGHIJKLMNOPQRSTUV in the document.' }],
          unanswered: [],
        };
      },
    };
    const jobsSecret = createDeepReadJobs({
      stores: () => deepStores, lanes: () => lanes, inbox: () => inbox(),
      model: async () => ({ analyst: secretAnalyst, promptBytes: 13_500, modelId: 'm' }),
    });
    const secretStart = await jobsSecret.start('key?', { ...set, whole: 'item' });
    const secretDone = await settled(jobsSecret, secretStart.id);
    expect(secretDone.state).toBe('done');
    expect(secretDone.answerRelease).toBe('withheld');
    expect(secretDone.answer).not.toContain('ABCDEFGHIJKLMNOPQRSTUV');
    expect(secretDone.citations).toBeUndefined();

    const uncitedAnalyst: Analyst = {
      async analyze() {
        return { answer: 'Uncited private claim that must not leak.', citations: [], unanswered: [] };
      },
    };
    const jobsUncited = createDeepReadJobs({
      stores: () => deepStores, lanes: () => lanes, inbox: () => inbox(),
      model: async () => ({ analyst: uncitedAnalyst, promptBytes: 13_500, modelId: 'm' }),
    });
    const uncitedStart = await jobsUncited.start('missing?', { ...set, whole: 'item' });
    const uncitedDone = await settled(jobsUncited, uncitedStart.id);
    expect(uncitedDone.state).toBe('done');
    expect(uncitedDone.answerRelease).toBe('not_found');
    expect(uncitedDone.answer).not.toContain('Uncited private claim');
  });
});

describe('relevant-days picker', () => {
  const at = (id: string, day?: string) => ({
    provenance: { sourceItem: { family: 'chat', provider: 'telegram', accountScope: 'me', providerItemId: id, providerConversationId: 'c', localItemId: id }, ...(day ? { citation: { authoredAt: `${day}T10:00:00Z` } } : {}) },
    trustTier: 'S1', trustDomain: 'internal', chunks: [id],
  }) as never;
  test('keeps every message on a hit day and the day either side, plus undated ones', () => {
    const candidates = [at('a', '2024-01-01'), at('b', '2024-01-02'), at('c', '2024-01-03'), at('d', '2024-01-05'), at('e', '2024-02-29'), at('f', '2024-03-01'), at('g')];
    const pick = pickRelevantDays(candidates, new Set(['b', 'e']));
    expect(pick.candidates.map(c => c.chunks[0])).toEqual(['a', 'b', 'c', 'e', 'f', 'g']);
    expect(pick).toMatchObject({ days: 5, totalDays: 6, hitDays: 2, messages: 6, totalMessages: 7 });
    expect(pickRelevantDays(candidates, new Set()).candidates).toEqual([]);
  });
  test('within a budget, the busiest hit days join first and the pick stops before it overflows', () => {
    const candidates = [at('a', '2024-01-01'), at('b', '2024-01-10'), at('c', '2024-01-10'), at('d', '2024-01-20'), at('e', '2024-01-20'), at('f', '2024-01-20')];
    const hits = new Set(['a', 'b', 'c', 'd', 'e', 'f']);
    const two = pickRelevantDaysWithin(candidates, hits, picked => picked.length <= 4);
    expect(two.candidates.map(c => c.chunks[0])).toEqual(['d', 'e', 'f']);
    expect(two).toMatchObject({ capped: true, days: 1 });
    expect(pickRelevantDaysWithin(candidates, hits, picked => picked.length <= 5).candidates.map(c => c.chunks[0])).toEqual(['b', 'c', 'd', 'e', 'f']);
    expect(pickRelevantDaysWithin(candidates, hits, () => true)).toMatchObject({ capped: false, days: 3 });
    expect(pickRelevantDaysWithin(candidates, hits, () => false).candidates).toHaveLength(3); // the first day always joins
  });
  test('the 15-minute budget: full under 15 minutes, relevant days over, the owner\'s pick wins', () => {
    const relevantDays = { sections: 2, messageCount: 50, seconds: 120 };
    expect(chooseDeepRead({ all: { sections: 10, messageCount: 500, seconds: 800 }, relevantDays })).toBe('all');
    expect(chooseDeepRead({ all: { sections: 10, messageCount: 500, seconds: 1_000 }, relevantDays })).toBe('relevant_days');
    expect(chooseDeepRead({ all: { sections: 100, messageCount: 5_000, seconds: 30_000 }, relevantDays })).toBe('relevant_days');
    expect(chooseDeepRead({ all: { sections: 100, messageCount: 5_000, seconds: 30_000 }, relevantDays }, 'all')).toBe('all');
    expect(chooseDeepRead({ all: { sections: 10, messageCount: 500 } }, 'relevant_days')).toBe('all');
  });
});

describe('conversation lister', () => {
  test('lists one conversation\'s active items in authored order, within the span, ids only', async () => {
    const { LocalConnectorStore } = await import('../src/workers/connector-store/local-index.ts');
    const { TierLedger } = await import('../src/workers/classification/tier-ledger.ts');
    const { fixtureConnector, tempDir } = await import('./helpers/tier-fixtures.ts');
    const { Database } = await import('bun:sqlite');
    const tmp = tempDir('deep-read-store-');
    const ledger = new TierLedger({ dbPath: `${tmp.dir}/ledger.sqlite` });
    const store = new LocalConnectorStore({ dbPath: `${tmp.dir}/store.sqlite`, corpusId: 'internal.fixture.files', family: 'file', trustDomain: 'internal', tierLedger: ledger });
    try {
      const specs = [
        { id: 'a', name: 'a', text: 'first', conversation: 'c1' },
        { id: 'b', name: 'b', text: 'second', conversation: 'c1' },
        { id: 'c', name: 'c', text: 'third', conversation: 'c1' },
        { id: 'd', name: 'd', text: 'elsewhere', conversation: 'c2' },
      ];
      await store.syncFromConnector(fixtureConnector(() => specs), {
        fetchContent: true, tierClassification: { rules: [], sniffer: { id: 'initial', judge: () => ({ verdict: 'decided', tier: 'private', code: 'ordinary' }) } },
      });
      const db = new Database(store.dbPath);
      const times: Record<string, string> = { a: '2024-03-01T00:00:00Z', b: '2022-01-01T00:00:00Z', c: '2023-06-01T00:00:00Z', d: '2023-01-01T00:00:00Z' };
      for (const [id, at] of Object.entries(times)) db.query('UPDATE items SET authored_at = ? WHERE provider_item_id = ?').run(at, id);
      db.close();
      const first = specs[0]!;
      const key = { provider: 'fixture', accountScope: 'acct', providerConversationId: 'c1' };
      const provider = store.activeLocalItemRow((await import('./helpers/tier-fixtures.ts')).fixtureLocalId(first))!.identity;
      const listed = store.conversationItems({ ...key, provider: provider.provider, accountScope: provider.accountScope });
      expect(listed.map(entry => entry.sourceItem.providerItemId)).toEqual(['b', 'c', 'a']);
      expect(JSON.stringify(listed)).not.toContain('third');
      const span = store.conversationItems({ provider: provider.provider, accountScope: provider.accountScope, providerConversationId: 'c1', after: '2023-01-01', before: '2024-01-01' });
      expect(span.map(entry => entry.sourceItem.providerItemId)).toEqual(['c']);
    } finally {
      store.close(); ledger.close(); tmp.cleanup();
    }
  });
});

describe('deep read through the engine route and the operation', () => {
  test('source_deep_read starts a job on the engine and source_deep_read_status reads it back', async () => {
    const { createEmailSourceWorker } = await import('../src/workers/engine/index.ts');
    const { EmailClient, DirectHttpEmailTransport } = await import('../src/core/email.ts');
    const { operations } = await import('../src/core/operations.ts');
    const { defaultConfig } = await import('../src/core/config.ts');
    const { stores: deepStores, lanes } = fixture(n => `message ${n}: heart ${n}`);
    const jobs = createDeepReadJobs({ stores: () => deepStores, lanes: () => lanes, inbox: () => undefined, model: async () => ({ analyst: analyst([]), promptBytes: 13_500, modelId: 'm' }) });
    const worker = createEmailSourceWorker({ deepRead: () => jobs });
    const config = defaultConfig();
    config.email.enabled = true;
    config.email.baseUrl = 'http://worker.test/v1';
    (config as { sourceIndex: { enabled: boolean } }).sourceIndex.enabled = true;
    const email = new EmailClient(config, new DirectHttpEmailTransport(async (url, init) => worker.fetch(new Request(url, init))));
    const ctx = { config, email } as never;
    const start = operations.find(o => o.name === 'source_deep_read')!;
    const started = await start.handler(ctx, { question: 'heart?', selected_item: set.selected_item, whole: 'conversation' }) as { job: { id: string; items: number } };
    expect(started.job.items).toBe(16);
    const status = operations.find(o => o.name === 'source_deep_read_status')!;
    const listed = await status.handler(ctx, { id: started.job.id, wait_seconds: 5 }) as {
      jobs: Array<{ id: string; state: string; answer?: string; citations?: unknown[]; answerRelease?: string }>;
    };
    expect(listed.jobs.map(job => job.id)).toEqual([started.job.id]);
    expect(listed.jobs[0]).toMatchObject({ state: 'done', answerRelease: 'allow' });
    expect(listed.jobs[0]?.answer).toContain('heart health');
    expect(listed.jobs[0]?.citations?.length).toBeGreaterThan(0);
    await expect(status.handler(ctx, { id: started.job.id, wait_seconds: 500 })).rejects.toThrow();
    await expect(start.handler(ctx, { question: 'q', selected_item: set.selected_item, whole: 'folder' })).rejects.toThrow();
  });
});

describe('deep read on the remote surface', () => {
  test('a remote agent sees progress only: never the question, the set name, counts or the answer', async () => {
    const { remoteOperationOutput, remoteOutputSchema } = await import('../src/core/remote-result.ts');
    const job = { id: 'dr_abcdefghij', state: 'reading', question: 'secret question', setLabel: 'Wellness', items: 16, unreadable: 1, sectionsTotal: 4, sectionsDone: 1, notes: 2, model: 'qwen', startedAt: 'x', estimateSecondsLeft: 60, waitingOn: 'privacy checks' };
    const started = remoteOperationOutput('source_deep_read', { job }, {}) as Record<string, unknown>;
    expect(started).toEqual({ job: { id: 'dr_abcdefghij', state: 'reading', sectionsTotal: 4, sectionsDone: 1, estimateSecondsLeft: 60, waitingOn: 'privacy checks' }, answerLandsIn: "Olympus Private answers on the owner's computer" });
    const listed = JSON.stringify(remoteOperationOutput('source_deep_read_status', {
      jobs: [{ ...job, state: 'done', inboxId: 'q1', answer: 'BOUNDED PRIVATE ANSWER', citations: [{ title: 'Tax 2024' }], answerRelease: 'allow' }],
    }, {}));
    for (const hidden of ['secret question', 'Wellness', 'qwen', 'q1', '"items"', 'BOUNDED PRIVATE ANSWER', 'Tax 2024', 'answerRelease']) expect(listed).not.toContain(hidden);
    expect(remoteOutputSchema('source_deep_read')).toBeDefined();
    expect(() => remoteOperationOutput('source_deep_read', { job: { id: 'nope', state: 'reading' } }, {})).toThrow();
  });
});
