// Pure ImportSettledItemInput and single-item UpsertChunkInput builders
// (Rule 12: each v1 chunk keeps its one item; Secret stripped to keys only; partial -> ready).

import {
  LEVEL_SECRET,
  MEDIA_SHA256_RE,
  type ImportSettledItemInput,
  type ItemOriginal,
  type UpsertChunkInput,
} from '@olympus/memory-core';
import type { MigratedItem, MigratedItemSettlement, MigratedSourceBatch } from '../read/index.ts';
import { mapV1ExtractError } from './originals.ts';
import type { ResolvedItemSender } from './people.ts';
import { decideChunkVector, type VectorCarryPolicy } from './vectors.ts';

function buildChunksInput(
  settlement: MigratedItemSettlement,
  vectorPolicy: VectorCarryPolicy,
): readonly UpsertChunkInput[] | undefined {
  if (settlement.chunks.length === 0) return undefined;
  return settlement.chunks.map((chunk): UpsertChunkInput => {
    const vec = decideChunkVector(chunk, vectorPolicy);
    const mediaSha =
      chunk.media_sha256 && MEDIA_SHA256_RE.test(chunk.media_sha256.toLowerCase())
        ? chunk.media_sha256.toLowerCase()
        : undefined;
    return {
      chunk_index: chunk.chunk_index,
      start_char: chunk.start_char,
      end_char: chunk.end_char,
      text: chunk.text,
      text_hash: chunk.text_hash,
      index_version: vectorPolicy.indexVersion,
      ...(mediaSha ? { media_sha256: mediaSha } : {}),
      ...(vec.carry
        ? {
            embedding: vec.embedding,
            embedding_model: vec.embeddingModel,
            embedding_dim: vec.embeddingDim,
          }
        : {}),
    };
  });
}

export function orderBatchItems(
  items: readonly MigratedItem[],
  settlements: readonly MigratedItemSettlement[],
) {
  const indexByExt = new Map<string, number>();
  for (let i = 0; i < items.length; i += 1) indexByExt.set(items[i]!.external_id, i);
  const visited = new Set<number>();
  const visiting = new Set<number>();
  const ordered: { idx: number; item: MigratedItem; settlement: MigratedItemSettlement }[] = [];
  const visit = (i: number): void => {
    if (visited.has(i) || visiting.has(i)) return;
    visiting.add(i);
    const parentExt = items[i]!.parent_external_id;
    const parentIdx = parentExt ? indexByExt.get(parentExt) : undefined;
    if (parentIdx !== undefined) visit(parentIdx);
    visiting.delete(i);
    visited.add(i);
    ordered.push({ idx: i, item: items[i]!, settlement: settlements[i]! });
  };
  for (let i = 0; i < items.length; i += 1) visit(i);
  return ordered;
}

export function buildSettledItemInput(params: {
  readonly accountId: string;
  readonly batch: MigratedSourceBatch;
  readonly item: MigratedItem;
  readonly settlement: MigratedItemSettlement;
  readonly parentItemId: string | null;
  readonly convId: string | null;
  readonly folderIds: readonly string[];
  readonly sender: ResolvedItemSender;
  readonly vectorPolicy: VectorCarryPolicy;
  readonly originalInput: ItemOriginal | null | undefined;
}): ImportSettledItemInput {
  const { item, settlement, parentItemId } = params;
  const isSecret = settlement.secret_tombstone || settlement.tier === LEVEL_SECRET;
  const isDeleted = !isSecret && item.status === 'deleted';
  const base = {
    account_id: params.accountId,
    source: params.batch.source,
    part: params.batch.part,
    external_id: item.external_id,
    media_kind: item.media_kind ?? 'text',
    authored_at: item.authored_at ?? null,
    saved_at: item.saved_at,
    settled_tier: isSecret ? LEVEL_SECRET : settlement.tier,
    settled_tier_source: settlement.tier_source,
  };
  if (isSecret) {
    return {
      ...base,
      status: 'live',
      title: null,
      body_text: null,
      body_hash: null,
      canonical_url: null,
      metadata_json: '{}',
      original: null,
      extract_status: 'skipped',
      extract_partial: false,
      extract_error: null,
    };
  }
  if (isDeleted) {
    return {
      ...base,
      ...(parentItemId ? { parent_item_id: parentItemId } : {}),
      status: 'deleted',
      deleted_at: item.saved_at || Date.now(),
      title: null,
      body_text: null,
      body_hash: null,
      metadata_json: '{}',
      original: null,
    };
  }
  const isPartial = settlement.extract_partial === true;
  const extractError = isPartial ? null : mapV1ExtractError(settlement.extract_error);
  const chunks =
    item.body_text !== null && item.body_text !== undefined
      ? buildChunksInput(settlement, params.vectorPolicy)
      : undefined;
  return {
    ...base,
    ...(parentItemId ? { parent_item_id: parentItemId } : {}),
    ...(params.convId ? { conversation_id: params.convId } : {}),
    ...(item.message_kind ? { message_kind: item.message_kind } : {}),
    ...(item.title !== undefined ? { title: item.title } : {}),
    ...(params.sender.senderIdentityId
      ? { sender_identity_id: params.sender.senderIdentityId }
      : {}),
    ...(params.sender.isFromMe ? { is_from_me: true } : {}),
    ...(item.sender?.forwarded_from ? { forwarded_from: item.sender.forwarded_from } : {}),
    ...(item.sender?.quoted_author ? { quoted_author: item.sender.quoted_author } : {}),
    ...(item.canonical_url !== undefined ? { canonical_url: item.canonical_url } : {}),
    ...(item.body_text !== undefined ? { body_text: item.body_text } : {}),
    ...(item.saved_at_estimated ? { saved_at_estimated: true } : {}),
    status: 'live',
    extract_status: isPartial ? 'ready' : settlement.extract_status,
    ...(isPartial ? { extract_partial: true } : {}),
    ...(extractError !== null ? { extract_error: extractError } : {}),
    ...(item.metadata ? { metadata_json: JSON.stringify(item.metadata) } : {}),
    ...(params.folderIds.length > 0 ? { folder_ids: params.folderIds } : {}),
    ...(params.sender.people.length > 0 ? { people: params.sender.people } : {}),
    ...(item.reply_to_external_ids?.length
      ? { reply_to_external_ids: item.reply_to_external_ids }
      : {}),
    ...(chunks ? { chunks } : {}),
    ...(params.originalInput !== undefined ? { original: params.originalInput } : {}),
  };
}
