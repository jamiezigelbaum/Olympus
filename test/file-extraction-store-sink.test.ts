// The extraction factory's store sink: extracted text becoming an enrichment
// of an item the shared connector store already holds.
//
// The parity of the sink's expectation with the store's own derivation is
// proved in file-extraction-store-sink-parity.test.ts. What this file covers is
// the sink's behaviour around that write: truthful counts, categorical skips
// instead of thrown errors, refusal of items the store may not hold text for,
// and — the trap that is easiest to miss — that the write ENRICHES the row
// rather than replacing it.

import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  RawItem,
  SourceConnector,
  SourceConnectorListOptions,
  SourceConnectorListPage,
} from '../src/core/contracts.ts';
import {
  buildSourceSensitivity,
  type SourceSensitivity,
  type SourceTrustDomain,
  type SourceTrustTier,
} from '../src/core/source-index/types.ts';
import {
  LocalConnectorStore,
  connectorStoreChunkText,
  connectorStoreHashString,
  CONNECTOR_STORE_DEFAULT_MAX_CHUNK_CHARS,
} from '../src/workers/connector-store/index.ts';
import { defaultDropboxIngestionPolicy } from '../src/core/source-ingestion-policy.ts';
import { SOURCE_INGESTION_EXCLUSIONS_PATH_ENV } from '../src/core/source-ingestion-exclusions.ts';
import { dropboxCanonicalIngestionMatcher } from '../src/workers/dropbox-files/connector-store.ts';
import {
  EXTRACTION_SINK_SKIPPED_CLAIM_SUPERSEDED,
  EXTRACTION_SINK_SKIPPED_IDENTITY_AMBIGUOUS,
  EXTRACTION_SINK_SKIPPED_ITEM_MISSING,
  EXTRACTION_SINK_SKIPPED_METADATA_ONLY,
  EXTRACTION_SINK_SKIPPED_NOT_ELIGIBLE,
  EXTRACTION_SINK_SKIPPED_OWNED_ELSEWHERE,
  EXTRACTION_SINK_SKIPPED_SECRETS,
  EXTRACTION_SINK_SKIPPED_SOURCE_VERSION_STALE,
  createConnectorStoreExtractionSink,
  planExtractionSinkWrite,
} from '../src/workers/file-extraction/store-sink.ts';
import type { ExtractionItemRef, ExtractionSinkRequest } from '../src/workers/file-extraction/types.ts';

const CORPUS_ID = 'secure_local.fake.files';
const PROVIDER = 'fake';
const ACCOUNT = 'personal';
const ITEM_ID = 'item-1';
const SYNC_CONNECTOR_ID = 'extraction-factory-pass';
const OWNER_CONNECTOR_ID = 'family-connector';
const PROVIDER_DIGEST = 'provider-byte-digest-0001';

const SEEDED_TITLE = 'Quarterly Report.pdf';
const SEEDED_LOCATOR = '/Files/Quarterly Report.pdf';
const SEEDED_AUTHORED_AT = '2026-01-02T03:04:05.000Z';
const SEEDED_UPDATED_AT = '2026-02-03T04:05:06.000Z';
const SEEDED_SOURCE_VERSION = 'rev-7';

function seededItem(): RawItem {
  return {
    identity: {
      family: 'file',
      provider: PROVIDER,
      accountScope: ACCOUNT,
      providerItemId: ITEM_ID,
      localItemId: `local:${ITEM_ID}`,
      sourceVersion: SEEDED_SOURCE_VERSION,
    },
    mimeType: 'application/pdf',
    content: { kind: 'metadata_only' },
    metadata: {
      name: SEEDED_TITLE,
      pathDisplay: SEEDED_LOCATOR,
      contentHash: PROVIDER_DIGEST,
      authoredAt: SEEDED_AUTHORED_AT,
      updatedAt: SEEDED_UPDATED_AT,
    },
    fetchedAt: '2026-07-28T00:00:00.000Z',
  };
}

function createConnector(
  items: readonly RawItem[],
  sensitivity: SourceSensitivity,
): SourceConnector {
  return {
    id: 'fake-metadata-sync',
    family: 'file',
    async authenticate() {},
    async *listItems(_options?: SourceConnectorListOptions): AsyncIterable<SourceConnectorListPage> {
      yield { items, done: true };
    },
    async fetchItem(localItemId: string): Promise<RawItem> {
      const found = items.find((item) => item.identity.localItemId === localItemId);
      if (!found) throw new Error(`no such item: ${localItemId}`);
      return found;
    },
    classificationSignals: () => ({}),
  };
}

async function seededStore(options: {
  trustDomain?: SourceTrustDomain;
  trustTier?: SourceTrustTier;
  items?: readonly RawItem[];
} = {}): Promise<LocalConnectorStore> {
  const trustDomain = options.trustDomain ?? 'secure_local';
  const store = new LocalConnectorStore({
    dbPath: join(mkdtempSync(join(tmpdir(), 'factory-sink-')), 'store.sqlite'),
    corpusId: CORPUS_ID,
    family: 'file',
    trustDomain,
  });
  await store.syncFromConnector(
    createConnector(
      options.items ?? [seededItem()],
      buildSourceSensitivity({ trustTier: options.trustTier ?? 'S2', trustDomain }),
    ),
    { fetchContent: false },
  );
  return store;
}

function refFor(overrides: Partial<ExtractionItemRef> = {}): ExtractionItemRef {
  return {
    corpusId: CORPUS_ID,
    provider: PROVIDER,
    accountScope: ACCOUNT,
    approvedScopeKey: 'scope-key',
    providerItemId: ITEM_ID,
    localItemId: `local:${ITEM_ID}`,
    sourceVersion: SEEDED_SOURCE_VERSION,
    contentHash: PROVIDER_DIGEST,
    name: SEEDED_TITLE,
    mimeType: 'application/pdf',
    ...overrides,
  };
}

function requestFor(text: string, overrides: Partial<ExtractionSinkRequest> = {}): ExtractionSinkRequest {
  return {
    ref: refFor(),
    text,
    extractorKind: 'fake-text',
    extractorVersion: '1',
    fetchedAt: '2026-07-28T01:00:00.000Z',
    ...overrides,
  };
}

function sinkFor(
  store: LocalConnectorStore,
  overrides: {
    trustTier?: SourceTrustTier;
    trustDomain?: SourceTrustDomain;
    skipOwner?: { connectorId: string; ownershipKind: 'observed' | 'preservation' };
  } = {},
) {
  return createConnectorStoreExtractionSink({
    store,
    classify: () => buildSourceSensitivity({
      trustTier: overrides.trustTier ?? 'S2',
      trustDomain: overrides.trustDomain ?? 'secure_local',
    }),
    syncConnectorId: SYNC_CONNECTOR_ID,
    ownerConnectorId: OWNER_CONNECTOR_ID,
    ownershipKind: 'observed',
    ...(overrides.skipOwner ? { skipOwner: overrides.skipOwner } : {}),
  });
}

describe('extraction factory store sink', () => {
  test('accepts text and reports chunk counts truthfully against a real store', async () => {
    const store = await seededStore();
    try {
      const text = 'w'.repeat(CONNECTOR_STORE_DEFAULT_MAX_CHUNK_CHARS + 200);
      const result = await sinkFor(store).accept(requestFor(text));
      expect(result.accepted).toBe(true);
      expect(result.skippedReason).toBeUndefined();
      expect(result.chunksIndexed).toBe(2);
      // Nothing was embedded: the sink attaches text and leaves the embed lane
      // to its own pass, so both chunks are still awaiting a vector.
      expect(result.chunksAwaitingEmbedding).toBe(2);
    } finally {
      store.close();
    }
  });

  test('a second identical accept still reports the chunks that are there', async () => {
    const store = await seededStore();
    try {
      const sink = sinkFor(store);
      const text = 'The extracted body of the report.';
      expect((await sink.accept(requestFor(text))).chunksIndexed).toBe(1);

      const second = await sink.accept(requestFor(text));
      expect(second.accepted).toBe(true);
      // The store short-circuits an unchanged item, so nothing was written and
      // nothing newly awaits embedding — but the chunk IS present, and saying
      // zero here would understate the representation the item actually has.
      expect(second.chunksIndexed).toBe(1);
      expect(second.chunksAwaitingEmbedding).toBe(0);
    } finally {
      store.close();
    }
  });

  test('the write ENRICHES the row instead of blanking what the metadata sync wrote', async () => {
    // The trap this sink exists to avoid. The store's upsert assigns the title,
    // locator, media type, timestamps and source version straight from the
    // emitted item, so a synthetic item built from the text alone would leave
    // citations with no title and no locator and ordering with no authored_at.
    const store = await seededStore();
    try {
      const text = 'The extracted body of the report.';
      await sinkFor(store).accept(requestFor(text));

      const candidate = store.extractionCandidates({ limit: 1 }).candidates[0]!;
      expect(candidate.name).toBe(SEEDED_TITLE);
      expect(candidate.locatorUri).toBe(SEEDED_LOCATOR);
      expect(candidate.mimeType).toBe('application/pdf');
      expect(candidate.identity.sourceVersion).toBe(SEEDED_SOURCE_VERSION);
      expect(candidate.storedChunks).toBe(1);

      const snapshot = store.itemMetadataSnapshot(candidate.identity)!;
      expect(snapshot.authoredAt).toBe(SEEDED_AUTHORED_AT);
      expect(snapshot.updatedAt).toBe(SEEDED_UPDATED_AT);
      // The stored content hash is now the hash of the extracted text, not the
      // provider's digest of the bytes.
      expect(snapshot.contentHash).toBe(connectorStoreHashString(text));
    } finally {
      store.close();
    }
  });

  test('extraction enrichment preserves stored sender metadata and owner attribution', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-sink-sender-'));
    const store = new LocalConnectorStore({
      dbPath: join(dir, 'store.sqlite'),
      corpusId: 'secure_local.whatsapp.messages',
      family: 'chat',
      trustDomain: 'secure_local',
    });
    const voiceNote: RawItem = {
      identity: {
        family: 'chat',
        provider: 'whatsapp',
        accountScope: 'personal',
        providerConversationId: 'luis@s.whatsapp.net',
        providerItemId: 'wa-voice-1',
        localItemId: 'whatsapp:personal:luis@s.whatsapp.net:wa-voice-1',
        sourceVersion: 'v1',
      },
      mimeType: 'audio/ogg',
      content: { kind: 'metadata_only' },
      metadata: {
        title: 'Luis',
        chat: 'Luis',
        senderId: 'owner@s.whatsapp.net',
        senderLabel: 'Jamie',
        senderIsOwner: true,
        authoredAt: '2026-12-03T12:04:24Z',
      },
      fetchedAt: '2026-12-03T12:04:25Z',
    };
    try {
      await store.syncFromConnector(
        {
          ...createConnector([voiceNote], buildSourceSensitivity({ trustTier: 'S4', trustDomain: 'secure_local' })),
          family: 'chat',
        },
        { fetchContent: false, deferMetadataOnlyContent: true },
      );
      const sink = createConnectorStoreExtractionSink({
        store,
        syncConnectorId: 'whatsapp-extraction',
        ownerConnectorId: 'seed-connector',
        ownershipKind: 'observed',
        classify: () => buildSourceSensitivity({ trustTier: 'S4', trustDomain: 'secure_local' }),
      });
      const accepted = await sink.accept({
        ref: {
          corpusId: 'secure_local.whatsapp.messages',
          provider: 'whatsapp',
          accountScope: 'personal',
          providerItemId: voiceNote.identity.providerItemId,
          localItemId: voiceNote.identity.localItemId,
          sourceVersion: 'v1',
          mimeType: 'audio/ogg',
          name: 'Luis',
          approvedScopeKey: 'whatsapp.personal.messages',
        },
        text: 'Transcribed voice note body.',
        extractorKind: 'whisper_transcription',
        extractorVersion: '1',
        fetchedAt: '2026-12-03T12:04:30Z',
      });
      expect(accepted.accepted).toBe(true);
      const snapshot = store.itemMetadataSnapshot(voiceNote.identity)!;
      expect(snapshot.senderId).toBe('owner@s.whatsapp.net');
      expect(snapshot.senderLabel).toBe('Jamie');
      expect(snapshot.senderIsOwner).toBe(true);
      expect(store.authorCoverage()).toEqual([{ provider: 'whatsapp', items: 1, itemsWithoutAuthor: 0 }]);
    } finally {
      store.close();
    }
  });

  test('extraction enrichment preserves chat title instead of clobbering with .ogg filename and indexes audio cue', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-sink-audio-title-'));
    const store = new LocalConnectorStore({
      dbPath: join(dir, 'store.sqlite'),
      corpusId: 'secure_local.whatsapp.messages',
      family: 'chat',
      trustDomain: 'secure_local',
    });
    const voiceNote: RawItem = {
      identity: {
        family: 'chat',
        provider: 'whatsapp',
        accountScope: 'personal',
        providerConversationId: 'aleix@s.whatsapp.net',
        providerItemId: 'wa-voice-aleix-1',
        localItemId: 'whatsapp:personal:aleix@s.whatsapp.net:wa-voice-aleix-1',
        sourceVersion: 'v1',
      },
      mimeType: 'audio/ogg; codecs=opus',
      content: { kind: 'metadata_only' },
      metadata: {
        chat: 'Aleix',
        senderId: 'aleix@s.whatsapp.net',
        senderLabel: 'Aleix',
        senderIsOwner: false,
        authoredAt: '2026-12-02T17:34:18Z',
      },
      fetchedAt: '2026-12-02T17:34:20Z',
    };
    try {
      await store.syncFromConnector(
        {
          ...createConnector([voiceNote], buildSourceSensitivity({ trustTier: 'S4', trustDomain: 'secure_local' })),
          family: 'chat',
        },
        {
          placement: { trustTier: 'S4', trustDomain: 'secure_local' },
          fetchContent: false,
          deferMetadataOnlyContent: true,
        },
      );
      const sink = createConnectorStoreExtractionSink({
        store,
        syncConnectorId: 'whatsapp-extraction',
        ownerConnectorId: 'seed-connector',
        ownershipKind: 'observed',
        classify: () => buildSourceSensitivity({ trustTier: 'S4', trustDomain: 'secure_local' }),
      });
      const accepted = await sink.accept({
        ref: {
          corpusId: 'secure_local.whatsapp.messages',
          provider: 'whatsapp',
          accountScope: 'personal',
          providerItemId: voiceNote.identity.providerItemId,
          localItemId: voiceNote.identity.localItemId,
          sourceVersion: 'v1',
          mimeType: 'audio/ogg; codecs=opus',
          // WhatsAppExtractionSource passes basename(locatorUri) for extension detection.
          name: '3EB0A1B2C3.ogg',
          approvedScopeKey: 'whatsapp.personal.messages',
        },
        text: 'Bon dia Jamie, et passo els detalls del pressupost.',
        extractorKind: 'whisper_transcription',
        extractorVersion: '1',
        fetchedAt: '2026-12-02T17:34:30Z',
      });
      expect(accepted.accepted).toBe(true);
      const snapshot = store.itemMetadataSnapshot(voiceNote.identity)!;
      expect(snapshot.name).toBe('Aleix');
      const byName = store.searchItems('Aleix', 5);
      expect(byName.map((row) => row.sourceItem.providerItemId)).toEqual(['wa-voice-aleix-1']);
      expect(byName[0]?.title).toBe('Aleix');
      expect(byName[0]?.mimeType).toBe('audio/ogg; codecs=opus');
      const byAudio = store.searchItems('audio', 5);
      expect(byAudio.map((row) => row.sourceItem.providerItemId)).toEqual(['wa-voice-aleix-1']);
    } finally {
      store.close();
    }
  });

  test('repairAudioItemsMetadata restores .ogg-clobbered WhatsApp voice note titles and FTS searchability', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-sink-audio-repair-'));
    const store = new LocalConnectorStore({
      dbPath: join(dir, 'store.sqlite'),
      corpusId: 'internal.whatsapp.messages',
      family: 'chat',
      trustDomain: 'internal',
    });
    const corruptedVoiceNote: RawItem = {
      identity: {
        family: 'chat',
        provider: 'whatsapp',
        accountScope: 'personal',
        providerConversationId: 'aleix@s.whatsapp.net',
        providerItemId: 'wa-voice-corrupted',
        localItemId: 'whatsapp:personal:aleix@s.whatsapp.net:wa-voice-corrupted',
        sourceVersion: 'v1',
      },
      mimeType: 'audio/ogg; codecs=opus',
      content: { kind: 'text', text: 'El pressupost queda aprovat per dimarts.' },
      metadata: {
        name: '3EB09999.ogg',
        searchText: '3EB09999.ogg',
        senderId: 'aleix@s.whatsapp.net',
        senderLabel: 'Aleix',
        senderIsOwner: false,
        authoredAt: '2026-12-02T17:34:18Z',
      },
      fetchedAt: '2026-12-02T17:34:20Z',
    };
    try {
      await store.syncFromConnector(
        {
          ...createConnector([corruptedVoiceNote], buildSourceSensitivity({ trustTier: 'S2', trustDomain: 'internal' })),
          family: 'chat',
        },
        {
          placement: { trustTier: 'S2', trustDomain: 'internal' },
          fetchContent: true,
        },
      );
      expect(store.searchItems('Aleix', 5)).toEqual([]);
      const needed = store.audioItemsNeedingMetadataRepair('whatsapp');
      expect(needed.count).toBe(1);
      expect([...needed.conversationIds]).toEqual(['aleix@s.whatsapp.net']);

      const repaired = store.repairAudioItemsMetadata({
        provider: 'whatsapp',
        titlesByConversationId: new Map([['aleix@s.whatsapp.net', 'Aleix']]),
      });
      expect(repaired.itemsRepaired).toBe(1);
      expect(repaired.ftsRowsRefreshed).toBeGreaterThanOrEqual(1);
      expect(store.audioItemsNeedingMetadataRepair('whatsapp').count).toBe(0);

      const byName = store.searchItems('Aleix', 5);
      expect(byName.map((row) => row.sourceItem.providerItemId)).toEqual(['wa-voice-corrupted']);
      expect(byName[0]?.title).toBe('Aleix');
      const byAudio = store.searchItems('audio', 5);
      expect(byAudio.map((row) => row.sourceItem.providerItemId)).toEqual(['wa-voice-corrupted']);
    } finally {
      store.close();
    }
  });

  test('preserves the authoritative scoped path while enforcing metadata-only policy', async () => {
    const generation = 'a'.repeat(64);
    const revision = '11111111-1111-4111-8111-111111111111';
    const integral = {
      ...seededItem(),
      metadata: { ...seededItem().metadata, pathDisplay: '/3 resources/integral theory/one.pdf' },
    };
    const book = {
      ...seededItem(),
      identity: {
        ...seededItem().identity,
        providerItemId: 'book-1',
        localItemId: 'local:book-1',
      },
      metadata: { ...seededItem().metadata, pathDisplay: '/3 resources/books/book-1.pdf' },
    };
    const store = new LocalConnectorStore({
      dbPath: join(mkdtempSync(join(tmpdir(), 'factory-sink-scoped-')), 'store.sqlite'),
      corpusId: CORPUS_ID,
      family: 'file',
      trustDomain: 'secure_local',
      exclusions: dropboxCanonicalIngestionMatcher(defaultDropboxIngestionPolicy(), {
        [SOURCE_INGESTION_EXCLUSIONS_PATH_ENV]: '/tmp/olympus-sink-test-missing-exclusions.json',
      }),
    });
    try {
      await store.syncFromConnector(
        createConnector([integral, book], buildSourceSensitivity({
          trustTier: 'S2', trustDomain: 'secure_local',
        })),
        {
          fetchContent: false,
          deferMetadataOnlyContent: true,
          sourceScopeObservation: () => ({
            accountGeneration: generation,
            scopeRevision: revision,
            folderKeys: [],
          }),
        },
      );

      const accepted = await sinkFor(store).accept(requestFor('Approved Integral Theory PDF text.'));
      expect(accepted.accepted).toBe(true);
      expect(store.localContent(integral.identity.localItemId)?.storedChunks).toBe(1);
      expect(store.itemMatchesSearchFilters(integral.identity.localItemId, ACCOUNT, {
        provider: PROVIDER,
        sourceScopeGeneration: generation,
        sourceScopeRevision: revision,
        locatorPathScopes: ['/3 resources/integral theory'],
      })).toBe(true);

      const refused = await sinkFor(store).accept(requestFor('Book text must stay absent.', {
        ref: refFor({
          providerItemId: book.identity.providerItemId,
          localItemId: book.identity.localItemId,
        }),
        metadata: {
          pathLower: '/3 resources/integral theory/spoofed-first.pdf',
          pathDisplay: '/3 resources/integral theory/spoofed.pdf',
        },
      }));
      expect(refused).toMatchObject({
        accepted: false,
        skippedReason: EXTRACTION_SINK_SKIPPED_METADATA_ONLY,
      });
      expect(store.localContent(book.identity.localItemId)?.storedChunks).toBe(0);
      expect(store.itemMatchesSearchFilters(book.identity.localItemId, ACCOUNT, {
        provider: PROVIDER,
        sourceScopeGeneration: generation,
        sourceScopeRevision: revision,
        locatorPathScopes: ['/3 resources/books'],
      })).toBe(true);

      // Secret text changes nothing for a metadata-only item: it never takes
      // text, so its names stay exactly as policy keeps them.
      const secretBook = await sinkFor(store).accept(requestFor(`api_key: ${STRIPE_LIVE_KEY}`, {
        ref: refFor({
          providerItemId: book.identity.providerItemId,
          localItemId: book.identity.localItemId,
        }),
      }));
      expect(secretBook.skippedReason).toBe(EXTRACTION_SINK_SKIPPED_METADATA_ONLY);
      expect(store.itemMatchesSearchFilters(book.identity.localItemId, ACCOUNT, {
        provider: PROVIDER,
        sourceScopeGeneration: generation,
        sourceScopeRevision: revision,
        locatorPathScopes: ['/3 resources/books'],
      })).toBe(true);
    } finally {
      store.close();
    }
  });

  test("a ref carrying no source version does not null the column the sync populated", async () => {
    const store = await seededStore();
    try {
      const text = 'Body text from a ref with no version marker.';
      const ref: ExtractionItemRef = { ...refFor() };
      delete ref.sourceVersion;
      const request = requestFor(text, { ref });
      const plan = planExtractionSinkWrite(store, request);
      expect('skippedReason' in plan).toBe(false);
      if ('skippedReason' in plan) throw new Error('unreachable');
      expect(plan.item.identity.sourceVersion).toBe(SEEDED_SOURCE_VERSION);
      expect(plan.expectation.sourceVersion).toBe(SEEDED_SOURCE_VERSION);

      await sinkFor(store).accept(request);
      expect(store.itemMetadataSnapshot(plan.item.identity)?.sourceVersion)
        .toBe(SEEDED_SOURCE_VERSION);
    } finally {
      store.close();
    }
  });

  test("the ref's provider digest never reaches the item, even via request metadata", async () => {
    const store = await seededStore();
    try {
      const text = 'Body text with a hostile metadata payload.';
      const plan = planExtractionSinkWrite(
        store,
        requestFor(text, { metadata: { contentHash: PROVIDER_DIGEST, extractorNote: 'kept' } }),
      );
      if ('skippedReason' in plan) throw new Error('unreachable');
      expect(plan.item.metadata['contentHash']).toBeUndefined();
      expect(plan.item.metadata['extractorNote']).toBe('kept');

      await sinkFor(store).accept(
        requestFor(text, { metadata: { contentHash: PROVIDER_DIGEST } }),
      );
      expect(store.itemMetadataSnapshot(plan.item.identity)?.contentHash)
        .toBe(connectorStoreHashString(text));

      // And the round trip settles rather than churning.
      const again = await sinkFor(store).accept(
        requestFor(text, { metadata: { contentHash: PROVIDER_DIGEST } }),
      );
      expect(again.accepted).toBe(true);
      expect(again.chunksAwaitingEmbedding).toBe(0);
    } finally {
      store.close();
    }
  });

  test('the expectation the sink builds is the one the store computes', async () => {
    const store = await seededStore();
    try {
      const text = '   Padded body text that the chunker will trim.   ';
      const plan = planExtractionSinkWrite(store, requestFor(text));
      if ('skippedReason' in plan) throw new Error('unreachable');
      expect(plan.expectation.contentHash).toBe(connectorStoreHashString(text));
      expect(plan.expectation.chunkContentHashes).toEqual(
        connectorStoreChunkText(text, CONNECTOR_STORE_DEFAULT_MAX_CHUNK_CHARS)
          .map(connectorStoreHashString),
      );
      expect(plan.expectation).not.toHaveProperty('embeddingInputHash');

      await sinkFor(store).accept(requestFor(text));
      expect(store.itemRepresentationCoverage(plan.expectation).complete).toBe(true);
    } finally {
      store.close();
    }
  });

  test('a missing item is a categorical skip, not a thrown error', async () => {
    const store = await seededStore();
    try {
      const result = await sinkFor(store).accept(
        requestFor('Text for an item nobody synced.', {
          ref: refFor({ providerItemId: 'never-synced', localItemId: 'local:never-synced' }),
        }),
      );
      expect(result).toEqual({
        accepted: false,
        chunksIndexed: 0,
        chunksAwaitingEmbedding: 0,
        skippedReason: EXTRACTION_SINK_SKIPPED_ITEM_MISSING,
      });
      // And nothing was created for it.
      expect(store.extractionCandidates({ limit: 10 }).candidates).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test('an S5 item is refused as a skip rather than escaping as an error', async () => {
    const store = await seededStore();
    try {
      const result = await sinkFor(store, { trustTier: 'S5' })
        .accept(requestFor('Text the store may not hold.'));
      expect(result.accepted).toBe(false);
      expect(result.skippedReason).toBe(EXTRACTION_SINK_SKIPPED_NOT_ELIGIBLE);
      expect(result.chunksIndexed).toBe(0);
      expect(store.extractionCandidates({ limit: 1 }).candidates[0]!.storedChunks).toBe(0);
    } finally {
      store.close();
    }
  });

  test('a trust-domain mismatch is refused as a skip', async () => {
    const store = await seededStore();
    try {
      const result = await sinkFor(store, { trustDomain: 'internal' })
        .accept(requestFor('Text classified into a different trust domain.'));
      expect(result.accepted).toBe(false);
      expect(result.skippedReason).toBe(EXTRACTION_SINK_SKIPPED_NOT_ELIGIBLE);
      expect(store.extractionCandidates({ limit: 1 }).candidates[0]!.storedChunks).toBe(0);
    } finally {
      store.close();
    }
  });

  test('skipOwner leaves an item alone and says so', async () => {
    const store = await seededStore();
    try {
      // The metadata sync claimed the item as an observed owner under its own
      // connector id; a sink told to skip that owner must not touch it.
      const result = await sinkFor(store, {
        skipOwner: { connectorId: 'fake-metadata-sync', ownershipKind: 'observed' },
      }).accept(requestFor('Text for an item another owner holds.'));
      expect(result.accepted).toBe(false);
      expect(result.skippedReason).toBe(EXTRACTION_SINK_SKIPPED_OWNED_ELSEWHERE);
      expect(store.extractionCandidates({ limit: 1 }).candidates[0]!.storedChunks).toBe(0);
    } finally {
      store.close();
    }
  });

  test('an item whose text is already stored is STILL refused once it is ineligible', async () => {
    // This is why eligibility is decided in the sink rather than by catching
    // the store's throw. The store short-circuits an item whose representation
    // is already complete BEFORE it classifies, so an item reclassified to S5
    // after its text landed would come back as a clean success if the sink
    // relied on the store to refuse it.
    const store = await seededStore();
    try {
      const text = 'Body text stored while the item was still eligible.';
      expect((await sinkFor(store).accept(requestFor(text))).accepted).toBe(true);

      const result = await sinkFor(store, { trustTier: 'S5' }).accept(requestFor(text));
      expect(result.accepted).toBe(false);
      expect(result.skippedReason).toBe(EXTRACTION_SINK_SKIPPED_NOT_ELIGIBLE);
    } finally {
      store.close();
    }
  });

  test('an identity matching more than one stored row is a skip, not a write', async () => {
    const scoped: RawItem = {
      ...seededItem(),
      identity: { ...seededItem().identity, providerConversationId: 'thread-a' },
    };
    const store = await seededStore({ items: [seededItem(), scoped] });
    try {
      const result = await sinkFor(store).accept(requestFor('Body text for an ambiguous identity.'));
      expect(result.accepted).toBe(false);
      expect(result.skippedReason).toBe(EXTRACTION_SINK_SKIPPED_IDENTITY_AMBIGUOUS);
      for (const candidate of store.extractionCandidates({ limit: 10 }).candidates) {
        expect(candidate.storedChunks).toBe(0);
      }
      // Secret text is refused the same way: neither row is tombstoned.
      const secret = await sinkFor(store).accept(requestFor(`api_key: ${STRIPE_LIVE_KEY}`));
      expect(secret.skippedReason).toBe(EXTRACTION_SINK_SKIPPED_IDENTITY_AMBIGUOUS);
      expect(store.extractionCandidates({ limit: 10 }).candidates).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  test('an unexpected store failure is rethrown rather than disguised as a skip', async () => {
    // Deliberate: a mismatched family or an expectation that does not match its
    // item is a defect, and turning it into a categorical skip would leave the
    // lane reporting orderly progress while indexing nothing.
    const store = await seededStore();
    try {
      store.restoreItemRepresentations = () => {
        throw new Error('Representation restore item family does not match the connector store.');
      };
      await expect(sinkFor(store).accept(requestFor('Body text hitting a real defect.')))
        .rejects.toThrow('family does not match');
    } finally {
      store.close();
    }
  });

  test('the sink does not embed', async () => {
    const store = await seededStore();
    try {
      const result = await sinkFor(store).accept(requestFor('Body text that stays un-embedded.'));
      expect(result.accepted).toBe(true);
      const { identity } = seededItem();
      expect(store.exportItemCopy(identity)?.chunks).toHaveLength(1);
      expect(store.tierLedger()?.copies(identity)[0]?.embedHold).toBe(true);
      expect(store.status().counts.embeddedChunks).toBe(0);
    } finally {
      store.close();
    }
  });
});

// Assembled at run time so no key-shaped literal sits in the repository (as
// test/content-policy-secrets.test.ts does).
const STRIPE_LIVE_KEY = ['sk', '_live_', 'k9Xp2LmQ7vRt4WzY8bNc3HdF'].join('');

/** What the store holds for any text, read straight from its tables. */
function storedRows(store: LocalConnectorStore, needle: string): {
  chunks: number;
  ftsRows: number;
  chunksWithNeedle: number;
  ftsWithNeedle: number;
  item: { tombstoned: number; trust_tier: string; title: string | null } | null;
} {
  const db = new Database(store.dbPath, { readonly: true });
  try {
    const count = (sql: string, ...params: string[]): number =>
      (db.query(sql).get(...params) as { count: number }).count;
    return {
      chunks: count('SELECT COUNT(*) AS count FROM chunks'),
      ftsRows: count('SELECT COUNT(*) AS count FROM connector_store_fts'),
      chunksWithNeedle: count('SELECT COUNT(*) AS count FROM chunks WHERE instr(bounded_text, ?) > 0', needle),
      ftsWithNeedle: count('SELECT COUNT(*) AS count FROM connector_store_fts WHERE instr(bounded_text, ?) > 0', needle),
      item: db.query('SELECT tombstoned, trust_tier, title FROM items WHERE provider_item_id = ?')
        .get(ITEM_ID) as { tombstoned: number; trust_tier: string; title: string | null } | null,
    };
  } finally {
    db.close();
  }
}

describe('extraction factory store sink: the Secrets floor', () => {
  test('text holding an API key leaves no chunk or FTS row and keeps the location only', async () => {
    const store = await seededStore();
    try {
      const text = `Deploy notes.\nSTRIPE_SECRET_KEY=${STRIPE_LIVE_KEY}\nRotate quarterly.`;
      const result = await sinkFor(store).accept(requestFor(text));
      expect(result.accepted).toBe(false);
      expect(result.skippedReason).toBe(EXTRACTION_SINK_SKIPPED_SECRETS);
      expect(result.chunksIndexed).toBe(0);

      const rows = storedRows(store, STRIPE_LIVE_KEY);
      expect(rows.chunks).toBe(0);
      expect(rows.ftsRows).toBe(0);
      expect(rows.chunksWithNeedle).toBe(0);
      expect(rows.ftsWithNeedle).toBe(0);
      // Tombstoned as the store's own sync tombstones an S5 item: the row
      // stays (so nothing resurrects it), its title does not.
      expect(rows.item).toEqual({ tombstoned: 1, trust_tier: 'S5', title: null });
    } finally {
      store.close();
    }
  });

  test('text that landed earlier is removed when a re-read finds it Secret', async () => {
    const store = await seededStore();
    try {
      const sink = sinkFor(store);
      expect((await sink.accept(requestFor('An ordinary first draft.'))).accepted).toBe(true);
      expect(storedRows(store, 'ordinary').chunksWithNeedle).toBe(1);

      // A re-extraction of the same revision (a newer extractor) reads a secret.
      const secret = await sink.accept(requestFor(`api_key: ${STRIPE_LIVE_KEY}`, { extractorVersion: '2' }));
      expect(secret.skippedReason).toBe(EXTRACTION_SINK_SKIPPED_SECRETS);
      const rows = storedRows(store, 'ordinary');
      expect(rows.chunks).toBe(0);
      expect(rows.ftsRows).toBe(0);
      expect(storedRows(store, STRIPE_LIVE_KEY).chunksWithNeedle).toBe(0);
    } finally {
      store.close();
    }
  });

  test('a superseded generation cannot tombstone the current holder\'s content', async () => {
    const store = await seededStore();
    try {
      const claim = (ordinal: number) => ({
        jobId: `job-${ordinal}`,
        leaseToken: `lease-${ordinal}`,
        grantAuthority: 'queue-a',
        grantOrdinal: ordinal,
      });
      const sink = sinkFor(store);
      expect((await sink.accept(requestFor('The current holder\'s clean text.', { claim: claim(2) }))).accepted).toBe(true);
      // A recycled lease: the older generation reaches the store after the
      // newer one wrote, with text that is Secret.
      const stale = await sink.accept(requestFor(`api_key: ${STRIPE_LIVE_KEY}`, { claim: claim(1) }));
      expect(stale.skippedReason).toBe(EXTRACTION_SINK_SKIPPED_CLAIM_SUPERSEDED);
      const rows = storedRows(store, 'current holder');
      expect(rows.chunksWithNeedle).toBe(1);
      expect(rows.item?.tombstoned).toBe(0);
    } finally {
      store.close();
    }
  });

  test('skipOwner leaves an item alone even when its text is Secret', async () => {
    const store = await seededStore();
    try {
      const result = await sinkFor(store, {
        skipOwner: { connectorId: 'fake-metadata-sync', ownershipKind: 'observed' },
      }).accept(requestFor(`api_key: ${STRIPE_LIVE_KEY}`));
      expect(result.skippedReason).toBe(EXTRACTION_SINK_SKIPPED_OWNED_ELSEWHERE);
      const item = storedRows(store, STRIPE_LIVE_KEY).item;
      expect(item?.tombstoned).toBe(0);
      expect(item?.title).toBe(SEEDED_TITLE);
    } finally {
      store.close();
    }
  });

  test('a Secret in an older revision never removes the newer revision\'s row', async () => {
    const store = await seededStore();
    try {
      // The row is at rev-7 with clean text; a job queued for rev-6 reads a secret.
      expect((await sinkFor(store).accept(requestFor('The current revision, clean.'))).accepted).toBe(true);
      const stale = await sinkFor(store).accept(requestFor(`api_key: ${STRIPE_LIVE_KEY}`, {
        ref: refFor({ sourceVersion: 'rev-6' }),
      }));
      expect(stale.skippedReason).toBe(EXTRACTION_SINK_SKIPPED_SOURCE_VERSION_STALE);
      const rows = storedRows(store, 'current revision');
      expect(rows.chunksWithNeedle).toBe(1);
      expect(rows.item?.tombstoned).toBe(0);
    } finally {
      store.close();
    }
  });

  test("the owner's not-secret override lets the text land", async () => {
    const store = await seededStore();
    try {
      store.tierLedger()!.setOverride(
        { provider: PROVIDER, accountScope: ACCOUNT, providerItemId: ITEM_ID },
        { kind: 'not_secret' },
      );
      const result = await sinkFor(store).accept(requestFor(`Test fixture key ${STRIPE_LIVE_KEY}`));
      expect(result.accepted).toBe(true);
      expect(storedRows(store, STRIPE_LIVE_KEY).chunksWithNeedle).toBe(1);
    } finally {
      store.close();
    }
  });

  test('local extraction keeps the changed body of a Personal override for review', async () => {
    const store = await seededStore();
    try {
      const { identity } = seededItem();
      const ledger = store.tierLedger()!;
      ledger.setOverride(identity, { kind: 'tier', tier: 'private' });
      const sink = sinkFor(store);
      expect((await sink.accept(requestFor('The original report.'))).accepted).toBe(true);
      const text = `Updated fixture report ${STRIPE_LIVE_KEY}`;
      expect((await sink.accept(requestFor(text))).accepted).toBe(true);
      expect(ledger.getCurrent(identity)).toMatchObject({ state: 'current', contentTier: 'secure' });
      expect(ledger.ownerOverrideReview(identity)?.kinds).toEqual(['api_secret_token']);
      expect(store.exportItemCopy(identity)?.chunks.map(chunk => chunk.boundedText).join('')).toBe(text);
    } finally {
      store.close();
    }
  });

  test("the owner's Secrets override holds even for text the detector finds clean", async () => {
    const store = await seededStore();
    try {
      store.tierLedger()!.setOverride(
        { provider: PROVIDER, accountScope: ACCOUNT, providerItemId: ITEM_ID },
        { kind: 'tier', tier: 'secrets' },
      );
      const result = await sinkFor(store).accept(requestFor('Nothing a detector would flag.'));
      expect(result.skippedReason).toBe(EXTRACTION_SINK_SKIPPED_SECRETS);
      expect(storedRows(store, 'detector').chunks).toBe(0);
    } finally {
      store.close();
    }
  });
});
