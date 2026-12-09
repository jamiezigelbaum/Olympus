// Archive fixture for metadata-only ReadScope conformance (L0 Amendment 30, parts A & B).
// Split from conformance/store-metadata-scope.ts to stay well under the Rule 8 800-line ceiling.

import { expect } from '../../../testkit.ts';
import type { ScopedItem, Store } from '../src/contracts/store.ts';
import { LEVEL_PRIVATE, LEVEL_SECURE } from '../src/types.ts';
import { makeEmbeddedChunk } from './store-isolation.ts';
import { canonicalBytes } from './store-scope-units-fixture.ts';
import type { StoreCoreHelpers } from './store.ts';

export const SHARED_META_SEARCH_TOKEN = 'A30_META_SCOPE_SHARED_QUERY';

export interface MetadataScopeArchive {
  readonly accountId: string;
  readonly folderId: string;
  readonly convMixedId: string;
  readonly convPrivId: string;
  readonly privDocId: string;
  readonly secDocId: string;
  readonly convMixedPrivId: string;
  readonly convMixedSecId: string;
  readonly convPrivFirstId: string;
  readonly convPrivReplyId: string;
  readonly attPrivId: string;
  readonly emptyBodyId: string;
  readonly allItemIds: readonly string[];
  readonly chunkedItemIds: readonly string[];
  readonly allContentMarkers: readonly string[];
}

export function blankScopedItem(item: ScopedItem): ScopedItem {
  return {
    ...item,
    body_text: null,
    content_withheld: true,
  };
}

export function assertNoContentMarkers(
  value: unknown,
  markers: readonly string[],
  label: string,
): void {
  const bytes = canonicalBytes(value);
  for (const marker of markers) {
    if (bytes.includes(marker)) {
      throw new Error(`Metadata scope leaked content marker "${marker}" in ${label}`);
    }
  }
}

export async function seedMetadataScopeArchive(
  store: Store,
  helpers: StoreCoreHelpers,
): Promise<MetadataScopeArchive> {
  const { seedAccount, settlePrivateViaJudge } = helpers;
  const accountId = await seedAccount(store);
  await store.setActiveIndexVersion('v1');
  const baseTs = Date.UTC(2026, 11, 9, 8, 0);

  const folder = await store.upsertFolder({
    account_id: accountId,
    external_id: 'fld-a30-meta',
    grouping_kind: 'folder',
    name: 'A30_META_FOLDER',
    path: '/A30_META_FOLDER',
  });
  const convMixed = await store.upsertConversation({
    account_id: accountId,
    external_id: 'conv-a30-mixed',
    kind: 'group',
    title: 'A30_META_CHAT_MIXED',
  });
  const convPriv = await store.upsertConversation({
    account_id: accountId,
    external_id: 'conv-a30-priv',
    kind: 'dm',
    title: 'A30_META_CHAT_PRIV',
  });

  const markers: string[] = [];
  const mk = (tag: string): string => {
    const marker = `A30_CONTENT_MARKER_${tag}`;
    markers.push(marker);
    return marker;
  };

  const settleSecure = async (itemId: string, bodyHash: string): Promise<void> => {
    const res = await store.recordJudgeVerdict({
      item_id: itemId,
      judged_hash: bodyHash,
      level: LEVEL_SECURE,
      judge_version: 'conformance-a30',
      model: 'synthetic-judge',
    });
    expect(res.applied).toBe(true);
    expect(res.tier).toBe(LEVEL_SECURE);
  };

  const privDocBody = `${SHARED_META_SEARCH_TOKEN} ${mk('BODY_PRIV_DOC')}`;
  const privDoc = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a30-priv-doc',
    media_kind: 'document',
    title: 'A30_META_TITLE_PRIV_DOC',
    body_text: privDocBody,
    body_hash: 'h-a30-priv-doc',
    authored_at: baseTs + 1000,
    saved_at: baseTs + 1000,
    extract_status: 'ready',
    folder_ids: [folder.id],
    chunks: [
      makeEmbeddedChunk({
        id: 'ch-a30-priv-doc',
        chunk_index: 0,
        heading: mk('HEADING_PRIV_DOC'),
        text: `${privDocBody} ${mk('CHUNK_PRIV_DOC')}`,
        text_hash: 'ch-h-a30-priv-doc',
        vector: [0.99, 0.14, 0, 0],
      }),
    ],
  });
  await settlePrivateViaJudge(store, privDoc.item_id, 'h-a30-priv-doc');

  const secDocBody = `${SHARED_META_SEARCH_TOKEN} ${mk('BODY_SEC_DOC')}`;
  const secDoc = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a30-sec-doc',
    media_kind: 'document',
    title: 'A30_META_TITLE_SEC_DOC',
    body_text: secDocBody,
    body_hash: 'h-a30-sec-doc',
    authored_at: baseTs + 2000,
    saved_at: baseTs + 2000,
    extract_status: 'ready',
    folder_ids: [folder.id],
    chunks: [
      makeEmbeddedChunk({
        id: 'ch-a30-sec-doc',
        chunk_index: 0,
        heading: mk('HEADING_SEC_DOC'),
        text: `${secDocBody} ${mk('CHUNK_SEC_DOC')}`,
        text_hash: 'ch-h-a30-sec-doc',
        vector: [0.97, 0.24, 0, 0],
      }),
    ],
  });
  await settleSecure(secDoc.item_id, 'h-a30-sec-doc');

  const convMixedSecBody = `${SHARED_META_SEARCH_TOKEN} ${mk('BODY_MIXED_SEC')}`;
  const convMixedSec = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a30-mixed-sec',
    conversation_id: convMixed.id,
    media_kind: 'text',
    title: 'A30_META_TITLE_MIXED_SEC',
    body_text: convMixedSecBody,
    body_hash: 'h-a30-mixed-sec',
    authored_at: baseTs + 3000,
    saved_at: baseTs + 3000,
    extract_status: 'ready',
  });
  await settleSecure(convMixedSec.item_id, 'h-a30-mixed-sec');

  const convMixedPrivBody = `${SHARED_META_SEARCH_TOKEN} ${mk('BODY_MIXED_PRIV')}`;
  const convMixedPriv = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a30-mixed-priv',
    conversation_id: convMixed.id,
    media_kind: 'text',
    title: 'A30_META_TITLE_MIXED_PRIV',
    body_text: convMixedPrivBody,
    body_hash: 'h-a30-mixed-priv',
    authored_at: baseTs + 4000,
    saved_at: baseTs + 4000,
    extract_status: 'ready',
    reply_to_external_ids: ['a30-mixed-sec'],
  });
  await settlePrivateViaJudge(store, convMixedPriv.item_id, 'h-a30-mixed-priv');

  expect(
    (
      await store.replaceChunks({
        item_id: convMixedPriv.item_id,
        expected_body_hash: 'h-a30-mixed-priv',
        chunks: [
          makeEmbeddedChunk({
            id: 'ch-a30-mixed-stretch',
            last_item_id: convMixedSec.item_id,
            chunk_index: 0,
            heading: mk('HEADING_MIXED_STRETCH'),
            text: `${convMixedPrivBody}\n${convMixedSecBody} ${mk('CHUNK_MIXED_STRETCH')}`,
            text_hash: 'ch-h-a30-mixed',
            vector: [0.95, 0.31, 0, 0],
            members: [
              { item_id: convMixedPriv.item_id, body_hash: 'h-a30-mixed-priv' },
              { item_id: convMixedSec.item_id, body_hash: 'h-a30-mixed-sec' },
            ],
          }),
        ],
      })
    ).applied,
  ).toBe(true);

  const convPrivFirstBody = `${SHARED_META_SEARCH_TOKEN} ${mk('BODY_CONV_PRIV_1')}`;
  const convPrivFirst = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a30-priv-msg-1',
    conversation_id: convPriv.id,
    media_kind: 'text',
    title: 'A30_META_TITLE_CONV_PRIV_1',
    body_text: convPrivFirstBody,
    body_hash: 'h-a30-priv-msg-1',
    authored_at: baseTs + 5000,
    saved_at: baseTs + 5000,
    extract_status: 'ready',
    chunks: [
      makeEmbeddedChunk({
        id: 'ch-a30-priv-msg-1',
        chunk_index: 0,
        heading: mk('HEADING_CONV_PRIV_1'),
        text: `${convPrivFirstBody} ${mk('CHUNK_CONV_PRIV_1')}`,
        text_hash: 'ch-h-a30-priv-msg-1',
        vector: [0.93, 0.36, 0, 0],
      }),
    ],
  });
  await settlePrivateViaJudge(store, convPrivFirst.item_id, 'h-a30-priv-msg-1');

  const convPrivReplyBody = `${SHARED_META_SEARCH_TOKEN} ${mk('BODY_CONV_PRIV_2')}`;
  const convPrivReply = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a30-priv-msg-2',
    conversation_id: convPriv.id,
    media_kind: 'text',
    title: 'A30_META_TITLE_CONV_PRIV_2',
    body_text: convPrivReplyBody,
    body_hash: 'h-a30-priv-msg-2',
    authored_at: baseTs + 6000,
    saved_at: baseTs + 6000,
    extract_status: 'ready',
    reply_to_external_ids: ['a30-priv-msg-1'],
    chunks: [
      makeEmbeddedChunk({
        id: 'ch-a30-priv-msg-2',
        chunk_index: 0,
        heading: mk('HEADING_CONV_PRIV_2'),
        text: `${convPrivReplyBody} ${mk('CHUNK_CONV_PRIV_2')}`,
        text_hash: 'ch-h-a30-priv-msg-2',
        vector: [0.91, 0.41, 0, 0],
      }),
    ],
  });
  await settlePrivateViaJudge(store, convPrivReply.item_id, 'h-a30-priv-msg-2');

  const attPrivBody = `${SHARED_META_SEARCH_TOKEN} ${mk('BODY_ATT_PRIV')}`;
  const attPriv = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a30-att-priv',
    parent_item_id: privDoc.item_id,
    media_kind: 'document',
    title: 'A30_META_TITLE_ATT_PRIV.pdf',
    body_text: attPrivBody,
    body_hash: 'h-a30-att-priv',
    saved_at: baseTs + 1500,
    extract_status: 'ready',
    chunks: [
      makeEmbeddedChunk({
        id: 'ch-a30-att-priv',
        chunk_index: 0,
        heading: mk('HEADING_ATT_PRIV'),
        text: `${attPrivBody} ${mk('CHUNK_ATT_PRIV')}`,
        text_hash: 'ch-h-a30-att-priv',
        vector: [0.89, 0.45, 0, 0],
      }),
    ],
  });
  await settlePrivateViaJudge(store, attPriv.item_id, 'h-a30-att-priv');

  const emptyBody = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a30-empty-body',
    media_kind: 'document',
    title: 'A30_META_TITLE_EMPTY',
    body_text: null,
    body_hash: null,
    authored_at: baseTs + 7000,
    saved_at: baseTs + 7000,
    extract_status: 'pending',
    folder_ids: [folder.id],
  });
  await store.upsertOwnerRule({
    target_kind: 'item',
    target_id: emptyBody.item_id,
    rule_kind: 'tier',
    tier: LEVEL_PRIVATE,
    source_origin: 'dashboard',
  });

  const allItemIds = [
    privDoc.item_id,
    secDoc.item_id,
    convMixedSec.item_id,
    convMixedPriv.item_id,
    convPrivFirst.item_id,
    convPrivReply.item_id,
    attPriv.item_id,
    emptyBody.item_id,
  ];
  const chunkedItemIds = [
    privDoc.item_id,
    secDoc.item_id,
    convMixedPriv.item_id,
    convPrivFirst.item_id,
    convPrivReply.item_id,
    attPriv.item_id,
  ];

  return {
    accountId,
    folderId: folder.id,
    convMixedId: convMixed.id,
    convPrivId: convPriv.id,
    privDocId: privDoc.item_id,
    secDocId: secDoc.item_id,
    convMixedPrivId: convMixedPriv.item_id,
    convMixedSecId: convMixedSec.item_id,
    convPrivFirstId: convPrivFirst.item_id,
    convPrivReplyId: convPrivReply.item_id,
    attPrivId: attPriv.item_id,
    emptyBodyId: emptyBody.item_id,
    allItemIds,
    chunkedItemIds,
    allContentMarkers: markers,
  };
}
