// The retrieval relevance floor, and ranking within it.
//
// 2026-10-02 live smoke over ChatGPT: every question reported a Private match
// (12 items), so every reply got the private panel and the panel answered
// "these private items do not answer this question"; and a Personal search
// for "What do I have about integral theory?" returned seven diet and
// Ayurveda PDFs (full passages) above every file named for the topic. Three
// generic causes, pinned here on synthetic fixtures:
//
// 1. Request scaffolding ("what do I have about", "files", "show") was
//    searched as topic words, so every readable document matched every
//    question on "do", "have" and "about".
// 2. The built-in embedding model had no calibrated relevance bar, so its
//    nearest neighbours (everything with text) counted as matches.
// 3. Within a corpus, any readable match outranked any name match, however
//    little of the question it matched.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import type { RawItem, SourceConnector, SourceConnectorListPage } from '../src/core/contracts.ts';
import { clipChunksToUtf8Bytes } from '../src/core/evidence-pack.ts';
import { buildSourceIndexCorpusRegistry, defineSourceIndexCorpus } from '../src/core/source-index/corpus.ts';
import { sourceIndexFtsTerms } from '../src/core/source-index/fts.ts';
import {
  LocalConnectorStore,
  createConnectorStoreContentProvider,
  createConnectorStoreCorpusAdapter,
  defineConnectorCorpus,
} from '../src/workers/connector-store/index.ts';
import { ARCTIC_EMBED_M_V1_5 } from '../src/workers/source-index/built-in-embedding/manifest.ts';
import { searchPrivateEvidence, type AnalystAnswerLanes } from '../src/workers/source-index/analyst-answer.ts';
import type { SourceEmbeddingInput, SourceEmbeddingProvider } from '../src/workers/source-index/embeddings.ts';

const ACCOUNT = 'personal';

interface FixtureItem {
  id: string;
  name: string;
  text?: string;
}

// Readable guides that say the scaffolding words, and common words, but are
// about something else.
const GUIDES: FixtureItem[] = Array.from({ length: 7 }, (_, index) => ({
  id: `guide-${index}`,
  name: `diet-guide-${index}.pdf`,
  text: `What do I have to know about this plan? Do what works for you, and have 3 meals at a steady level. `
    + `Rest well; blood sugar and work stress matter. Study the list ${index}.`,
}));

const NAMES: FixtureItem[] = [
  { id: 'name-theory', name: 'A theory of everything an integral vision.djvu' },
  { id: 'name-psych', name: 'Ken Wilber Integral Psychology.epub' },
  { id: 'name-syc', name: 'Sycophancy in GPT-4o What Happened.md' },
];

// Many items say "AI"; one name is the only one that says "sycophancy".
const AI_NOTES: FixtureItem[] = Array.from({ length: 12 }, (_, index) => ({
  id: `ai-${index}`,
  name: `ai-note-${index}.md`,
  text: `Notes on AI tools, number ${index}.`,
}));

const PARTIAL_PSYCH: FixtureItem = {
  id: 'partial-psych',
  name: 'seminar-reader.pdf',
  text: 'Ken Wilber frames an integral view of development in this reader.',
};

const OMEGA: FixtureItem = { id: 'omega', name: '2025-01-27 Omega 3 index test.pdf', text: 'Omega-3 index 6.1 percent.' };

describe('query terms', () => {
  test('request scaffolding and item-kind words are not searched; topic words are', () => {
    expect(sourceIndexFtsTerms('What do I have about integral theory?')).toEqual(['integral', 'theory']);
    expect(sourceIndexFtsTerms('What ayurveda files do I have?')).toEqual(['ayurveda']);
    expect(sourceIndexFtsTerms('What did I save about AI sycophancy?')).toEqual(['ai', 'sycophancy']);
    expect(sourceIndexFtsTerms('Show me the papers on theories of consciousness')).toEqual(['theories', 'consciousness']);
    // Words that are also subjects stay searchable.
    expect(sourceIndexFtsTerms('What does my will say about the house in May?')).toEqual(['will', 'house', 'may']);
  });
});

describe('keyword lane: the floor and the order within it', () => {
  test('a topic question returns the files named for it, not every readable file', async () => {
    await withStore([...GUIDES, ...NAMES, ...AI_NOTES], async (store) => {
      for (const retrievalMode of ['keyword', 'hybrid'] as const) {
        const ids = hitIds(await search(store, 'What do I have about integral theory?', { retrievalMode, maxResults: 8 }));
        expect({ retrievalMode, ids }).toEqual({ retrievalMode, ids: ['name-theory'] });
      }
    });
  });

  test('a name matching the whole question outranks a readable item matching part of it', async () => {
    await withStore([...GUIDES, ...NAMES, PARTIAL_PSYCH], async (store) => {
      // Four concepts: the name has all four, the reader three (Ken, Wilber,
      // integral). Both clear the floor; the whole match leads.
      const ids = hitIds(await search(store, 'Ken Wilber integral psychology', { retrievalMode: 'keyword', maxResults: 5 }));
      expect(ids.slice(0, 2)).toEqual(['name-psych', 'partial-psych']);
    });
  });

  test('a rare word carries a question on its own; two common words of it do not', async () => {
    await withStore([...GUIDES, ...NAMES, ...AI_NOTES, OMEGA], async (store) => {
      // "sycophancy" is in one item, "AI" in many: the rare word's file is found.
      const syc = hitIds(await search(store, 'What did I save about AI sycophancy?', { retrievalMode: 'keyword', maxResults: 5 }));
      expect(syc).toEqual(['name-syc']);
      // "3" and "level" are in every guide; only the item that also says "omega" matches.
      const omega = hitIds(await search(store, 'What is my omega-3 level?', { retrievalMode: 'keyword', maxResults: 5 }));
      expect(omega).toEqual(['omega']);
    });
  });

  test('two common words of a four-concept question are not a match', async () => {
    await withStore([...GUIDES, OMEGA], async (store) => {
      // The guides say "blood" and "work", never "June" or "2026".
      const ids = hitIds(await search(store, 'What did my June 2026 blood work show?', { retrievalMode: 'keyword', maxResults: 5 }));
      expect(ids).toEqual([]);
    });
  });
});

describe('vector lane: the built-in model\'s calibrated bar', () => {
  test('a neighbour below 0.40 is no evidence and no match; one at or above it is', async () => {
    await withStore(GUIDES, async (store) => {
      const provider = builtInLikeProvider();
      await store.embedChunks({ provider });
      // No keyword match ("zzq" is nowhere): only the vector lane can match.
      const below = await search(store, 'zzq below', { retrievalMode: 'hybrid', maxResults: 5, provider });
      expect(hitIds(below)).toEqual([]);
      expect(below.matchCount?.matchedItems ?? 0).toBe(0);
      const above = await search(store, 'zzq above', { retrievalMode: 'hybrid', maxResults: 5, provider });
      expect(hitIds(above)).toEqual(GUIDES.map((guide) => guide.id).slice(0, 5));
      expect(above.matchCount?.matchedItems).toBe(GUIDES.length);
    });
  });
});

describe('the private match floor', () => {
  test('an off-topic question matches no Private item; an on-topic one does', async () => {
    const report: FixtureItem = {
      id: 'report',
      name: '2026-06-29 blood work 1.pdf',
      text: 'Collected June 2026. Ferritin 84 ng/mL. I do have to repeat this about every year.',
    };
    await withStore([report], async (store) => {
      const provider = builtInLikeProvider();
      await store.embedChunks({ provider });
      const lanes = privateLanes(store, provider);
      for (const question of ['What do I have about integral theory?', 'What ayurveda files do I have?', 'What do I have about Whole30?']) {
        const found = await searchPrivateEvidence({ lanes, question });
        expect({ question, matched: found.matched }).toEqual({ question, matched: 0 });
      }
      const blood = await searchPrivateEvidence({ lanes, question: 'What did my June 2026 blood work show?' });
      expect(blood.matched).toBe(1);
      // A paraphrase with no shared word matches through the vector lane, above the bar.
      const paraphrase = await searchPrivateEvidence({ lanes, question: 'zzq above' });
      expect(paraphrase.matched).toBe(1);
    }, 'secure_local');
  });

  // 2026-10-10: ChatGPT asked the panel "Letter of Intent notary". The owner's
  // letter of intent is in Spanish, under an acronym name: no keyword reaches
  // it, and every vector row sat just under the bar, so the panel read four
  // other files and said there was no letter of intent. Its nearest neighbours
  // now join the panel's evidence after the matches, without being counted.
  test('a question that matched also gets its nearest neighbours below the bar, uncounted', async () => {
    const mandate: FixtureItem = {
      id: 'mandate',
      name: 'sale-mandate.pdf',
      text: 'The notary is chosen by the buyer. Fees below the agreed rate.',
    };
    const letter: FixtureItem = {
      id: 'letter',
      name: 'LOI_house_16-12-2025.pdf',
      text: 'Carta de intención. La escritura pública se firmará ante el notario que designe la parte compradora.',
    };
    await withStore([mandate, letter], async (store) => {
      const provider = builtInLikeProvider();
      await store.embedChunks({ provider });
      // The vector lane alone: every item, at 0.39 (under the 0.40 bar), and no match.
      const adapter = createConnectorStoreCorpusAdapter({ store, embeddingProvider: provider, retrievalMode: 'hybrid' });
      const near = await adapter.semanticNeighbours!({
        query: 'zzq below',
        maxResults: 5,
        corpus: { corpusId: store.corpusId, family: 'file', trustDomain: 'secure_local' },
        context: { allowedTrustDomains: ['secure_local'] },
      } as never);
      expect(hitIds(near).sort()).toEqual(['letter', 'mandate']);
      expect(near.matchCount?.matchedItems).toBe(0);
      // The search itself carries the same below-bar rows, so a reranked pool
      // needs no second vector scan.
      const searched = await adapter({
        query: 'zzq below',
        maxResults: 5,
        corpus: { corpusId: store.corpusId, family: 'file', trustDomain: 'secure_local' },
        context: { allowedTrustDomains: ['secure_local'] },
      } as never);
      expect(hitIds({ hits: searched.semanticNeighbourHits ?? [] }).sort()).toEqual(['letter', 'mandate']);

      const lanes = privateLanes(store, provider);
      // "notary" and "below" are only in the mandate: one match, and the
      // letter follows it as a neighbour.
      const found = await searchPrivateEvidence({ lanes, question: 'notary below' });
      expect(found.matched).toBe(1);
      expect(found.candidates.map((candidate) => candidate.provenance.sourceItem.providerItemId)).toEqual(['mandate', 'letter']);
      expect(found.candidates[1]!.chunks.join(' ')).toContain('escritura pública');
      expect(found.candidates.map((candidate) => candidate.neighbour)).toEqual([undefined, true]);
      // Nothing matched: no neighbours either, so no panel.
      const offTopic = await searchPrivateEvidence({ lanes, question: 'zzq below' });
      expect(offTopic).toEqual({ matched: 0, candidates: [] });
    }, 'secure_local');
  });

  test('neighbours are at most as many as the panel reads', async () => {
    const mandate: FixtureItem = { id: 'mandate', name: 'sale-mandate.pdf', text: 'The notary is chosen by the buyer. Fees below the agreed rate.' };
    const others: FixtureItem[] = Array.from({ length: 7 }, (_, index) => ({
      id: `other-${index}`,
      name: `carta-${index}.pdf`,
      text: `Carta número ${index}.`,
    }));
    await withStore([mandate, ...others], async (store) => {
      const provider = builtInLikeProvider();
      await store.embedChunks({ provider });
      const found = await searchPrivateEvidence({ lanes: privateLanes(store, provider), question: 'notary below' });
      expect(found.matched).toBe(1);
      expect(found.candidates.filter((candidate) => candidate.neighbour)).toHaveLength(4);
    }, 'secure_local');
  });

  test('recency-capable Private chat and email stores do not fabricate Private matches on unrelated temporal questions', async () => {
    const chatStore = new LocalConnectorStore({
      dbPath: ':memory:',
      corpusId: 'secure_local.whatsapp.messages',
      family: 'chat',
      trustDomain: 'secure_local',
    });
    const emailStore = new LocalConnectorStore({
      dbPath: ':memory:',
      corpusId: 'secure_local.email.private',
      family: 'email',
      trustDomain: 'secure_local',
    });
    try {
      await chatStore.syncFromConnector({
        id: 'wa-test',
        family: 'chat',
        async authenticate() {},
        async *listItems() {
          yield {
            done: true,
            items: [{
              identity: {
                family: 'chat',
                provider: 'whatsapp',
                accountScope: 'personal',
                providerConversationId: 'aleix@s.whatsapp.net',
                providerItemId: 'wa-1',
                localItemId: 'whatsapp:personal:aleix@s.whatsapp.net:wa-1',
                sourceVersion: 'v1',
              },
              mimeType: 'text/plain',
              content: { kind: 'text', text: 'Bon dia, quedem dimarts per dinar.' },
              metadata: { chat: 'Aleix', sender: 'Aleix', authoredAt: '2026-12-03T12:00:00Z' },
              fetchedAt: '2026-12-03T12:00:01Z',
            }],
          };
        },
        async fetchItem() { throw new Error('unused'); },
        classificationSignals: () => ({}),
      }, {
        placement: { trustTier: 'S4', trustDomain: 'secure_local' },
        fetchContent: true,
      });
      await emailStore.syncFromConnector({
        id: 'mail-test',
        family: 'email',
        async authenticate() {},
        async *listItems() {
          yield {
            done: true,
            items: [{
              identity: {
                family: 'email',
                provider: 'gmail',
                accountScope: 'personal',
                providerItemId: 'mail-1',
                localItemId: 'gmail:personal:mail-1',
                sourceVersion: 'v1',
              },
              mimeType: 'text/plain',
              content: { kind: 'text', text: 'Your clinic appointment is confirmed for Thursday.' },
              metadata: { title: 'Clinic confirmation', from: 'clinic@example.test', authoredAt: '2026-12-03T11:00:00Z' },
              fetchedAt: '2026-12-03T11:00:01Z',
            }],
          };
        },
        async fetchItem() { throw new Error('unused'); },
        classificationSignals: () => ({}),
      }, {
        placement: { trustTier: 'S4', trustDomain: 'secure_local' },
        fetchContent: true,
      });

      const provider = builtInLikeProvider();
      await chatStore.embedChunks({ provider });
      await emailStore.embedChunks({ provider });

      const chatCorpus = defineSourceIndexCorpus({ corpusId: chatStore.corpusId, family: 'chat', trustDomain: 'secure_local' });
      const emailCorpus = defineSourceIndexCorpus({ corpusId: emailStore.corpusId, family: 'email', trustDomain: 'secure_local' });
      const lanes = (): AnalystAnswerLanes => ({
        registry: buildSourceIndexCorpusRegistry([chatCorpus, emailCorpus]),
        adapters: {
          [chatStore.corpusId]: createConnectorStoreCorpusAdapter({ store: chatStore, embeddingProvider: provider, retrievalMode: 'hybrid', localKeywordFallback: 'private_search' }),
          [emailStore.corpusId]: createConnectorStoreCorpusAdapter({ store: emailStore, embeddingProvider: provider, retrievalMode: 'hybrid', localKeywordFallback: 'private_search' }),
        },
        contentProviders: {
          [chatStore.corpusId]: createConnectorStoreContentProvider({ store: chatStore }),
          [emailStore.corpusId]: createConnectorStoreContentProvider({ store: emailStore }),
        },
      });

      // Temporal question about an unrelated source must NOT trigger Private recency hits.
      const unrelated = await searchPrivateEvidence({
        lanes,
        question: 'Can you look through my last few days of X bookmarks about AI?',
      });
      expect(unrelated).toEqual({ matched: 0, candidates: [] });

      // A genuine Private match still works as expected.
      const matching = await searchPrivateEvidence({
        lanes,
        question: 'Aleix dinar',
      });
      expect(matching.matched).toBe(1);
    } finally {
      chatStore.close();
      emailStore.close();
    }
  });
});

describe('similarity inside a long item with word hits', () => {
  // Six exact store windows. Word density favours 1 then 2; similarity
  // favours 4, whose paraphrase has no query word. Chunk 0 is the anchor.
  const openings = ['Opening', 'Dense', 'Runner', 'Lesser', 'Paraphrase', 'Closing'];
  const wordHits = [1, 4, 3, 2, 0, 0];
  const chunks = openings.map((opening, index) =>
    `${opening}. ${'coverage '.repeat(wordHits[index]!)}`.padEnd(4_000, '.'));
  const item: FixtureItem = { id: 'policy', name: 'handbook.pdf', text: chunks.join('') };

  async function read(options: { similarIndex?: number; anchorChunkIndex?: number; maxPassages?: number }) {
    let result: ReturnType<Store['localContent']>;
    await withStore([item], async (store) => {
      const provider = chunkCosineProvider(Object.fromEntries(openings.map((opening, index) =>
        [`${opening}.`, index === options.similarIndex ? 0.95 : 0.4])));
      if (options.similarIndex !== undefined) await store.embedChunks({ provider });
      const focus = {
        query: 'coverage',
        ...(options.anchorChunkIndex !== undefined ? { anchorChunkIndex: options.anchorChunkIndex } : {}),
        anchorLane: 'keyword' as const,
        ...(options.maxPassages !== undefined ? { maxPassages: options.maxPassages } : {}),
      };
      // No vectors in the store must work both with a query vector and with
      // no embedding lane at all, returning exactly the same stored bytes.
      if (options.similarIndex === undefined) {
        const withoutVector = store.localContent(`${ACCOUNT}:policy`, 12_000, focus);
        expect(withoutVector?.chunks).toEqual([chunks[0]!, chunks[1]!, chunks[2]!]);
      }
      result = store.localContent(`${ACCOUNT}:policy`, 12_000, {
        ...focus,
        queryVector: [1, 0],
        queryVectorModelId: provider.modelId,
      });
    });
    return result!;
  }

  test('keeps the anchor, the most similar chunk and the densest chunk, the most similar first', async () => {
    const content = await read({ similarIndex: 4, anchorChunkIndex: 0 });
    expect(content.chunks).toEqual([chunks[4]!, chunks[0]!, chunks[1]!]);
    expect(content.truncated).toBe(true);
  });

  test('without stored vectors returns exactly the existing word-only passages', async () => {
    const content = await read({ anchorChunkIndex: 0 });
    expect(content.chunks).toEqual([chunks[0]!, chunks[1]!, chunks[2]!]);
  });

  test('when similarity picks the anchor, word density fills the remaining seats without duplicates', async () => {
    const content = await read({ similarIndex: 0, anchorChunkIndex: 0 });
    expect(content.chunks).toEqual([chunks[0]!, chunks[1]!, chunks[2]!]);
  });

  test('a one-passage limit keeps the anchor', async () => {
    const content = await read({ similarIndex: 4, anchorChunkIndex: 0, maxPassages: 1 });
    expect(content.chunks).toEqual([chunks[0]!]);
  });

  test('a one-passage limit with no anchor keeps the most similar chunk', async () => {
    const content = await read({ similarIndex: 4, maxPassages: 1 });
    expect(content.chunks).toEqual([chunks[4]!]);
  });

  test('when similarity picks the densest chunk it is included only once', async () => {
    const content = await read({ similarIndex: 1, anchorChunkIndex: 0 });
    expect(content.chunks).toEqual([chunks[1]!, chunks[0]!, chunks[2]!]);
  });

  test('a fit with room for two passages keeps the best one when it sits third in the document', async () => {
    // Three picks: the anchor (0), the densest (1) and the most similar (4),
    // which answers. A later cut by position with room for about two
    // passages must still hold it.
    const answer = 'Diabetes care is covered at the full rate.';
    const texts = [...chunks];
    texts[4] = `Paraphrase. ${answer}`.padEnd(4_000, '.');
    let content: ReturnType<Store['localContent']>;
    await withStore([{ ...item, text: texts.join('') }], async (store) => {
      const provider = chunkCosineProvider(Object.fromEntries(openings.map((opening, index) =>
        [`${opening}.`, index === 4 ? 0.95 : 0.4])));
      await store.embedChunks({ provider });
      content = store.localContent(`${ACCOUNT}:policy`, 3_000, {
        query: 'coverage', anchorChunkIndex: 0, anchorLane: 'keyword',
        queryVector: [1, 0], queryVectorModelId: provider.modelId,
      });
    });
    const twoPassages = content!.chunks.slice(0, 2).reduce((sum, chunk) => sum + chunk.length, 0);
    expect(content!.chunks).toHaveLength(3);
    expect(clipChunksToUtf8Bytes(content!.chunks, twoPassages).join('')).toContain(answer);
  });

  test('picks after the best follow similarity, so a tight cut keeps the second most similar next', async () => {
    // Anchor 0, densest 1, and 4 then 2 by similarity: 2 is only the third word pick.
    let content: ReturnType<Store['localContent']>;
    await withStore([item], async (store) => {
      const provider = chunkCosineProvider({ 'Opening.': 0.5, 'Dense.': 0.3, 'Runner.': 0.8, 'Lesser.': 0.2, 'Paraphrase.': 0.95, 'Closing.': 0.1 });
      await store.embedChunks({ provider });
      content = store.localContent(`${ACCOUNT}:policy`, 12_000, {
        query: 'coverage', anchorChunkIndex: 0, anchorLane: 'keyword', maxPassages: 4,
        queryVector: [1, 0], queryVectorModelId: provider.modelId,
      });
    });
    expect(content!.chunks.map((chunk) => chunk.split('.')[0])).toEqual(['Paraphrase', 'Runner', 'Opening', 'Dense']);
  });

  test('a one-character budget returns at most one character', async () => {
    let content: ReturnType<Store['localContent']>;
    await withStore([item], async (store) => {
      const provider = chunkCosineProvider(Object.fromEntries(openings.map((opening, index) =>
        [`${opening}.`, index === 4 ? 0.95 : 0.4])));
      await store.embedChunks({ provider });
      content = store.localContent(`${ACCOUNT}:policy`, 1, {
        query: 'coverage', anchorChunkIndex: 0, anchorLane: 'keyword',
        queryVector: [1, 0], queryVectorModelId: provider.modelId,
      });
    });
    expect(content!.chunks.join('').length).toBeLessThanOrEqual(1);
    expect(content!.truncated).toBe(true);
  });

  test('duplicate word chunks are read once and the rest follow the similar pick by priority', async () => {
    // Chunks 0 and 1 carry the same text; the store's reader keeps one copy,
    // and each passage stays mapped to its own chunk.
    const twin = chunks[1]!;
    const texts = [twin, twin, chunks[2]!, chunks[3]!, chunks[4]!, `Closing. ${'coverage '.repeat(5)}`.padEnd(4_000, '.')];
    let content: ReturnType<Store['localContent']>;
    await withStore([{ ...item, text: texts.join('') }], async (store) => {
      const provider = chunkCosineProvider({ 'Dense.': 0.4, 'Runner.': 0.95, 'Lesser.': 0.4, 'Paraphrase.': 0.4, 'Closing.': 0.4 });
      await store.embedChunks({ provider });
      content = store.localContent(`${ACCOUNT}:policy`, 12_000, {
        query: 'coverage', maxPassages: 4,
        queryVector: [1, 0], queryVectorModelId: provider.modelId,
      });
    });
    expect(content!.chunks.map((chunk) => chunk.split('.')[0])).toEqual(['Runner', 'Closing', 'Dense']);
  });

  test('at a candidate-sized budget the most similar chunk is read for half of it, not a third', async () => {
    // The paraphrase answers past its first thousand characters. Three equal
    // shares of 3,000 cut it at about 1,000; similarity's own vote reads it
    // for 1,500, and the word picks share the other half.
    const answer = 'Diabetes care is covered at the full rate.';
    const answering = chunks.slice(0, 4).join('')
      + `Paraphrase. ${'.'.repeat(1_300)} ${answer}`.padEnd(4_000, '.')
      + chunks[5]!;
    let content: ReturnType<Store['localContent']>;
    await withStore([{ ...item, text: answering }], async (store) => {
      const provider = chunkCosineProvider(Object.fromEntries(openings.map((opening, index) =>
        [`${opening}.`, index === 4 ? 0.95 : 0.4])));
      await store.embedChunks({ provider });
      content = store.localContent(`${ACCOUNT}:policy`, 3_000, {
        query: 'coverage', anchorChunkIndex: 0, anchorLane: 'keyword',
        queryVector: [1, 0], queryVectorModelId: provider.modelId,
      });
    });
    expect(content!.chunks).toHaveLength(3);
    expect(content!.chunks[0]).toContain(answer);
    expect(content!.chunks.join('').length).toBeLessThanOrEqual(3_000);
  });
});

describe('passages of a document in another language', () => {
  // 2026-10-10 live: the panel read the owner's Spanish letter of intent for
  // "what does it say about the notary", but only its opening: no English
  // query term is in the Spanish text, so the embedding alone ranked the
  // chunks, and the opening (0.740) took the whole budget from the deed and
  // expenses clause (0.732). Near-tied chunks now share the budget.
  // Stored chunks are 4,000-character windows: one section per chunk.
  const section = (text: string) => text.repeat(Math.ceil(4_000 / text.length)).slice(0, 4_000);
  const opening = section('Carta de intención. El comprador ofrece el precio indicado y entrega las arras. ');
  const deed = section('La escritura pública se firmará ante notario. Los gastos e impuestos según ley. ');
  const closing = 'Firmas. Fecha y lugar de la firma de este documento.';
  const letter: FixtureItem = { id: 'letter', name: 'LOI_house_16-12-2025.pdf', text: `${opening}${deed}${closing}` };

  async function passage(deedCosine: number): Promise<string> {
    let text = '';
    await withStore([letter], async (store) => {
      const provider = chunkCosineProvider({ 'Carta de intención': 0.74, 'La escritura pública': deedCosine, Firmas: 0.6 });
      await store.embedChunks({ provider });
      const content = await createConnectorStoreContentProvider({ store, embeddingProvider: provider }).fetchLocalContent({
        provenance: { sourceItem: { localItemId: `${ACCOUNT}:letter` } } as never,
        trustDomain: 'secure_local',
        maxChars: 1_600,
        query: 'What does my letter of intent say about the notary?',
      });
      text = (content?.chunks ?? []).join('');
    }, 'secure_local');
    return text;
  }

  test('a near-tie shares the budget: the deed clause is read beside the opening', async () => {
    const text = await passage(0.732);
    expect(text).toContain('Carta de intención');
    expect(text).toContain('La escritura pública se firmará ante notario');
    expect(text.length).toBeLessThanOrEqual(1_600);
  });

  test('a clear leader still takes the budget', async () => {
    const text = await passage(0.65);
    expect(text).toContain('Carta de intención');
    expect(text).not.toContain('escritura');
  });
});

// A stand-in with the Arctic built-in model's identity (so its calibrated bar
// applies). Every document sits on one axis; a query lands at a set cosine
// to it: "below" at 0.39, "above" at 0.41, anything else at 0.30.
function builtInLikeProvider(): SourceEmbeddingProvider {
  const at = (cosine: number) => [cosine, Math.sqrt(1 - cosine * cosine)];
  return {
    provider: 'built-in',
    modelId: ARCTIC_EMBED_M_V1_5.modelId,
    dimension: 2,
    configHash: 'relevance-floor-fixture',
    epochId: `local:built-in:${ARCTIC_EMBED_M_V1_5.modelId}:2`,
    backend: 'local',
    async embed(inputs: SourceEmbeddingInput[], options): Promise<number[][]> {
      return inputs.map((input) => {
        if (options.taskType !== 'RETRIEVAL_QUERY') return [1, 0];
        if (input.text.includes('below')) return at(0.39);
        if (input.text.includes('above')) return at(0.41);
        return at(0.3);
      });
    },
  };
}

type Store = LocalConnectorStore;

async function withStore(
  items: readonly FixtureItem[],
  run: (store: Store) => Promise<void>,
  trustDomain: 'internal' | 'secure_local' = 'internal',
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'olympus-relevance-floor-'));
  const store = new LocalConnectorStore({
    dbPath: join(dir, 'files.sqlite'),
    corpusId: `${trustDomain}.fixture.files`,
    family: 'file',
    trustDomain,
  });
  try {
    await store.syncFromConnector(fixtureConnector(items), { fetchContent: true });
    await run(store);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function privateLanes(store: Store, provider: SourceEmbeddingProvider): () => AnalystAnswerLanes {
  return () => ({
    registry: buildSourceIndexCorpusRegistry([
      defineConnectorCorpus({ corpusId: store.corpusId, family: 'file', trustDomain: 'secure_local' }),
    ]),
    adapters: { [store.corpusId]: createConnectorStoreCorpusAdapter({ store, embeddingProvider: provider, retrievalMode: 'hybrid' }) },
    contentProviders: { [store.corpusId]: createConnectorStoreContentProvider({ store }) },
  }) as unknown as AnalystAnswerLanes;
}

function fixtureConnector(items: readonly FixtureItem[]): SourceConnector {
  const rawItems = items.map((item): RawItem => ({
    identity: {
      family: 'file',
      provider: 'fixture',
      accountScope: ACCOUNT,
      providerItemId: item.id,
      providerFileId: item.id,
      localItemId: `${ACCOUNT}:${item.id}`,
      sourceVersion: `${item.id}:v1`,
    },
    mimeType: item.text === undefined ? 'application/octet-stream' : 'application/pdf',
    content: item.text === undefined ? { kind: 'metadata_only' } : { kind: 'text', text: item.text },
    metadata: Object.freeze({
      name: item.name,
      locatorUri: `/files/${item.name}`,
      pathDisplay: `/files/${item.name}`,
      updatedAt: '2026-10-02T10:00:00.000Z',
    }),
    fetchedAt: '2026-10-02T10:00:00.000Z',
  }));
  const byId = new Map(rawItems.map((item) => [item.identity.localItemId, item]));
  return {
    id: 'relevance-floor-fixture',
    family: 'file',
    async authenticate(): Promise<void> {},
    listItems(): AsyncIterable<SourceConnectorListPage> {
      return (async function* (): AsyncGenerator<SourceConnectorListPage> {
        yield { items: rawItems, done: true };
      })();
    },
    async fetchItem(localItemId: string): Promise<RawItem> {
      const item = byId.get(localItemId);
      if (!item) throw new Error(`missing fixture ${localItemId}`);
      return item;
    },
    classificationSignals() {
      return {};
    },
  };
}

async function search(
  store: Store,
  query: string,
  options: { retrievalMode: 'keyword' | 'hybrid'; maxResults: number; provider?: SourceEmbeddingProvider },
) {
  const adapter = createConnectorStoreCorpusAdapter({
    store,
    retrievalMode: options.retrievalMode,
    ...(options.provider ? { embeddingProvider: options.provider } : {}),
  });
  return adapter({
    query,
    maxResults: options.maxResults,
    corpus: defineConnectorCorpus({ corpusId: store.corpusId, family: store.family, trustDomain: store.trustDomain }),
    context: { allowedTrustDomains: [store.trustDomain] },
  });
}

function hitIds(response: { hits: ReadonlyArray<{ sourceItem: { providerItemId: string } }> }): string[] {
  return response.hits.map((hit) => hit.sourceItem.providerItemId);
}

// A stand-in with the Arctic built-in model's identity whose stored chunks
// sit at a set cosine to every query, by the words each chunk starts with.
function chunkCosineProvider(cosineByOpening: Record<string, number>): SourceEmbeddingProvider {
  const at = (cosine: number) => [cosine, Math.sqrt(1 - cosine * cosine)];
  return {
    ...builtInLikeProvider(),
    async embed(inputs: SourceEmbeddingInput[], options): Promise<number[][]> {
      return inputs.map((input) => {
        if (options.taskType === 'RETRIEVAL_QUERY') return [1, 0];
        const opening = Object.keys(cosineByOpening).find((words) => input.text.includes(words));
        return at(opening ? cosineByOpening[opening]! : 0.3);
      });
    },
  };
}
