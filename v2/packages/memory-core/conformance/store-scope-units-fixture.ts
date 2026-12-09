// Fixture and deterministic serialization helpers for Store `ReadScope.secureUnits` conformance
// (L0 Amendment 24, part A). Split from conformance/store-scope-units.ts to stay under 800 lines.

import { expect } from '../../../testkit.ts';
import type { Store } from '../src/contracts/store.ts';
import { LEVEL_SECURE, secureUnitKey } from '../src/types.ts';
import { makeEmbeddedChunk } from './store-isolation.ts';
import type { StoreCoreHelpers } from './store.ts';

/** Deterministic byte-level serialization for deep equality including Uint8Array, Set, and Map. */
export function canonicalBytes(value: unknown): string {
  const normalize = (node: unknown): unknown => {
    if (node === null || typeof node !== 'object') return node;
    if (node instanceof Uint8Array) {
      return { __uint8: Array.from(node) };
    }
    if (node instanceof Set) {
      return {
        __set: [...node]
          .map(normalize)
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      };
    }
    if (node instanceof Map) {
      return {
        __map: [...node.entries()]
          .map(([k, v]) => [normalize(k), normalize(v)] as const)
          .sort(([a], [b]) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      };
    }
    if (Array.isArray(node)) {
      return node.map(normalize);
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(node as Record<string, unknown>).sort()) {
      const val = (node as Record<string, unknown>)[key];
      if (val !== undefined) {
        out[key] = normalize(val);
      }
    }
    return out;
  };
  return JSON.stringify(normalize(value));
}

export function expectByteIdentical(actual: unknown, expected: unknown): void {
  expect(canonicalBytes(actual)).toBe(canonicalBytes(expected));
}

export const SHARED_FTS_TOKEN = 'A24_SCOPE_UNITS_SHARED_TOKEN';
export const QUERY_VEC = new Float32Array([1, 0, 0, 0]);

export interface SeededScopeUnitsArchive {
  readonly accountId: string;
  readonly folderId: string;
  readonly convInSId: string;
  readonly convOutSId: string;
  readonly convRaisedId: string;
  readonly standalonePrivId: string;
  readonly standaloneSecInSId: string;
  readonly standaloneSecOutSId: string;
  readonly standaloneRaisedId: string;
  readonly convInSPrivId: string;
  readonly convInSSecId: string;
  readonly convOutSPrivId: string;
  readonly convOutSSecId: string;
  readonly raisedChatItemId: string;
  readonly raisedChatReplyId: string;
  readonly attInSId: string;
  readonly attOutSId: string;
  readonly allItemIds: readonly string[];
  readonly unitByItemId: ReadonlyMap<string, string>;
  readonly unitByChunkId: ReadonlyMap<string, string>;
  readonly allowedSetS: ReadonlySet<string>;
  readonly fullSecureUnits: ReadonlySet<string>;
  readonly outOfSCanaries: readonly string[];
  readonly raisedCanaries: readonly string[];
}

export async function seedScopeUnitsArchive(
  store: Store,
  helpers: StoreCoreHelpers,
): Promise<SeededScopeUnitsArchive> {
  const { seedAccount, settlePrivateViaJudge } = helpers;
  const accountId = await seedAccount(store);
  await store.setActiveIndexVersion('v1');
  const baseTs = Date.UTC(2026, 11, 9, 4, 0);

  const folder = await store.upsertFolder({
    account_id: accountId,
    external_id: 'fld-a24-shared',
    grouping_kind: 'folder',
    name: 'A24 Shared Folder',
  });
  const convInS = await store.upsertConversation({
    account_id: accountId,
    external_id: 'conv-a24-in-s',
    kind: 'group',
    title: 'A24 Chat In Set',
  });
  const convOutS = await store.upsertConversation({
    account_id: accountId,
    external_id: 'conv-a24-out-s',
    kind: 'group',
    title: 'A24 Chat Out Set',
  });
  const convRaised = await store.upsertConversation({
    account_id: accountId,
    external_id: 'conv-a24-raised',
    kind: 'dm',
    title: 'A24 Chat Raised Later',
  });

  const settleSecure = async (itemId: string, bodyHash: string): Promise<void> => {
    const res = await store.recordJudgeVerdict({
      item_id: itemId,
      judged_hash: bodyHash,
      level: LEVEL_SECURE,
      judge_version: 'conformance-a24',
      model: 'synthetic-judge',
    });
    expect(res.applied).toBe(true);
    expect(res.tier).toBe(LEVEL_SECURE);
  };

  const standalonePrivBody = `${SHARED_FTS_TOKEN} A24_CANARY_STANDALONE_PRIV`;
  const standalonePriv = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a24-standalone-priv',
    media_kind: 'document',
    title: 'A24 Standalone Private',
    body_text: standalonePrivBody,
    body_hash: 'h-a24-sp',
    authored_at: baseTs + 1000,
    saved_at: baseTs + 1000,
    extract_status: 'ready',
    folder_ids: [folder.id],
    chunks: [
      makeEmbeddedChunk({
        id: 'ch-a24-sp',
        chunk_index: 0,
        heading: 'Heading Standalone Priv',
        text: standalonePrivBody,
        text_hash: 'ch-h-a24-sp',
        vector: [0.99, 0.14, 0, 0],
      }),
    ],
  });
  await settlePrivateViaJudge(store, standalonePriv.item_id, 'h-a24-sp');

  const standaloneSecInSBody = `${SHARED_FTS_TOKEN} A24_CANARY_STANDALONE_SEC_IN_S`;
  const standaloneSecInS = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a24-standalone-sec-in',
    media_kind: 'document',
    title: 'A24 Standalone Secure In S',
    body_text: standaloneSecInSBody,
    body_hash: 'h-a24-ss-in',
    authored_at: baseTs + 2000,
    saved_at: baseTs + 2000,
    extract_status: 'ready',
    folder_ids: [folder.id],
    chunks: [
      makeEmbeddedChunk({
        id: 'ch-a24-ss-in',
        chunk_index: 0,
        heading: 'Heading Standalone Sec In S',
        text: standaloneSecInSBody,
        text_hash: 'ch-h-a24-ss-in',
        vector: [0.97, 0.24, 0, 0],
      }),
    ],
  });
  await settleSecure(standaloneSecInS.item_id, 'h-a24-ss-in');

  const standaloneSecOutSCanary = 'A24_CANARY_STANDALONE_SEC_OUT_S';
  const standaloneSecOutSBody = `${SHARED_FTS_TOKEN} ${standaloneSecOutSCanary}`;
  const standaloneSecOutS = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a24-standalone-sec-out',
    media_kind: 'document',
    title: 'A24 Standalone Secure Out S',
    body_text: standaloneSecOutSBody,
    body_hash: 'h-a24-ss-out',
    authored_at: baseTs + 3000,
    saved_at: baseTs + 3000,
    extract_status: 'ready',
    folder_ids: [folder.id],
    chunks: [
      makeEmbeddedChunk({
        id: 'ch-a24-ss-out',
        chunk_index: 0,
        heading: 'Heading Standalone Sec Out S',
        text: standaloneSecOutSBody,
        text_hash: 'ch-h-a24-ss-out',
        vector: [0.95, 0.31, 0, 0],
      }),
    ],
  });
  await settleSecure(standaloneSecOutS.item_id, 'h-a24-ss-out');

  const standaloneRaisedCanary = 'A24_CANARY_STANDALONE_RAISED_LATER';
  const standaloneRaisedBody = `${SHARED_FTS_TOKEN} ${standaloneRaisedCanary}`;
  const standaloneRaised = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a24-standalone-raised',
    media_kind: 'document',
    title: 'A24 Standalone Raised Later',
    body_text: standaloneRaisedBody,
    body_hash: 'h-a24-sr',
    authored_at: baseTs + 4000,
    saved_at: baseTs + 4000,
    extract_status: 'ready',
    folder_ids: [folder.id],
    chunks: [
      makeEmbeddedChunk({
        id: 'ch-a24-sr',
        chunk_index: 0,
        heading: 'Heading Standalone Raised',
        text: standaloneRaisedBody,
        text_hash: 'ch-h-a24-sr',
        vector: [0.93, 0.36, 0, 0],
      }),
    ],
  });
  await settlePrivateViaJudge(store, standaloneRaised.item_id, 'h-a24-sr');

  const convInSSecBody = `${SHARED_FTS_TOKEN} A24_CANARY_CHAT_IN_S_SEC`;
  const convInSSec = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a24-conv-in-sec',
    conversation_id: convInS.id,
    media_kind: 'text',
    title: 'Chat In S Secure',
    body_text: convInSSecBody,
    body_hash: 'h-a24-cis',
    authored_at: baseTs + 5000,
    saved_at: baseTs + 5000,
    extract_status: 'ready',
  });
  await settleSecure(convInSSec.item_id, 'h-a24-cis');

  const convInSPrivBody = `${SHARED_FTS_TOKEN} A24_CANARY_CHAT_IN_S_PRIV`;
  const convInSPriv = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a24-conv-in-priv',
    conversation_id: convInS.id,
    media_kind: 'text',
    title: 'Chat In S Private',
    body_text: convInSPrivBody,
    body_hash: 'h-a24-cip',
    authored_at: baseTs + 6000,
    saved_at: baseTs + 6000,
    extract_status: 'ready',
    reply_to_external_ids: ['a24-conv-in-sec'],
  });
  await settlePrivateViaJudge(store, convInSPriv.item_id, 'h-a24-cip');

  expect(
    (
      await store.replaceChunks({
        item_id: convInSPriv.item_id,
        expected_body_hash: 'h-a24-cip',
        chunks: [
          makeEmbeddedChunk({
            id: 'ch-a24-conv-in-mixed',
            last_item_id: convInSSec.item_id,
            chunk_index: 0,
            heading: 'Heading Mixed In S',
            text: `${convInSPrivBody}\n${convInSSecBody}`,
            text_hash: 'ch-h-a24-ci-mixed',
            vector: [0.91, 0.41, 0, 0],
            members: [
              { item_id: convInSPriv.item_id, body_hash: 'h-a24-cip' },
              { item_id: convInSSec.item_id, body_hash: 'h-a24-cis' },
            ],
          }),
        ],
      })
    ).applied,
  ).toBe(true);

  const convOutSSecCanary = 'A24_CANARY_CHAT_OUT_S_SEC';
  const convOutSSecBody = `${SHARED_FTS_TOKEN} ${convOutSSecCanary}`;
  const convOutSSec = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a24-conv-out-sec',
    conversation_id: convOutS.id,
    media_kind: 'text',
    title: 'Chat Out S Secure',
    body_text: convOutSSecBody,
    body_hash: 'h-a24-cos',
    authored_at: baseTs + 7000,
    saved_at: baseTs + 7000,
    extract_status: 'ready',
  });
  await settleSecure(convOutSSec.item_id, 'h-a24-cos');

  const convOutSPrivBody = `${SHARED_FTS_TOKEN} A24_CANARY_CHAT_OUT_S_PRIV`;
  const convOutSPriv = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a24-conv-out-priv',
    conversation_id: convOutS.id,
    media_kind: 'text',
    title: 'Chat Out S Private',
    body_text: convOutSPrivBody,
    body_hash: 'h-a24-cop',
    authored_at: baseTs + 8000,
    saved_at: baseTs + 8000,
    extract_status: 'ready',
    reply_to_external_ids: ['a24-conv-out-sec'],
  });
  await settlePrivateViaJudge(store, convOutSPriv.item_id, 'h-a24-cop');

  expect(
    (
      await store.replaceChunks({
        item_id: convOutSPriv.item_id,
        expected_body_hash: 'h-a24-cop',
        chunks: [
          makeEmbeddedChunk({
            id: 'ch-a24-conv-out-mixed',
            last_item_id: convOutSSec.item_id,
            chunk_index: 0,
            heading: 'Heading Mixed Out S',
            text: `${convOutSPrivBody}\n${convOutSSecBody}`,
            text_hash: 'ch-h-a24-co-mixed',
            vector: [0.89, 0.45, 0, 0],
            members: [
              { item_id: convOutSPriv.item_id, body_hash: 'h-a24-cop' },
              { item_id: convOutSSec.item_id, body_hash: 'h-a24-cos' },
            ],
          }),
        ],
      })
    ).applied,
  ).toBe(true);

  const raisedChatCanary = 'A24_CANARY_CHAT_RAISED_LATER';
  const raisedChatBody = `${SHARED_FTS_TOKEN} ${raisedChatCanary}`;
  const raisedChatItem = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a24-conv-raised-target',
    conversation_id: convRaised.id,
    media_kind: 'text',
    title: 'Chat Raised Target',
    body_text: raisedChatBody,
    body_hash: 'h-a24-cr',
    authored_at: baseTs + 9000,
    saved_at: baseTs + 9000,
    extract_status: 'ready',
    chunks: [
      makeEmbeddedChunk({
        id: 'ch-a24-cr',
        chunk_index: 0,
        heading: 'Heading Chat Raised',
        text: raisedChatBody,
        text_hash: 'ch-h-a24-cr',
        vector: [0.87, 0.49, 0, 0],
      }),
    ],
  });
  await settlePrivateViaJudge(store, raisedChatItem.item_id, 'h-a24-cr');

  const raisedChatReply = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a24-conv-raised-reply',
    conversation_id: convRaised.id,
    media_kind: 'text',
    title: 'Chat Raised Reply',
    body_text: `${SHARED_FTS_TOKEN} A24_CANARY_CHAT_RAISED_REPLY`,
    body_hash: 'h-a24-cr-reply',
    authored_at: baseTs + 10_000,
    saved_at: baseTs + 10_000,
    extract_status: 'ready',
    reply_to_external_ids: ['a24-conv-raised-target'],
  });
  await settlePrivateViaJudge(store, raisedChatReply.item_id, 'h-a24-cr-reply');

  const attInS = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a24-att-in',
    parent_item_id: standaloneSecInS.item_id,
    media_kind: 'document',
    title: 'in-s-attachment.pdf',
    body_text: 'Attachment on in-S item',
    body_hash: 'h-a24-att-in',
    saved_at: baseTs + 2000,
    extract_status: 'ready',
  });
  await settlePrivateViaJudge(store, attInS.item_id, 'h-a24-att-in');

  const attOutS = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a24-att-out',
    parent_item_id: standaloneSecOutS.item_id,
    media_kind: 'document',
    title: 'out-s-attachment.pdf',
    body_text: 'Attachment on out-S item',
    body_hash: 'h-a24-att-out',
    saved_at: baseTs + 3000,
    extract_status: 'ready',
  });
  await settlePrivateViaJudge(store, attOutS.item_id, 'h-a24-att-out');

  const unitByItemId = new Map<string, string>([
    [standalonePriv.item_id, secureUnitKey({ id: standalonePriv.item_id, conversation_id: null })],
    [
      standaloneSecInS.item_id,
      secureUnitKey({ id: standaloneSecInS.item_id, conversation_id: null }),
    ],
    [
      standaloneSecOutS.item_id,
      secureUnitKey({ id: standaloneSecOutS.item_id, conversation_id: null }),
    ],
    [
      standaloneRaised.item_id,
      secureUnitKey({ id: standaloneRaised.item_id, conversation_id: null }),
    ],
    [convInSPriv.item_id, secureUnitKey({ id: convInSPriv.item_id, conversation_id: convInS.id })],
    [convInSSec.item_id, secureUnitKey({ id: convInSSec.item_id, conversation_id: convInS.id })],
    [
      convOutSPriv.item_id,
      secureUnitKey({ id: convOutSPriv.item_id, conversation_id: convOutS.id }),
    ],
    [convOutSSec.item_id, secureUnitKey({ id: convOutSSec.item_id, conversation_id: convOutS.id })],
    [
      raisedChatItem.item_id,
      secureUnitKey({ id: raisedChatItem.item_id, conversation_id: convRaised.id }),
    ],
    [
      raisedChatReply.item_id,
      secureUnitKey({ id: raisedChatReply.item_id, conversation_id: convRaised.id }),
    ],
    [attInS.item_id, secureUnitKey({ id: attInS.item_id, conversation_id: null })],
    [attOutS.item_id, secureUnitKey({ id: attOutS.item_id, conversation_id: null })],
  ]);

  const unitByChunkId = new Map<string, string>([
    ['ch-a24-sp', unitByItemId.get(standalonePriv.item_id)!],
    ['ch-a24-ss-in', unitByItemId.get(standaloneSecInS.item_id)!],
    ['ch-a24-ss-out', unitByItemId.get(standaloneSecOutS.item_id)!],
    ['ch-a24-sr', unitByItemId.get(standaloneRaised.item_id)!],
    ['ch-a24-conv-in-mixed', unitByItemId.get(convInSPriv.item_id)!],
    ['ch-a24-conv-out-mixed', unitByItemId.get(convOutSPriv.item_id)!],
    ['ch-a24-cr', unitByItemId.get(raisedChatItem.item_id)!],
  ]);

  const allowedSetS = new Set<string>([
    unitByItemId.get(convInSSec.item_id)!,
    unitByItemId.get(standaloneSecInS.item_id)!,
  ]);
  const fullSecureUnits = new Set<string>([
    ...allowedSetS,
    unitByItemId.get(convOutSSec.item_id)!,
    unitByItemId.get(standaloneSecOutS.item_id)!,
  ]);

  return {
    accountId,
    folderId: folder.id,
    convInSId: convInS.id,
    convOutSId: convOutS.id,
    convRaisedId: convRaised.id,
    standalonePrivId: standalonePriv.item_id,
    standaloneSecInSId: standaloneSecInS.item_id,
    standaloneSecOutSId: standaloneSecOutS.item_id,
    standaloneRaisedId: standaloneRaised.item_id,
    convInSPrivId: convInSPriv.item_id,
    convInSSecId: convInSSec.item_id,
    convOutSPrivId: convOutSPriv.item_id,
    convOutSSecId: convOutSSec.item_id,
    raisedChatItemId: raisedChatItem.item_id,
    raisedChatReplyId: raisedChatReply.item_id,
    attInSId: attInS.item_id,
    attOutSId: attOutS.item_id,
    allItemIds: [...unitByItemId.keys()],
    unitByItemId,
    unitByChunkId,
    allowedSetS,
    fullSecureUnits,
    outOfSCanaries: [standaloneSecOutSCanary, convOutSSecCanary],
    raisedCanaries: [standaloneRaisedCanary, raisedChatCanary],
  };
}
