import { afterEach, describe, expect, test } from 'bun:test';
import type { RawItem, SourceConnector, SourceConnectorListPage } from '../src/core/contracts.ts';
import { buildEvidencePack, conversationWindowPerSide, CONVERSATION_WINDOW_ENV } from '../src/core/evidence-pack.ts';
import { buildSourceIndexCorpusRegistry } from '../src/core/source-index/corpus.ts';
import { CONNECTOR_STORE_CONVERSATION_INDEX_SQL } from '../src/workers/connector-store/local-index.ts';
import {
  LocalConnectorStore,
  createConnectorStoreContentProvider,
  createConnectorStoreCorpusAdapter,
  defineConnectorCorpus,
} from '../src/workers/connector-store/index.ts';

// Chats (frozen 1.5 item 9): an answer often spans several messages, and one
// found message reads out of context. A conversation hit brings the messages
// either side of it, each its own candidate.

const ACCOUNT = 'personal';
const CORPUS = 'secure_local.fake.chat';

function message(id: string, conversationId: string, minute: number, text: string): RawItem {
  return {
    identity: { family: 'chat', provider: 'whatsapp', accountScope: ACCOUNT, providerItemId: id, providerConversationId: conversationId, localItemId: `${ACCOUNT}:${id}`, sourceVersion: '1' },
    mimeType: 'text/plain',
    content: { kind: 'text', text },
    metadata: Object.freeze({ chat: conversationId, sender: 'Sam', sentAt: `2026-07-09T09:${String(minute).padStart(2, '0')}:00.000Z` }),
    fetchedAt: '2026-07-09T10:00:00Z',
  };
}

function connector(items: readonly RawItem[]): SourceConnector {
  return {
    id: 'fake-chat', family: 'chat',
    async authenticate() {},
    listItems(): AsyncIterable<SourceConnectorListPage> {
      return (async function* () { yield { items, done: true }; })();
    },
    async fetchItem(localItemId: string) { return items.find((item) => item.identity.localItemId === localItemId)!; },
    classificationSignals() { return {}; },
  };
}

async function chatStore() {
  const store = new LocalConnectorStore({ dbPath: ':memory:', corpusId: CORPUS, family: 'chat', trustDomain: 'secure_local' });
  await store.syncFromConnector(connector([
    message('m1', 'room', 1, 'Morning all.'),
    message('m2', 'room', 2, 'Did the consulate write back?'),
    message('m3', 'room', 3, 'Yes, the passport renewal appointment is booked.'),
    message('m4', 'room', 4, 'It is on Thursday at 10:30.'),
    message('m5', 'room', 5, 'Great, thanks.'),
    message('x1', 'other', 3, 'Unrelated chatter in another room.'),
  ]), { fetchContent: true });
  return store;
}

function indexed(store: LocalConnectorStore): LocalConnectorStore {
  (store as unknown as { db: { exec(sql: string): void } }).db.exec(CONNECTOR_STORE_CONVERSATION_INDEX_SQL);
  return store;
}

const saved = process.env[CONVERSATION_WINDOW_ENV];
afterEach(() => {
  if (saved === undefined) delete process.env[CONVERSATION_WINDOW_ENV]; else process.env[CONVERSATION_WINDOW_ENV] = saved;
});

describe('conversationNeighbours', () => {
  test('nothing without the conversation index, which no open creates', async () => {
    const store = await chatStore();
    expect(store.conversationNeighbours(`${ACCOUNT}:m3`, 2)).toEqual([]);
    store.close();
  });

  test('nearest first, alternating sides, same conversation only', async () => {
    const store = indexed(await chatStore());
    expect(store.conversationNeighbours(`${ACCOUNT}:m3`, 2).map((row) => row.sourceItem.providerItemId)).toEqual(['m2', 'm4', 'm1', 'm5']);
    expect(store.conversationNeighbours(`${ACCOUNT}:m1`, 1).map((row) => row.sourceItem.providerItemId)).toEqual(['m2']);
    expect(store.conversationNeighbours(`${ACCOUNT}:x1`, 2)).toEqual([]);
    expect(store.conversationNeighbours(`${ACCOUNT}:m3`, 0)).toEqual([]);
    store.close();
  });
});

describe('a pack with conversation windows', () => {
  async function pack() {
    const store = indexed(await chatStore());
    const result = await buildEvidencePack({
      question: 'When is the passport renewal appointment?',
      searchQuery: 'passport renewal',
      maxResults: 1,
      searchContext: { allowedTrustDomains: ['secure_local'] },
      registry: buildSourceIndexCorpusRegistry([defineConnectorCorpus({ corpusId: CORPUS, family: 'chat', trustDomain: 'secure_local' })]),
      adapters: { [CORPUS]: createConnectorStoreCorpusAdapter({ store }) },
      contentProviders: { [CORPUS]: createConnectorStoreContentProvider({ store }) },
    });
    store.close();
    return result.candidates.map((candidate) => candidate.provenance.sourceItem.providerItemId);
  }

  test('the hit brings its neighbours right after it, the answer\'s second half included', async () => {
    process.env[CONVERSATION_WINDOW_ENV] = '1';
    const ids = await pack();
    const at = ids.indexOf('m3');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(ids.slice(at + 1, at + 3).sort()).toEqual(['m2', 'm4']);
    expect(ids).not.toContain('x1');
  });

  test('off by default', async () => {
    delete process.env[CONVERSATION_WINDOW_ENV];
    expect(await pack()).not.toContain('m4');
  });

  test('the switch reads whole numbers 0 to 10 only', () => {
    expect(conversationWindowPerSide({})).toBe(0);
    expect(conversationWindowPerSide({ [CONVERSATION_WINDOW_ENV]: '2' })).toBe(2);
    expect(conversationWindowPerSide({ [CONVERSATION_WINDOW_ENV]: '11' })).toBe(0);
  });
});

describe('a window never raises the answer\'s tier', () => {
  test('a neighbour more restricted than its hit, or in another trust domain, stays out', async () => {
    process.env[CONVERSATION_WINDOW_ENV] = '2';
    const { buildSourceSensitivity } = await import('../src/core/source-index/types.ts');
    const corpus = 'internal.fake.chat';
    const item = (id: string) => ({ family: 'chat' as const, provider: 'fixture', accountScope: ACCOUNT, providerItemId: id, providerConversationId: 'room', localItemId: id });
    const hit = (id: string) => ({ sourceItem: item(id), provenance: { sourceItem: item(id), citation: { title: id } }, rawExposed: false as const });
    const tiers: Record<string, 'S2' | 'S3' | 'S4'> = { anchor: 'S3', lower: 'S2', higher: 'S4' };
    const result = await buildEvidencePack({
      question: 'What was agreed?',
      maxResults: 1,
      searchContext: { allowedTrustDomains: ['internal'] },
      registry: buildSourceIndexCorpusRegistry([defineConnectorCorpus({ corpusId: corpus, family: 'chat', trustDomain: 'internal' })]),
      adapters: { [corpus]: () => ({ hits: [hit('anchor')], latencyMs: 1, rawExposed: false as const }) },
      contentProviders: { [corpus]: {
        conversationNeighbours: () => [hit('higher'), hit('lower')],
        async fetchLocalContent(request) {
          const id = request.provenance.sourceItem.providerItemId;
          return { sensitivity: buildSourceSensitivity({ trustTier: tiers[id]!, trustDomain: 'internal' }), chunks: [`text of ${id}`] };
        },
      } },
    });
    expect(result.candidates.map((candidate) => candidate.provenance.sourceItem.providerItemId)).toEqual(['anchor', 'lower']);
  });
});

describe('conversation-scoped chat recency', () => {
  test('surfaces newest replies in a matched conversation even when another chat is newer globally', async () => {
    const store = new LocalConnectorStore({
      dbPath: ':memory:',
      corpusId: CORPUS,
      family: 'chat',
      trustDomain: 'secure_local',
    });
    const chatItems: RawItem[] = [
      // Conversation A: older hits mentioning "Solstice", followed by two newer voice-note replies that do not repeat "Solstice".
      message('a1', 'conv-a', 1, 'Solstice dinner planning starts here.'),
      message('a2', 'conv-a', 2, 'Solstice guest list question.'),
      message('a3', 'conv-a', 3, 'Solstice voice note asking about plans.'),
      message('a4', 'conv-a', 4, 'Voice reply: better to come nearer the nineteenth.'),
      message('a5', 'conv-a', 5, 'Follow-up voice note: staying at another place works great.'),
      // Conversation B: 10 newer messages that completely crowd out conv-a from global store recency (limit 8).
      ...Array.from({ length: 10 }, (_, idx) =>
        message(`b${idx + 1}`, 'conv-b', 10 + idx, `Unrelated gym chatter #${idx + 1}.`)),
    ];
    await store.syncFromConnector(connector(chatItems), { fetchContent: true });
    const adapter = createConnectorStoreCorpusAdapter({
      store,
      accountScope: ACCOUNT,
      localKeywordFallback: true,
    });
    const corpus = defineConnectorCorpus({ corpusId: CORPUS, family: 'chat', trustDomain: 'secure_local' });

    const response = await adapter({
      query: 'latest messages about Solstice',
      maxResults: 8,
      temporalIntent: true,
      recencyCount: 6,
      corpus,
      context: { allowedTrustDomains: ['secure_local'], allowedCorpusIds: [CORPUS] },
    });
    const hitIds = response.hits.map((hit) => hit.sourceItem.providerItemId);
    // Both follow-up voice-note replies in conv-a survive even though conv-b has 10 newer messages.
    expect(hitIds).toContain('a4');
    expect(hitIds).toContain('a5');

    // A generic store-wide query without a dominant conversation still pins the newest global message.
    const globalResponse = await adapter({
      query: 'unmatched generic ping',
      maxResults: 6,
      temporalIntent: true,
      corpus,
      context: { allowedTrustDomains: ['secure_local'], allowedCorpusIds: [CORPUS] },
    });
    expect(globalResponse.hits.map((hit) => hit.sourceItem.providerItemId)).toContain('b10');
    store.close();
  });
});
