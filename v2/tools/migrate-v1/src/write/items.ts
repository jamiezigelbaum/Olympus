// Batch item, folder, and conversation writer (Plan 12 step 2, Amendments 25, 37, 42 & 47).

import {
  LEVEL_SECRET,
  LEVEL_SECURE,
  type Account,
  type ImportedItemInspection,
  type ImportedItemKey,
  type ItemOriginal,
  type Limits,
  type Store,
} from '@olympus/memory-core';
import type {
  MigratedItem,
  MigratedItemSettlement,
  MigratedOwnerRule,
  MigratedSourceBatch,
} from '../read/index.ts';
import { buildSettledItemInput, orderBatchItems } from './item-input.ts';
import { hasPlacedOriginal, placeKeptOriginal, statRegularFile } from './originals.ts';
import { deterministicId, resolveItemSender, type ResolvedItemSender } from './people.ts';
import {
  orderBatchFolders,
  upsertFolderWithAncestry,
  writeConversationOwnerRules,
  writeItemOwnerRules,
} from './rules.ts';
import type { MigrationCounts } from './types.ts';
import { decideChunkVector, type VectorCarryPolicy } from './vectors.ts';

export interface BatchWriteContext {
  readonly store: Store;
  readonly dataDir: string;
  readonly limits: Limits;
  readonly accounts: Map<string, Account>;
  readonly preExistingAccountIds: ReadonlySet<string>;
  readonly seenFolderIds: Set<string>;
  readonly ownerRules: readonly MigratedOwnerRule[];
  readonly vectorPolicy: VectorCarryPolicy;
  readonly counts: MigrationCounts;
  readonly failureCodes: Set<string>;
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
  if (item.body_text && item.body_text.length > 0 && !h.text) return false;
  if (settlement.chunks.length > 0 && !h.pieces) return false;
  const expectedCarriedVectors = settlement.chunks.filter(
    (c) => decideChunkVector(c, vectorPolicy).carry,
  ).length;
  return h.vector_count >= expectedCarriedVectors;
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
  if (outcome === 'failed') {
    ctx.counts.originalsFailed += 1;
    ctx.failureCodes.add('original_place_failed');
  }
  return false;
}

async function ensureOriginalForSettledItem(
  ctx: BatchWriteContext,
  accountId: string,
  settlement: MigratedItemSettlement,
  existing: ImportedItemInspection | null,
): Promise<number> {
  if (!settlement.original_path || !existing) return 0;
  if (
    settlement.secret_tombstone ||
    settlement.tier === LEVEL_SECRET ||
    existing.tier === LEVEL_SECRET
  ) {
    ctx.counts.originalsSkippedSecret += 1;
    return 0;
  }
  if (existing.status !== 'live' || hasPlacedOriginal(ctx.dataDir, accountId, existing.item_id)) {
    return 0;
  }
  const sizeBytes = statRegularFile(settlement.original_path);
  if (sizeBytes === null) {
    ctx.counts.originalsMissing += 1;
    return 0;
  }
  const placed = await placeOriginalIfPresent(
    ctx,
    accountId,
    existing.item_id,
    settlement.original_path,
    sizeBytes,
  );
  return placed ? 1 : 0;
}

async function ensureSettledPostWrites(
  ctx: BatchWriteContext,
  accountId: string,
  batch: MigratedSourceBatch,
  settlement: MigratedItemSettlement,
  existing: ImportedItemInspection | null,
): Promise<number> {
  let writes = await ensureOriginalForSettledItem(ctx, accountId, settlement, existing);
  if (existing) {
    const isSecret =
      settlement.secret_tombstone ||
      settlement.tier === LEVEL_SECRET ||
      existing.tier === LEVEL_SECRET;
    writes += await writeItemOwnerRules(
      ctx.store,
      ctx.ownerRules,
      batch,
      settlement.external_id,
      existing.item_id,
      settlement.v1_parity.min_expected_level,
      isSecret,
    );
  }
  return writes;
}

async function ensureMissingOriginals(
  ctx: BatchWriteContext,
  accountId: string,
  batch: MigratedSourceBatch,
  existingRows: readonly (ImportedItemInspection | null)[],
): Promise<number> {
  let writes = 0;
  for (let i = 0; i < batch.settlements.length; i += 1) {
    writes += await ensureSettledPostWrites(
      ctx,
      accountId,
      batch,
      batch.settlements[i]!,
      existingRows[i] ?? null,
    );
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
    writes += await ensureMissingOriginals(ctx, account.id, batch, existingRows);
    return { accountId: account.id, writes, preInspected: writes === 0 ? existingRows : null };
  }

  const convIds = new Map<string, string>();
  const folderIds = new Map<string, string>();
  const accountExisted = ctx.preExistingAccountIds.has(account.id);
  const batchItemIds = new Map<string, string>();
  for (let i = 0; i < existingRows.length; i += 1) {
    const row = existingRows[i];
    if (row) batchItemIds.set(batch.settlements[i]!.external_id, row.item_id);
  }
  const senderCache = new Map<string, ResolvedItemSender>();
  const deferredOriginals: {
    readonly itemId: string;
    readonly path: string;
    readonly sizeBytes: number;
  }[] = [];
  const settledNeedingOriginals: {
    readonly settlement: MigratedItemSettlement;
    readonly existing: ImportedItemInspection | null;
  }[] = [];

  await ctx.store.withWriteBatch(async (tx) => {
    for (const conv of batch.batch.conversations ?? []) {
      const existing = await tx.findConversation(account.id, conv.external_id);
      let convId: string;
      if (existing && (!conv.title || existing.title === conv.title)) {
        convId = existing.id;
      } else {
        const row = await tx.upsertConversation({
          id: existing?.id ?? deterministicId('conv', account.id, conv.external_id),
          account_id: account.id,
          external_id: conv.external_id,
          kind: conv.kind,
          title: conv.title,
          ...(conv.alias_external_ids ? { alias_external_ids: conv.alias_external_ids } : {}),
          ...(conv.metadata ? { metadata_json: JSON.stringify(conv.metadata) } : {}),
        });
        convId = row.id;
        writes += 1;
      }
      convIds.set(conv.external_id, convId);
      writes += await writeConversationOwnerRules(
        tx,
        ctx.ownerRules,
        batch,
        conv,
        convId,
        existing ? LEVEL_SECURE : undefined,
      );
    }

    for (const folder of orderBatchFolders(batch.batch.folders ?? [])) {
      writes += await upsertFolderWithAncestry(
        tx,
        ctx.ownerRules,
        account.id,
        batch,
        folder,
        folderIds,
        ctx.seenFolderIds,
        accountExisted,
      );
    }

    for (const { idx, item, settlement } of orderBatchItems(items, batch.settlements)) {
      const existing = existingRows[idx] ?? null;
      if (isItemAlreadySettled(existing, item, settlement, ctx.vectorPolicy)) {
        if (existing) {
          const isSecret =
            settlement.secret_tombstone ||
            settlement.tier === LEVEL_SECRET ||
            existing.tier === LEVEL_SECRET;
          writes += await writeItemOwnerRules(
            tx,
            ctx.ownerRules,
            batch,
            settlement.external_id,
            existing.item_id,
            settlement.v1_parity.min_expected_level,
            isSecret,
          );
        }
        if (settlement.original_path) {
          settledNeedingOriginals.push({ settlement, existing });
        }
        continue;
      }
      const isSecret = settlement.secret_tombstone || settlement.tier === LEVEL_SECRET;
      const isDeleted = !isSecret && item.status === 'deleted';

      let parentItemId: string | null = null;
      if (item.parent_external_id) {
        parentItemId = batchItemIds.get(item.parent_external_id) ?? null;
        if (parentItemId === null) {
          const [parentRow] = await tx.inspectImportedItems([
            {
              account_id: account.id,
              source: batch.source,
              part: batch.part,
              external_id: item.parent_external_id,
            },
          ]);
          // If the parent is genuinely absent in v1 (orphan attachment), detach cleanly
          // rather than crashing with ParentItemNotFoundError.
          parentItemId = parentRow?.item_id ?? null;
          if (parentItemId !== null) batchItemIds.set(item.parent_external_id, parentItemId);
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
        if (item.conversation_external_id) {
          const cachedConv = convIds.get(item.conversation_external_id);
          if (cachedConv !== undefined) {
            convId = cachedConv;
          } else {
            const foundConv =
              (await tx.findConversation(account.id, item.conversation_external_id))?.id ?? null;
            if (foundConv !== null) convIds.set(item.conversation_external_id, foundConv);
            convId = foundConv;
          }
        }
        itemFolderIds = (item.folder_external_ids ?? [])
          .map((fid) => folderIds.get(fid))
          .filter((id): id is string => id !== undefined);
        if (item.sender && item.sender.identities.length > 0) {
          const sKey = `${item.sender.is_from_me ? '1' : '0'}\0${item.sender.identities.map((i) => `${i.kind}:${i.value_norm}`).join('\0')}`;
          const cachedSender = senderCache.get(sKey);
          if (cachedSender) {
            sender = cachedSender;
          } else {
            const resolved = await resolveItemSender(tx, batch.source, item.sender, ctx.ownerRules);
            writes += resolved.writes;
            sender = { ...resolved, writes: 0 };
            senderCache.set(sKey, sender);
          }
        }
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
      const receipt = await tx.importSettledItem(input);
      batchItemIds.set(item.external_id, receipt.item_id);
      writes += 1;
      writes += await writeItemOwnerRules(
        tx,
        ctx.ownerRules,
        batch,
        item.external_id,
        receipt.item_id,
        settlement.v1_parity.min_expected_level,
        isSecret || receipt.tier === LEVEL_SECRET,
      );

      if (pendingOriginal) {
        if (receipt.tier === LEVEL_SECRET) ctx.counts.originalsSkippedSecret += 1;
        else if (receipt.original === 'local') {
          deferredOriginals.push({
            itemId: receipt.item_id,
            path: pendingOriginal.path,
            sizeBytes: pendingOriginal.sizeBytes,
          });
        }
      }
    }
  });

  for (const { settlement, existing } of settledNeedingOriginals) {
    writes += await ensureOriginalForSettledItem(ctx, account.id, settlement, existing);
  }
  for (const orig of deferredOriginals) {
    await placeOriginalIfPresent(ctx, account.id, orig.itemId, orig.path, orig.sizeBytes);
  }

  return { accountId: account.id, writes, preInspected: null };
}
