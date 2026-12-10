// Content-free parity verification strictly through Store.inspectImportedItems(keys)
// (Plan 12 step 6, P15, L0 Amendment 47 part 2). Holds ids, counts, levels, and codes only.

import {
  LEVEL_SECRET,
  type ImportedItemInspection,
  type ImportedItemKey,
  type Limits,
  type Store,
} from '@olympus/memory-core';
import type { MigratedSourceBatch } from '../read/index.ts';
import { inspectKeysPaged } from '../write/items.ts';
import type { MigrationCounts, ParityRow } from '../write/types.ts';
import { decideChunkVector, type VectorCarryPolicy } from '../write/vectors.ts';

export interface ParityContext {
  readonly store: Store;
  readonly limits: Limits;
  readonly vectorPolicy: VectorCarryPolicy;
  readonly counts: MigrationCounts;
  readonly failureCodes: Set<string>;
  readonly onParityRow?: (row: ParityRow) => void;
}

export async function verifySourceBatch(
  ctx: ParityContext,
  accountId: string | null,
  batch: MigratedSourceBatch,
  preInspected: readonly (ImportedItemInspection | null)[] | null,
): Promise<boolean> {
  const { items } = batch.batch;
  const { settlements } = batch;
  if (settlements.length === 0) return true;

  let inspected: readonly (ImportedItemInspection | null)[];
  if (preInspected !== null) {
    inspected = preInspected;
  } else if (accountId === null) {
    inspected = settlements.map(() => null);
  } else {
    const keys: ImportedItemKey[] = settlements.map((s) => ({
      account_id: accountId,
      source: batch.source,
      part: batch.part,
      external_id: s.external_id,
    }));
    inspected = await inspectKeysPaged(ctx.store, ctx.limits, keys);
  }

  let ok = true;
  for (let i = 0; i < settlements.length; i += 1) {
    const item = items[i]!;
    const settlement = settlements[i]!;
    const row = inspected[i] ?? null;
    const v1Level = settlement.v1_parity.min_expected_level;
    const isSecret = v1Level === LEVEL_SECRET || settlement.secret_tombstone;
    const isDeleted = !isSecret && item.status === 'deleted';
    const codes: string[] = [];

    if (settlement.rejudge_pending) ctx.counts.rejudge += 1;
    if (settlement.ocr) ctx.counts.ocr += 1;
    if (
      !isSecret &&
      !isDeleted &&
      item.media_kind === 'audio' &&
      settlement.extract_status === 'ready' &&
      Boolean(item.body_text)
    ) {
      ctx.counts.transcripts += 1;
    }

    if (!isSecret && !isDeleted && settlement.chunks.length > 0) {
      let remainingDestVectors = row ? row.holds.vector_count : 0;
      const owedReasons = new Set<string>();
      for (const chunk of settlement.chunks) {
        const decision = decideChunkVector(chunk, ctx.vectorPolicy);
        if (decision.carry && remainingDestVectors > 0) {
          remainingDestVectors -= 1;
          ctx.counts.carriedVectors += 1;
          if (decision.epoch) {
            ctx.counts.vectorEpochs[decision.epoch] =
              (ctx.counts.vectorEpochs[decision.epoch] ?? 0) + 1;
          }
        } else {
          ctx.counts.owedVectors += 1;
          owedReasons.add(decision.carry ? 'vector_owed' : decision.reason);
        }
      }
      codes.push(...owedReasons);
    }

    let v2Id: string | null = null;
    let v2Level: number | null = null;
    if (row === null) {
      codes.push('missing_item');
      ctx.failureCodes.add('missing_item');
      ok = false;
    } else {
      v2Id = row.item_id;
      v2Level = row.tier;
      if (row.tier < v1Level) {
        codes.push('level_below_v1');
        ctx.failureCodes.add('level_below_v1');
        ok = false;
      }
      const h = row.holds;
      if (
        (isSecret || row.tier === LEVEL_SECRET) &&
        (h.text || h.pieces || h.vectors || h.search_rows)
      ) {
        codes.push('secret_content');
        ctx.failureCodes.add('secret_content');
        ok = false;
      }
    }

    ctx.onParityRow?.({
      source: batch.v1_source_id,
      v1Id: settlement.external_id,
      v2Id,
      v1Level,
      v2Level,
      codes,
    });
  }

  return ok;
}
