// Batch item, folder, and conversation writer (Plan 12 step 2, Amendments 25, 37, 42 & 47).

import {
  LEVEL_SECRET,
  type Account,
  type ImportedItemInspection,
  type ImportedItemKey,
  type ItemOriginal,
  type Limits,
  type Store,
} from '@olympus/memory-core';
import type { MigratedItem, MigratedItemSettlement, MigratedSourceBatch } from '../read/index.ts';
import { buildSettledItemInput } from './item-input.ts';
import { hasPlacedOriginal, placeKeptOriginal, statRegularFile } from './originals.ts';
import { deterministicId, resolveItemSender, type ResolvedItemSender } from './people.ts';
import type { MigrationCounts } from './types.ts';
import { decideChunkVector, type VectorCarryPolicy } from './vectors.ts';

export interface BatchWriteContext {
  readonly store: Store;
  readonly dataDir: string;
  readonly limits: Limits;
  readonly accounts: Map<string, Account>;
  readonly vectorPolicy: VectorCarryPolicy;
  readonly counts: MigrationCounts;
  readonly onV1Open?: (path: string) => void;
}

const EMPTY_SENDER: ResolvedItemSender = {
  senderIdentityId: null,
  isFromMe: false,
  people: [],
  writes: 0,
};

export function accountKey(source: string, part: string, externalAccountId: string): string {
  return `${source}\0${part}\0${externalAccountId}`;
}

export async function inspectKeysPaged(
  store: Store,
  limits: Limits,
  keys: readonly ImportedItemKey[],
): Promise<readonly (ImportedItemInspection | null)[]> {
  if (keys.length === 0) return [];
  const out: (ImportedItemInspection | null)[] = [];
  for (let offset = 0; offset < keys.length; offset += limits.STORE_PAGE_ROWS) {
    out.push(
      ...(await store.inspectImportedItems(keys.slice(offset, offset + limits.STORE_PAGE_ROWS))),
    );
  }
  return out;
}

function orderBatchItems(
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

function isItemAlreadySettled(
  existing: ImportedItemInspection | null,
  item: MigratedItem,
  settlement: MigratedItemSettlement,
  vectorPolicy: VectorCarryPolicy,
): boolean {
  if (!existing) return false;
  const h = existing.holds;
  const holdsNothing = !h.text && !h.pieces && !h.vectors && !h.search_rows;
  if (settlement.secret_tombstone || settlement.tier === LEVEL_SECRET) {
    return existing.tier === LEVEL_SECRET && holdsNothing;
  }
  if (item.status === 'deleted') {
    return existing.status === 'deleted' && existing.tier !== LEVEL_SECRET && holdsNothing;
  }
  if (existing.status !== 'live' || existing.tier < settlement.tier) return false;
  if (settlement.chunks.length > 0 && !h.pieces) return false;
  return !settlement.chunks.some((c) => decideChunkVector(c, vectorPolicy).carry) || h.vectors;
}

async function ensureAccount(ctx: BatchWriteContext, batch: MigratedSourceBatch) {
  const key = accountKey(batch.source, batch.part, batch.account_external_id);
  const existing = ctx.accounts.get(key);
  if (existing && (batch.config_json === undefined || existing.config_json === batch.config_json)) {
    return { account: existing, writes: 0 };
  }
  const account = await ctx.store.upsertAccount({
    id:
      existing?.id ?? deterministicId('acct', batch.source, batch.part, batch.account_external_id),
    source: batch.source,
    part: batch.part,
    external_account_id: batch.account_external_id,
    display_name: `${batch.source}:${batch.account_external_id}`,
    ...(batch.config_json !== undefined ? { config_json: batch.config_json } : {}),
  });
  ctx.accounts.set(key, account);
  return { account, writes: 1 };
}

async function placeOriginalIfPresent(
  ctx: BatchWriteContext,
  accountId: string,
  itemId: string,
  originalPath: string,
  sizeBytes: number,
): Promise<boolean> {
  const outcome = await placeKeptOriginal(
    ctx.store,
    ctx.dataDir,
    accountId,
    itemId,
    originalPath,
    sizeBytes,
    ctx.onV1Open,
  );
  if (outcome === 'placed') {
    ctx.counts.originalsCopied += 1;
    return true;
  }
  return false;
}

async function ensureMissingOriginals(
  ctx: BatchWriteContext,
  accountId: string,
  settlements: readonly MigratedItemSettlement[],
  existingRows: readonly (ImportedItemInspection | null)[],
): Promise<number> {
  let writes = 0;
  for (let i = 0; i < settlements.length; i += 1) {
    const settlement = settlements[i]!;
    const existing = existingRows[i];
    if (!settlement.original_path || !existing) continue;
    if (settlement.secret_tombstone || settlement.tier === LEVEL_SECRET) {
      ctx.counts.originalsSkippedSecret += 1;
      continue;
    }
    if (existing.status !== 'live' || hasPlacedOriginal(ctx.dataDir, accountId, existing.item_id)) {
      continue;
    }
    const sizeBytes = statRegularFile(settlement.original_path);
    if (sizeBytes === null) {
      ctx.counts.originalsMissing += 1;
      continue;
    }
    if (
      await placeOriginalIfPresent(
        ctx,
        accountId,
        existing.item_id,
        settlement.original_path,
        sizeBytes,
      )
    ) {
      writes += 1;
    }
  }
  return writes;
}

export async function writeSourceBatch(
  ctx: BatchWriteContext,
  batch: MigratedSourceBatch,
): Promise<{
  readonly accountId: string;
  readonly writes: number;
  readonly preInspected: readonly (ImportedItemInspection | null)[] | null;
}> {
  const { account, writes: acctWrites } = await ensureAccount(ctx, batch);
  let writes = acctWrites;
  const items = batch.batch.items;
  const keys: ImportedItemKey[] = batch.settlements.map((s) => ({
    account_id: account.id,
    source: batch.source,
    part: batch.part,
    external_id: s.external_id,
  }));
  const existingRows = await inspectKeysPaged(ctx.store, ctx.limits, keys);

  if (
    items.every((item, i) =>
      isItemAlreadySettled(existingRows[i] ?? null, item, batch.settlements[i]!, ctx.vectorPolicy),
    )
  ) {
    writes += await ensureMissingOriginals(ctx, account.id, batch.settlements, existingRows);
    return { accountId: account.id, writes, preInspected: writes === 0 ? existingRows : null };
  }

  const convIds = new Map<string, string>();
  for (const conv of batch.batch.conversations ?? []) {
    const existing = await ctx.store.findConversation(account.id, conv.external_id);
    if (existing && (!conv.title || existing.title === conv.title)) {
      convIds.set(conv.external_id, existing.id);
    } else {
      const row = await ctx.store.upsertConversation({
        id: existing?.id ?? deterministicId('conv', account.id, conv.external_id),
        account_id: account.id,
        external_id: conv.external_id,
        kind: conv.kind,
        title: conv.title,
        ...(conv.alias_external_ids ? { alias_external_ids: conv.alias_external_ids } : {}),
        ...(conv.metadata ? { metadata_json: JSON.stringify(conv.metadata) } : {}),
      });
      convIds.set(conv.external_id, row.id);
      writes += 1;
    }
  }

  const folderIds = new Map<string, string>();
  for (const folder of batch.batch.folders ?? []) {
    const grouping = folder.grouping_kind ?? 'folder';
    const row = await ctx.store.upsertFolder({
      id: deterministicId('fld', account.id, grouping, folder.external_id),
      account_id: account.id,
      external_id: folder.external_id,
      grouping_kind: grouping,
      name: folder.name,
      ...(folder.path !== undefined ? { path: folder.path } : {}),
      ...(folder.sync_mode !== undefined ? { sync_mode: folder.sync_mode } : {}),
      ...(folder.metadata ? { metadata_json: JSON.stringify(folder.metadata) } : {}),
    });
    folderIds.set(folder.external_id, row.id);
    writes += 1;
  }

  const batchItemIds = new Map<string, string>();
  for (let i = 0; i < existingRows.length; i += 1) {
    const row = existingRows[i];
    if (row) batchItemIds.set(batch.settlements[i]!.external_id, row.item_id);
  }

  for (const { idx, item, settlement } of orderBatchItems(items, batch.settlements)) {
    if (isItemAlreadySettled(existingRows[idx] ?? null, item, settlement, ctx.vectorPolicy)) {
      continue;
    }
    const isSecret = settlement.secret_tombstone || settlement.tier === LEVEL_SECRET;
    const isDeleted = !isSecret && item.status === 'deleted';

    let parentItemId: string | null = null;
    if (item.parent_external_id) {
      parentItemId = batchItemIds.get(item.parent_external_id) ?? null;
      if (parentItemId === null) {
        const [parentRow] = await ctx.store.inspectImportedItems([
          {
            account_id: account.id,
            source: batch.source,
            part: batch.part,
            external_id: item.parent_external_id,
          },
        ]);
        parentItemId = parentRow?.item_id ?? null;
      }
    }

    let originalInput: ItemOriginal | null | undefined;
    let pendingOriginal: { readonly path: string; readonly sizeBytes: number } | null = null;
    if (settlement.original_path) {
      if (isSecret) {
        ctx.counts.originalsSkippedSecret += 1;
        originalInput = null;
      } else if (!isDeleted) {
        const sizeBytes = statRegularFile(settlement.original_path);
        if (sizeBytes === null) {
          ctx.counts.originalsMissing += 1;
        } else {
          originalInput = {
            kind: 'local',
            mime_type: settlement.mime_type ?? 'application/octet-stream',
            size_bytes: settlement.size_bytes ?? sizeBytes,
          };
          pendingOriginal = { path: settlement.original_path, sizeBytes };
        }
      }
    }

    let convId: string | null = null;
    let itemFolderIds: readonly string[] = [];
    let sender = EMPTY_SENDER;
    if (!isSecret && !isDeleted) {
      convId = item.conversation_external_id
        ? (convIds.get(item.conversation_external_id) ??
          (await ctx.store.findConversation(account.id, item.conversation_external_id))?.id ??
          null)
        : null;
      itemFolderIds = (item.folder_external_ids ?? [])
        .map((fid) => folderIds.get(fid))
        .filter((id): id is string => id !== undefined);
      sender = await resolveItemSender(ctx.store, batch.source, item.sender);
      writes += sender.writes;
    }

    const input = buildSettledItemInput({
      accountId: account.id,
      batch,
      item,
      settlement,
      parentItemId,
      convId,
      folderIds: itemFolderIds,
      sender,
      vectorPolicy: ctx.vectorPolicy,
      originalInput,
    });
    const receipt = await ctx.store.importSettledItem(input);
    batchItemIds.set(item.external_id, receipt.item_id);
    writes += 1;

    if (pendingOriginal) {
      if (receipt.tier === LEVEL_SECRET) ctx.counts.originalsSkippedSecret += 1;
      else if (receipt.original === 'local') {
        await placeOriginalIfPresent(
          ctx,
          account.id,
          receipt.item_id,
          pendingOriginal.path,
          pendingOriginal.sizeBytes,
        );
      }
    }
  }

  return { accountId: account.id, writes, preInspected: null };
}
