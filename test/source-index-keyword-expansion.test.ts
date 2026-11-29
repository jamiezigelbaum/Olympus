import { createTestClock } from './helpers/test-clock.ts';
import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { sourceIndexFtsQuery, sourceIndexFtsTermGroups } from '../src/core/source-index/fts.ts';
import { sourceIndexChunkQueryTerms } from '../src/core/source-index/chunk-selection.ts';
import { withKeywordAlternatives, withKeywordRequestScope } from '../src/core/source-index/keyword-context.ts';
import { expandSourceIndexKeywords, parseKeywordExpansion, withExpandedSourceIndexKeywords, type KeywordPreparation } from '../src/core/source-index/keyword-expansion.ts';
import { registerBuiltInPrivateModel } from '../src/workers/classification/built-in-sniffer.ts';
import { createLocalModelActivity, currentLocalInferencePriority } from '../src/workers/answer-activity.ts';
import type { AnalystModelRequest } from '../src/core/analyst.ts';
import { Database } from 'bun:sqlite';
import { lastKeywordLanguages, storeKeywordLanguages, storeKeywordLanguagesWith, type KeywordLanguageRead } from '../src/core/source-index/keyword-languages.ts';

afterEach(() => registerBuiltInPrivateModel(undefined));

const reply = (alternatives: string[]) => JSON.stringify({spa: {'0': alternatives}});

test('a running opportunistic translation yields the shared slot to an owner answer and is retried', async () => {
  const started = Promise.withResolvers<AbortSignal | undefined>();
  const drain = Promise.withResolvers<void>();
  const activity = createLocalModelActivity({ singleSlotResources: ['built_in'] });
  let translations = 0;
  const model = activity.track('built_in', {
    async complete(request: AnalystModelRequest) {
      if (request.prompt === 'owner') return { text: 'answer', modelId: 'fixture' };
      if (++translations === 1) {
        started.resolve(request.signal);
        await drain.promise;
        request.signal?.throwIfAborted();
      }
      return { text: reply(['asteroide']), modelId: 'fixture' };
    },
  });
  let ready = false;
  registerBuiltInPrivateModel({ model, available: () => true, serverReady: () => ready });
  const status = { incomplete: false };
  const prepared = await withKeywordRequestScope(() => expandSourceIndexKeywords('asteroid', ['spa'], {}, { waitMs: 4_000, status }));
  expect(prepared.has('asteroid')).toBe(false);
  expect(status.incomplete).toBe(true);
  const signal = await started.promise;
  const owner = model.complete({ prompt: 'owner', system: 's', localOnly: true });
  try {
    expect(signal?.aborted).toBe(true);
  } finally {
    drain.resolve();
    await owner;
  }
  await new Promise<void>(resolve => setImmediate(resolve));
  ready = true;
  const retried = await withKeywordRequestScope(() => expandSourceIndexKeywords('asteroid', ['spa'], {}, { waitMs: 4_000 }));
  expect(retried.get('asteroid')).toContain('asteroide');
  expect(translations).toBe(2);
});

test('a fully awaited translation yields to owner answers and is cancelled when its search returns early', async () => {
  const started = Promise.withResolvers<{ signal?: AbortSignal; priority: string }>();
  const drain = Promise.withResolvers<void>();
  let calls = 0;
  const model = {
    async complete(request: AnalystModelRequest) {
      if (++calls === 1) {
        started.resolve({ ...request, priority: currentLocalInferencePriority() });
        await drain.promise;
        request.signal?.throwIfAborted();
      }
      return { text: reply(['asteroide']), modelId: 'fixture' };
    },
  };
  registerBuiltInPrivateModel({ model, available: () => true });
  let lane: Promise<unknown> | undefined;
  const running = await withKeywordRequestScope(() => {
    // The lane awaits translation, but the router returns without the lane.
    lane = expandSourceIndexKeywords('asteroid', ['spa'], {});
    return started.promise;
  });
  try {
    expect(running.priority).toBe('background');
    expect(running.signal?.aborted).toBe(true);
  } finally {
    drain.resolve();
    await lane;
  }
  const retried = await withKeywordRequestScope(() => expandSourceIndexKeywords('asteroid', ['spa'], {}));
  expect(retried.get('asteroid')).toContain('asteroide');
  expect(calls).toBe(2);
});

test('translations preserve the concept count and are shared by passage selection', () => {
  const query = 'Letter of Intent notary';
  const base = sourceIndexFtsTermGroups(query);
  withKeywordAlternatives(query, new Map([['notary', ['notario', 'notaría', 'escritura pública']]]), () => {
    const groups = sourceIndexFtsTermGroups(query);
    expect(groups.length).toBe(base.length);
    expect(groups.at(-1)).toEqual(['notary', 'notario', 'notaría', 'escritura pública']);
    expect(sourceIndexChunkQueryTerms(query).at(-1)).toEqual(groups.at(-1));
    expect(sourceIndexFtsQuery(query)).toContain('"escritura pública"');
    expect(sourceIndexFtsQuery(query)).toContain('"loi" OR');
    expect(sourceIndexFtsTermGroups('other question')).toEqual([['other'], ['question']]);
  });
  expect(sourceIndexFtsTermGroups(query)).toEqual(base);
});

test('untrusted output is bounded, phrase-safe and cannot create source concepts', () => {
  expect(parseKeywordExpansion('not JSON', ['notary'], ['spa']).size).toBe(0);
  const parsed = parseKeywordExpansion(JSON.stringify({
    spa: {invented:['gastos'], notary: ['notario', 'OR *', 'a b c d', '"injection"', ...Array.from({length:10},(_,i)=>'palabra'+String.fromCharCode(97+i))]},
    fra: {notary:['foreign']},
  }), ['notary'], ['spa']);
  expect(parsed.has('invented')).toBe(false);
  expect(parsed.get('notary')?.length).toBeLessThanOrEqual(8);
  expect(parsed.get('notary')).not.toContain('foreign');
  expect(parsed.get('notary')).not.toContain('duplicate');
  expect(parsed.get('notary')).not.toContain('OR *');
});

test('one local-only question call is memoized and carries no evidence text', async () => {
  const requests: AnalystModelRequest[] = [];
  registerBuiltInPrivateModel({available: () => true, model: {async complete(request) {
    requests.push(request); return {text: reply(['notario']), modelId: 'fixture'};
  }}});
  const results = await Promise.all([expandSourceIndexKeywords('asteroid', ['spa']), expandSourceIndexKeywords('asteroid', ['spa'])]);
  expect(results[0]).toBe(results[1]);
  expect(requests.length).toBe(1);
  expect(requests[0]?.localOnly).toBe(true);
  expect(JSON.parse(requests[0]!.prompt)).toEqual({context:'asteroid',concepts:[{id:'0',term:'asteroid'}],languages:['spa'],languageNames:{spa:'Spanish'}});
  await expandSourceIndexKeywords('asteroid', ['por']);
  expect(requests.length).toBe(2);
});

test('absent, unavailable and failing built-in model leave the original search intact', async () => {
  expect((await expandSourceIndexKeywords('asteroid', ['spa'])).size).toBe(0);
  let calls = 0;
  const model = {async complete() { calls++; throw new Error('offline'); }};
  registerBuiltInPrivateModel({available: () => false, model});
  const status: KeywordPreparation = { incomplete: false };
  await expandSourceIndexKeywords('asteroid', ['spa'], {}, { waitMs: 4_000, status });
  expect(status).toEqual({ incomplete: true, keyword_model: 'unavailable' });
  expect(calls).toBe(0);
  registerBuiltInPrivateModel({available: () => true, model});
  const result = await withExpandedSourceIndexKeywords('asteroid', ['spa'], () => sourceIndexFtsTermGroups('asteroid'));
  expect(result).toEqual([['asteroid']]);
  expect(calls).toBe(1);
});

test("concurrent questions cannot read one another's translations", async () => {
  registerBuiltInPrivateModel({available: () => true, model: {async complete(request) {
    const {concepts} = JSON.parse(request.prompt);
    const source=concepts[0].term;
    return {text: JSON.stringify({spa: {'0': [source === 'asteroid' ? 'notario' : 'comprador']}}), modelId:'fixture'};
  }}});
  const values = await Promise.all(['asteroid','buyer'].map(query => withExpandedSourceIndexKeywords(query,['spa'],async () => {
    await Promise.resolve(); return sourceIndexFtsTermGroups(query);
  })));
  expect(values[0]![0]).toContain('notario');
  expect(values[1]).toEqual([['buyer','comprador']]);
});

test('language profile tracks additions, replacements and deletions without writing to the store', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE items(item_pk INTEGER PRIMARY KEY, tombstoned INTEGER); CREATE TABLE chunks(item_pk INTEGER, bounded_text TEXT, content_hash TEXT); INSERT INTO items VALUES(1,0)');
  const text = 'La escritura pública se firmará ante el notario y los gastos correspondientes serán abonados por el comprador, conforme a las condiciones pactadas por ambas partes en el contrato.';
  db.query("INSERT INTO chunks VALUES(1,?, 'v1')").run(text);
  expect(storeKeywordLanguages(db)).toContain('spa');
  db.query("UPDATE chunks SET bounded_text = ?, content_hash = 'v2'").run('The buyer must pay the registration fees before signing the contract. The seller will arrange the final inspection and deliver the keys at the agreed time.');
  expect(storeKeywordLanguages(db)).toContain('eng');
  expect(storeKeywordLanguages(db)).not.toContain('spa');
  db.exec('UPDATE items SET tombstoned=1');
  expect(storeKeywordLanguages(db)).toEqual([]);
  db.close();
});

test('one translation cannot satisfy two concepts, including accented collisions', () => {
  withKeywordAlternatives('cost price', new Map([['cost',['precio']],['price',['précio','precio','cost']]]), () => {
    expect(sourceIndexFtsTermGroups('cost price')).toEqual([['cost','precio'],['price']]);
  });
});

test('an unavailable model never reads the language profile', async () => {
  let reads = 0;
  await expandSourceIndexKeywords('asteroid', () => {reads++;return ['spa'];});
  expect(reads).toBe(0);
});

test('routed preparation does not consume the lane deadline, even when the model fails', async () => {
  const {routeSourceIndexSearch} = await import('../src/core/source-index/router.ts');
  const {buildSourceIndexCorpusRegistry, defineSourceIndexCorpus} = await import('../src/core/source-index/corpus.ts');
  const corpus = defineSourceIndexCorpus({corpusId:'internal.prepared.files',family:'file',trustDomain:'internal',activationMode:'lexical_only'});
  const adapter = Object.assign(() => ({hits:[],latencyMs:0,rawExposed:false as const}), {prepareKeywords: async () => {
    await new Promise(resolve=>setTimeout(resolve,25)); throw new Error('model down');
  }});
  const result = await routeSourceIndexSearch({registry:buildSourceIndexCorpusRegistry([corpus]),adapters:{[corpus.corpusId]:adapter},request:{query:'notary',maxResults:4,context:{allowedTrustDomains:['internal']}},laneTimeoutMs:10});
  expect(result.searchedCorpora).toEqual([corpus.corpusId]);
  expect(result.skippedCorpora).toEqual([]);
});

test('prepared failure stays pinned when ingestion changes the profile', async () => {
  const owner = {};
  let calls=0;
  registerBuiltInPrivateModel({available:()=>true,model:{async complete(){calls++;throw new Error('offline');}}});
  await withKeywordRequestScope(async () => {
    await expandSourceIndexKeywords('asteroid',['spa'],owner);
    expect((await expandSourceIndexKeywords('asteroid',['por'],owner)).size).toBe(0);
  });
  expect(calls).toBe(1);
});

test('Porter and prefix-equivalent translations cannot count twice in real FTS', () => {
  const db=new Database(':memory:');
  db.exec("CREATE VIRTUAL TABLE words USING fts5(text, tokenize='porter unicode61'); INSERT INTO words VALUES('precios')");
  withKeywordAlternatives('cost price',new Map([['cost',['precio']],['price',['precios']]]),()=>{
    const groups=sourceIndexFtsTermGroups('cost price');
    expect(groups).toEqual([['cost','precio'],['price']]);
    const matches=groups.filter(group=>db.query('SELECT rowid FROM words WHERE words MATCH ?').get(group.map(term=>'"'+term+'"*').join(' OR '))).length;
    expect(matches).toBe(1);
  });
  db.close();
});

test('design vocabulary works both ways without a model; baseline can disable every expansion', async () => {
  const {withKeywordExpansionDisabled}=await import('../src/core/source-index/keyword-context.ts');
  expect((await expandSourceIndexKeywords('notary',['spa'])).get('notary')).toContain('escritura pública');
  expect((await expandSourceIndexKeywords('notário',['eng'])).get('notário')).toContain('notary');
  expect((await withKeywordExpansionDisabled(()=>expandSourceIndexKeywords('notary',['spa']))).size).toBe(0);
});

test('reverse questions do not count foreign articles as topic concepts', () => {
  const groups=sourceIndexFtsTermGroups('¿Qué escritura pública debe recoger la transferencia definitiva del apartamento?');
  expect(groups.some(group=>group[0]==='qué')).toBe(false);
  expect(groups.some(group=>group[0]==='la')).toBe(false);
  expect(groups.some(group=>group[0]==='escritura')).toBe(true);
  expect(sourceIndexFtsTermGroups('What does my will say about the house in May?').map(group=>group[0])).toEqual(['will','house','may']);
});


test('overlapping translated phrases cannot satisfy two concepts with one occurrence', () => {
  const db = new Database(':memory:');
  db.exec("CREATE VIRTUAL TABLE words USING fts5(text, tokenize='porter unicode61'); INSERT INTO words VALUES('precio total')");
  for (const alternatives of [new Map([['cost',['precio']],['price',['precio total']]]), new Map([['cost',['precio total']],['price',['precio']]])]) {
    withKeywordAlternatives('cost price', alternatives, () => {
      const groups = sourceIndexFtsTermGroups('cost price');
      const matches = groups.filter(group => db.query('SELECT rowid FROM words WHERE words MATCH ?').get(group.map(term=>'"'+term+'"*').join(' OR '))).length;
      expect(matches).toBe(1);
    });
  }
  db.close();
});


test('English request scaffolding excludes English as a translation target despite a short topic', async () => {
  let calls = 0;
  registerBuiltInPrivateModel({available:()=>true,model:{async complete(){calls++;return {text:'{}',modelId:'fixture'};}}});
  for (const query of ['Where is Lagrange?', 'Who wrote the quantum paper?']) {
    expect((await expandSourceIndexKeywords(query,['eng'])).size).toBe(0);
  }
  expect(calls).toBe(0);
  await expandSourceIndexKeywords('Quem escreveu este documento?',['eng']);
  expect(calls).toBe(1);
});


test('a single shared preposition does not turn a short foreign question into English', async () => {
  registerBuiltInPrivateModel({available:()=>true,model:{async complete(){return {text:'{"eng":{"0":["cost"]}}',modelId:'fixture'};}}});
  expect((await expandSourceIndexKeywords('gastos a cargo',['eng'])).get('gastos')).toContain('fees');
});


test('primary translations claim ownership before another concept’s backup', () => {
  withKeywordAlternatives('seller keys', new Map([
    ['seller', ['vendedor', 'chaves']],
    ['keys', ['chaves', 'vendedor']],
  ]), () => {
    expect(sourceIndexFtsTermGroups('seller keys')).toEqual([
      ['seller', 'vendedor'], ['keys', 'chaves'],
    ]);
  });
});

test('bounded backup budget preserves single words before extra phrases', () => {
  const sources = ['administration', 'cost', 'deposit', 'buyer'];
  const parsed = parseKeywordExpansion(JSON.stringify({por: {
    administration: ['administração', 'gestão administrativa', 'serviço administrativo'],
    cost: ['emolumentos', 'despesas', 'custos'],
    deposit: ['arras', 'sinal', 'depósito'],
    buyer: ['comprador', 'adquirente'],
  }}), sources, ['por']);
  expect(parsed.get('administration')).toEqual(['administração']);
  expect(parsed.get('cost')).toEqual(['emolumentos', 'despesas', 'custos']);
  expect(parsed.get('deposit')).toEqual(['arras', 'sinal']);
  expect(parsed.get('buyer')).toEqual(['comprador', 'adquirente']);
  expect([...parsed.values()].flat()).toHaveLength(8);
});

test("a large store's language profile is reused across writes for a while, not resampled before every Ask (#1305)", () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE items(item_pk INTEGER PRIMARY KEY, tombstoned INTEGER); CREATE TABLE chunks(item_pk INTEGER, bounded_text TEXT, content_hash TEXT); INSERT INTO items VALUES(1,0)');
  const spanish = 'La escritura pública se firmará ante el notario y los gastos correspondientes serán abonados por el comprador, conforme a las condiciones pactadas.';
  const insert = db.query("INSERT INTO chunks VALUES(1, ?, ?)");
  db.transaction(() => { for (let n = 0; n < 3000; n++) insert.run(spanish, `h${n}`); })();
  expect(storeKeywordLanguages(db)).toEqual(['spa']);
  let reads = 0;
  const query = db.query.bind(db);
  db.query = ((sql: string) => { if (sql.includes('rowid IN')) reads += 1; return query(sql); }) as typeof db.query;
  insert.run(spanish, 'after');
  expect(storeKeywordLanguages(db)).toEqual(['spa']);
  expect(reads).toBe(0);
  db.close();
});

// Codex review on #1329: evenly spaced rowids on 4,096 chunks alternating English and Spanish picked only every fourth
// rowid, all Spanish, and English was left out of the profile.
test("a large store's sample does not miss a language its chunks alternate with", () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE items(item_pk INTEGER PRIMARY KEY, tombstoned INTEGER); CREATE TABLE chunks(item_pk INTEGER, bounded_text TEXT, content_hash TEXT); INSERT INTO items VALUES(1,0)');
  const english = 'The deed will be signed before the notary and the related costs will be paid by the buyer, under the agreed conditions.';
  const spanish = 'La escritura pública se firmará ante el notario y los gastos correspondientes serán abonados por el comprador, conforme a las condiciones pactadas.';
  const insert = db.query('INSERT INTO chunks VALUES(1, ?, ?)');
  db.transaction(() => { for (let n = 1; n <= 4096; n++) insert.run(n % 2 === 0 ? spanish : english, `h${n}`); })();
  expect([...storeKeywordLanguages(db)].sort()).toEqual(['eng', 'spa']);
  db.close();
});

test('a language sample can be read elsewhere, one sample at a time, and a current profile needs no read (#1305)', async () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE items(item_pk INTEGER PRIMARY KEY, tombstoned INTEGER); CREATE TABLE chunks(item_pk INTEGER, bounded_text TEXT, content_hash TEXT); INSERT INTO items VALUES(1,0)');
  const spanish = 'La escritura pública se firmará ante el notario y los gastos correspondientes serán abonados por el comprador, conforme a las condiciones pactadas.';
  db.query("INSERT INTO chunks VALUES(1, ?, 'h1')").run(spanish);
  const reads: string[] = [];
  const read = async (query: KeywordLanguageRead) => {
    reads.push(query.sql);
    await Promise.resolve();
    const statement = db.query(query.sql);
    return query.mode === 'get' ? statement.get(...(query.params as never[])) : statement.all(...(query.params as never[]));
  };
  const [first, second] = await Promise.all([storeKeywordLanguagesWith(db, read), storeKeywordLanguagesWith(db, read)]);
  expect(first).toEqual(['spa']);
  expect(second).toEqual(['spa']);
  const sampled = reads.length;
  expect(sampled).toBeGreaterThan(0);
  expect(await storeKeywordLanguagesWith(db, read)).toEqual(['spa']);
  expect(reads.length).toBe(sampled);
  expect(lastKeywordLanguages(db)).toEqual(['spa']);
  db.close();
});

test('a corpus prepares its keywords and its query embedding at once, and the query records its stages (#1305)', async () => {
  const {routeSourceIndexSearch} = await import('../src/core/source-index/router.ts');
  const {buildSourceIndexCorpusRegistry, defineSourceIndexCorpus} = await import('../src/core/source-index/corpus.ts');
  const trace = await import('../src/workers/source-index/answer-latency-trace.ts');
  const corpus = defineSourceIndexCorpus({corpusId:'internal.prepared.notes',family:'note',trustDomain:'internal',activationMode:'hybrid_primary'});
  const started: string[] = [];
  let releaseKeywords!: () => void;
  const keywordsWait = new Promise<void>((resolve) => { releaseKeywords = resolve; });
  let finishTranslation!: (text: string) => void;
  const translation = new Promise<string>(resolve => { finishTranslation = resolve; });
  registerBuiltInPrivateModel({ available: () => true, serverReady: () => false,
    model: { complete: async () => ({ modelId: 'fixture', text: await translation }) },
  });
  const adapter = Object.assign(() => ({hits:[],latencyMs:0,rawExposed:false as const}), {
    hybridAvailability: () => ({servable: true, modelId: 'm1', backend: 'local'}),
    prepareKeywords: async (query: string) => {
      started.push('keywords');
      await keywordsWait;
      const status: KeywordPreparation = { incomplete: false };
      await expandSourceIndexKeywords(query, ['spa'], {}, { waitMs: 4_000, status });
      return status;
    },
    // The query embedding only finishes once it has started alongside the translation.
    prepareSemantic: async () => { started.push('semantic'); releaseKeywords(); },
  });
  const t = trace.createSourceAnswerTrace();
  const routed = await trace.runWithSourceAnswerTrace(t, () => trace.observeSourceAnswerRetrievalAttempt('hybrid', () =>
    trace.observeSourceAnswerRoutedQuery(1, () => routeSourceIndexSearch({
      registry: buildSourceIndexCorpusRegistry([corpus]), adapters: {[corpus.corpusId]: adapter},
      request: {query:'asteroid notary',maxResults:4,context:{allowedTrustDomains:['internal']}}, laneTimeoutMs: 1000,
    }))));
  finishTranslation(reply(['asteroide']));
  expect(routed.degradations).toContainEqual({ laneName: corpus.corpusId + ':keywords', laneType: 'keyword', reason: 'lane_timeout', detail: 'keyword_preparation_incomplete', occurrences: 1 });
  const snapshot = trace.snapshotSourceAnswerTrace(t);
  expect(started).toEqual(['keywords', 'semantic']);
  const stages = snapshot.retrievalAttempts[0]?.queries[0]?.stages;
  expect(stages).toBeDefined();
  expect(stages?.keyword_model).toBe('cold');
  expect(Object.keys(stages!).sort()).toEqual(['after_lanes_ms', 'keyword_model', 'lanes_ms', 'prepare_keywords_max_ms', 'prepare_ms', 'prepare_semantic_max_ms']);
});

test('a search stops waiting for a slow translation, uses the static equivalents, and the translation is cached for later (#1305)', async () => {
  let finish!: (text: string) => void;
  let calls = 0;
  registerBuiltInPrivateModel({ available: () => true, model: { async complete() {
    calls++;
    return { text: await new Promise<string>((resolve) => { finish = resolve; }) } as never;
  } } });
  const owner = {};
  await withKeywordRequestScope(async () => {
    const status = { incomplete: false };
    const quick = await expandSourceIndexKeywords('asteroid notary', ['spa'], owner, { waitMs: 0, status });
    expect(status.incomplete).toBe(true);
    expect(quick.get('asteroid')).toBeUndefined();
    // Pinned for this request: the lanes do not wait either.
    expect(await expandSourceIndexKeywords('asteroid notary', ['spa'], owner)).toBe(quick);
  });
  expect(calls).toBe(1);
  finish(reply(['asteroide']));
  await Promise.resolve();
  await withKeywordRequestScope(async () => {
    const later = await expandSourceIndexKeywords('asteroid notary', ['spa'], {}, { waitMs: 0 });
    expect(later.get('asteroid')).toContain('asteroide');
  });
  expect(calls).toBe(1);
});

test('boot and idle exit skip keyword patience, and a slow startup leaves the next ready translation eligible', async () => {
  const clock = createTestClock();
  let ready = false;
  let starts = 0;
  let calls = 0;
  registerBuiltInPrivateModel({ available: () => true, serverReady: () => ready, model: {
    async complete() {
      calls++;
      if (!ready) {
        starts++;
        await clock.sleep(5_000);
        ready = true;
      }
      return { modelId: 'fixture', text: reply(['astral']) };
    },
  } });
  const ask = (query: string) => withKeywordRequestScope(async () => {
    const status: KeywordPreparation = { incomplete: false };
    const owner = {};
    const words = await expandSourceIndexKeywords(query, ['spa'], owner, { waitMs: 4_000, status });
    const pinned = await expandSourceIndexKeywords(query, ['spa'], owner);
    expect(pinned).toBe(words);
    return { words, status };
  });
  const coldAsk = async () => {
    let result: Awaited<ReturnType<typeof ask>> | undefined;
    const before = clock.now();
    const pending = ask('asteroid notary').then(value => { result = value; });
    await clock.advance(49);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(result?.status).toEqual({ incomplete: true, keyword_model: 'cold' });
    expect(clock.now() - before).toBeLessThan(50);
    expect(result?.words.get('notary')).toContain('notario');
    expect(result?.words.has('asteroid')).toBe(false);
    await pending;
  };
  try {
    setSystemTime(clock.now());
    await Promise.all([coldAsk(), ask('asteroid notary')]);
    expect(starts).toBe(1);
    expect(calls).toBe(1);
    setSystemTime(clock.now() + 5_000);
    await clock.advance(5_000);
    const warm = await ask('comet notary');
    expect(warm.status).toEqual({ incomplete: false, keyword_model: 'ready' });
    expect(warm.words.get('comet')).toContain('astral');
    expect(calls).toBe(2);
    await clock.advance(600_000);
    setSystemTime(clock.now());
    ready = false;
    await coldAsk();
    expect(starts).toBe(2);
    expect(calls).toBe(3);
    await clock.advance(5_000);
  } finally { setSystemTime(); }
});

test('once a translation has outlasted the wait, later searches start at once on the static equivalents; a quick one restores the wait', async () => {
  const finishers: Array<(text: string) => void> = [];
  registerBuiltInPrivateModel({ available: () => true, model: { async complete() {
    return { text: await new Promise<string>((resolve) => { finishers.push(resolve); }) } as never;
  } } });
  const start = Date.parse('2026-11-12T23:00:00Z');
  try {
    setSystemTime(start);
    // First question: no history, so the search waits (a short wait here) and the translation runs on.
    await withKeywordRequestScope(() => expandSourceIndexKeywords('asteroid notary', ['spa'], {}, { waitMs: 1 }));
    // It lands 5 s later, past a 4 s wait.
    setSystemTime(start + 5_000);
    finishers[0]!(reply(['asteroide']));
    await new Promise<void>((resolve) => setImmediate(resolve));
    // A store whose language profile read is slow must not hold the search up either.
    const unread = await withKeywordRequestScope(() => expandSourceIndexKeywords('nebula notary', () => new Promise<readonly string[]>(() => {}), {}, { waitMs: 4_000 }));
    expect(unread.get('nebula')).toBeUndefined();
    // A profile the store already has answers at once, so the static equivalents still apply.
    const cachedProfile = await withKeywordRequestScope(() => expandSourceIndexKeywords('quasar notary', () => ['spa'], {}, { waitMs: 4_000 }));
    expect(cachedProfile.get('notary')?.length ?? 0).toBeGreaterThan(0);
    // A new question would wait 4 s (past this test's 2 s limit) if it waited at all: it must not.
    const skipped = await withKeywordRequestScope(() => expandSourceIndexKeywords('comet notary', ['spa'], {}, { waitMs: 4_000 }));
    expect(skipped.get('comet')).toBeUndefined();
    expect(finishers.length).toBe(3); // quasar's and comet's translations still started, for the answer's later reads and the next Ask
    // That translation comes back in 1 s, inside a 4 s wait: the next search waits again and gets its translation.
    setSystemTime(start + 6_000);
    finishers[2]!(reply(['cometa']));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const waiting = withKeywordRequestScope(() => expandSourceIndexKeywords('meteor notary', ['spa'], {}, { waitMs: 4_000 }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    finishers[3]!(reply(['meteoro']));
    expect((await waiting).get('meteor')).toContain('meteoro');
  } finally {
    setSystemTime();
  }
}, 2_000);

test('a slow translator stays slow: a store sharing its finished call, or a call still running past the wait, never brings the wait back', async () => {
  const finishers: Array<(text: string) => void> = [];
  registerBuiltInPrivateModel({ available: () => true, model: { async complete() {
    return { text: await new Promise<string>((resolve) => { finishers.push(resolve); }) } as never;
  } } });
  const start = Date.parse('2026-11-18T18:00:00Z');
  try {
    setSystemTime(start);
    await withKeywordRequestScope(() => expandSourceIndexKeywords('galaxy notary', ['spa', 'por'], {}, { waitMs: 1 }));
    // Still running 5 s later: a new question does not wait 4 s for this model.
    setSystemTime(start + 5_000);
    const running = await withKeywordRequestScope(() => expandSourceIndexKeywords('zenith notary', ['spa', 'por'], {}, { waitMs: 4_000 }));
    expect(running.get('zenith')).toBeUndefined();
    finishers[0]!(JSON.stringify({ por: { '0': ['galaxia'] }, spa: { '0': ['galaxia'] } }));
    setSystemTime(start + 11_000);
    finishers[1]!(JSON.stringify({ por: { '0': ['zenite'] }, spa: { '0': ['cenit'] } }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Another store of the same install, with fewer languages, shares the finished call and answers at once.
    const shared = await withKeywordRequestScope(() => expandSourceIndexKeywords('galaxy notary', ['spa'], {}, { waitMs: 4_000 }));
    expect(finishers.length).toBe(2);
    await new Promise<void>((resolve) => setImmediate(resolve));
    void shared;
    // That instant answer is not the model's speed: the next new question still starts at once.
    const next = await withKeywordRequestScope(() => expandSourceIndexKeywords('equinox notary', ['spa', 'por'], {}, { waitMs: 4_000 }));
    expect(next.get('equinox')).toBeUndefined();
  } finally {
    setSystemTime();
  }
}, 2_000);

test('a cold sample read elsewhere detects its languages in slices, so the asking thread keeps its turns (rc.20: 4.6 s on the front)', async () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE items(item_pk INTEGER PRIMARY KEY, tombstoned INTEGER); CREATE TABLE chunks(item_pk INTEGER, bounded_text TEXT, content_hash TEXT); INSERT INTO items VALUES(1,0)');
  const insert = db.query('INSERT INTO chunks VALUES(1, ?, ?)');
  const words = ['escritura', 'notario', 'firma', 'comprador', 'condiciones', 'gastos', 'documento', 'partes', 'copia', 'identidad'];
  // Distinct texts, so nothing is answered from the hash cache.
  db.transaction(() => { for (let n = 1; n <= 2000; n++) insert.run(Array.from({ length: 120 }, (_, k) => words[(n * 7 + k * 3 + (k * n) % 5) % words.length]).join(' ') + ` ${n}`, `h${n}`); })();
  const read = async (query: KeywordLanguageRead) => {
    await Promise.resolve();
    const statement = db.query(query.sql);
    return query.mode === 'get' ? statement.get(...(query.params as never[])) : statement.all(...(query.params as never[]));
  };
  let turns = 0;
  let running = true;
  const tick = () => { if (!running) return; turns += 1; setImmediate(tick); };
  setImmediate(tick);
  const languages = await storeKeywordLanguagesWith(db, read);
  running = false;
  expect(languages.length).toBeGreaterThan(0);
  // Reads here resolve as microtasks, so only the detection slices give the loop a turn.
  expect(turns).toBeGreaterThan(1);
  db.close();
});

// Plan ruling, 2026-11-16: term translation stays on the built-in model for
// 1.5, on condition that a failed translation is never silent.
test('a translation that fails is reported as an incomplete keyword preparation, not passed off as a full one', async () => {
  registerBuiltInPrivateModel({ available: () => true, model: { async complete() { throw new Error('offline'); } } });
  const status = { incomplete: false };
  await expandSourceIndexKeywords('asteroid notary', ['spa'], {}, { waitMs: 5_000, status });
  expect(status.incomplete).toBe(true);
  // An answer that is not the JSON asked for is the same failure.
  registerBuiltInPrivateModel({ available: () => true, model: { async complete() { return { text: 'not json', modelId: 'fixture' }; } } });
  const garbled = { incomplete: false };
  await expandSourceIndexKeywords('comet solicitor', ['spa'], {}, { waitMs: 5_000, status: garbled });
  expect(garbled.incomplete).toBe(true);
  // A translation that works is complete.
  registerBuiltInPrivateModel({ available: () => true, model: { async complete() { return { text: '{"spa":{"0":["cometa"],"1":["abogado"]}}', modelId: 'fixture' }; } } });
  const fine = { incomplete: false };
  await expandSourceIndexKeywords('comet solicitor', ['spa'], {}, { waitMs: 5_000, status: fine });
  expect(fine.incomplete).toBe(false);
});

test("the owner's Private model translates by default when configured, built_in opts out, and built-in never stands in when owner model is down", async () => {
  const { registerOwnerKeywordModel } = await import('../src/core/source-index/keyword-expansion.ts');
  let builtInCalls = 0;
  registerBuiltInPrivateModel({ available: () => true, model: { async complete() { builtInCalls++; return { text: '{"spa":{"0":["pequeno"]}}', modelId: 'small' }; } } });
  let ownerSignal: unknown = 'unset';
  const owner = { async complete(request: { signal?: AbortSignal }) { ownerSignal = request.signal; return { text: '```json\n{"spa":{"0":["meteorito"],"1":["escribano"]}}\n```', modelId: 'big' }; } };
  let chosen: typeof owner | 'unavailable' | undefined = owner;
  registerOwnerKeywordModel(async () => chosen as never);
  delete process.env.OLYMPUS_KEYWORD_EXPANSION_MODEL;
  try {
    const status = { incomplete: false };
    const words = await expandSourceIndexKeywords('meteorite scrivener', ['spa'], {}, { waitMs: 5_000, status });
    expect(JSON.stringify([...words])).toContain('meteorito');
    expect(status.incomplete).toBe(false);
    expect(ownerSignal).toBeUndefined(); // no give-up clock on the owner's model
    expect(builtInCalls).toBe(0);
    // Set up but down: the static list is used and the search says so; the built-in is not asked.
    chosen = 'unavailable';
    const down = { incomplete: false };
    await expandSourceIndexKeywords('pulsar bailiff', ['spa'], {}, { waitMs: 5_000, status: down });
    expect(down.incomplete).toBe(true);
    expect(builtInCalls).toBe(0);
    // No owner model at all: the built-in model does it.
    chosen = undefined;
    await expandSourceIndexKeywords('quasar magistrate', ['spa'], {}, { waitMs: 5_000 });
    expect(builtInCalls).toBe(1);
    // Explicit built_in opt-out skips the owner model.
    chosen = owner;
    process.env.OLYMPUS_KEYWORD_EXPANSION_MODEL = 'built_in';
    await expandSourceIndexKeywords('nebula constable', ['spa'], {}, { waitMs: 5_000 });
    expect(builtInCalls).toBe(2);
  } finally {
    delete process.env.OLYMPUS_KEYWORD_EXPANSION_MODEL;
    registerOwnerKeywordModel(undefined);
  }
});

test('stores with different language mixes share one translation call per question, and no give-up clock rides it', async () => {
  const asked: string[][] = [];
  let signal: unknown = 'unset';
  registerBuiltInPrivateModel({ available: () => true, model: { async complete(request) {
    signal = request.signal;
    asked.push((JSON.parse(request.prompt) as { languages: string[] }).languages);
    return { text: '{"spa":{"0":["cometa"]},"deu":{"0":["Komet"]}}', modelId: 'fixture' };
  } } });
  // The first question learns the install's languages store by store.
  await expandSourceIndexKeywords('comet ledger', ['spa'], {}, { waitMs: 5_000 });
  await expandSourceIndexKeywords('comet ledger', ['deu', 'spa'], {}, { waitMs: 5_000 });
  expect(asked).toEqual([['spa'], ['deu', 'spa']]);
  // From then on a question is one call, whichever store asks first.
  const [first, second] = await Promise.all([
    expandSourceIndexKeywords('nebula ledger', ['spa'], {}, { waitMs: 5_000 }),
    expandSourceIndexKeywords('nebula ledger', ['deu', 'spa'], {}, { waitMs: 5_000 }),
  ]);
  expect(asked).toHaveLength(3);
  expect(asked[2]).toEqual(['deu', 'spa']);
  // Each store keeps only its own languages' words.
  expect(JSON.stringify([...first])).not.toContain('komet');
  expect(JSON.stringify([...second])).toContain('komet');
  expect(signal).toBeUndefined();
});
