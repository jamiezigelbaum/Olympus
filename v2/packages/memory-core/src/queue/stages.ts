// Derived queue stage runners: screen, judge, and embed
// (Plan 3.2, 7, R9, P12, Amendments 2, 4, 5, 9).

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { accountOriginalPath } from '../account-files.ts';
import type { HelperTable } from '../connectors/helpers.ts';
import { orderByParent } from '../connectors/ingest.ts';
import type { ConnectorRegistryView } from '../connectors/registry.ts';
import type { SpendGuard } from '../connectors/spend.ts';
import type { Connector } from '../contracts/connector.ts';
import type { CredentialStore } from '../contracts/credential-store.ts';
import type { Extractor } from '../contracts/extractor.ts';
import { isModelCallError, type ModelRouter } from '../contracts/model-provider.ts';
import type { SortStage, SortStageItem } from '../contracts/sort-stage.ts';
import type { ExtractWorkLane, ScopedItem, Store, UpsertChunkInput } from '../contracts/store.ts';
import { JUDGE_SHORT_ITEM_MAX_CHARS } from '../contracts/store-types.ts';
import { walkPathUnderDataDir } from '../layout-walk.ts';
import type { Limits } from '../limits.ts';
import type { OwnedDir } from '../owned-dir.ts';
import { LEVEL_SECRET, type ReadScope, type WorkStage } from '../types.ts';
import { WorkerDiedError, type WorkerSupervisor } from './spawn.ts';
import type { PreparedChunkDraft, WorkerEmbedItem } from './worker.ts';

export interface StageContext {
  readonly store: Store;
  readonly models: ModelRouter;
  readonly extractors: readonly Extractor[];
  readonly sortStage: SortStage;
  readonly connectorRegistry: ConnectorRegistryView;
  readonly connectorsBySource?: ReadonlyMap<string, Connector>;
  readonly credentialStore: CredentialStore;
  readonly helpers?: HelperTable;
  readonly spendGuard?: SpendGuard;
  readonly limits: Limits;
  readonly elevatedScope: ReadScope;
  readonly dataDir?: string;
  readonly extractWorkDir?: OwnedDir;
  readonly nowMs: () => number;
  readonly supervisor: WorkerSupervisor;
  readonly signal: AbortSignal;
  readonly setStageInFlight: (stage: WorkStage, count: number) => void;
  readonly setExtractLaneInFlight?: (lane: ExtractWorkLane, count: number) => void;
  readonly recordCompleted?: (stage: WorkStage, count: number, durationMs: number) => void;
  readonly recordFailure: (itemId: string, stage: WorkStage, err: unknown) => Promise<void>;
  readonly onPreempted: () => void;
  readonly batchLimit?: () => number;
  readonly pickNextJudgePending?: () => Promise<readonly { readonly item_id: string }[]>;
  readonly pickNextEmbedPending?: (
    limit: number,
  ) => Promise<readonly { readonly item_id: string }[]>;
}

export async function loadPending(
  ctx: StageContext,
  stage: WorkStage,
  maxItems?: number,
): Promise<ScopedItem[]> {
  const baseLimit = ctx.batchLimit ? Math.max(1, ctx.batchLimit()) : ctx.limits.JUDGE_BATCH_SIZE;
  const limit = maxItems !== undefined ? Math.max(1, Math.min(baseLimit, maxItems)) : baseLimit;
  const pending = await ctx.store.nextPendingWork(stage, {
    limit,
    now_ms: ctx.nowMs(),
  });
  if (pending.length === 0) return [];
  const items = await ctx.store.getItems(
    ctx.elevatedScope,
    pending.map((p) => p.item_id),
  );
  return orderByParent(
    items,
    (i) => i.id,
    (i) => i.parent_item_id,
  );
}

export async function handleStageErr(
  ctx: StageContext,
  stage: WorkStage,
  ids: readonly string[],
  err: unknown,
): Promise<void> {
  if (err instanceof WorkerDiedError) return;
  if (isModelCallError(err) && err.kind === 'cancelled') {
    ctx.onPreempted();
    return;
  }
  if (!ctx.signal.aborted) {
    for (const id of ids) await ctx.recordFailure(id, stage, err);
  }
}

export async function withStageFlight(
  ctx: StageContext,
  stage: WorkStage,
  count: number,
  fn: () => Promise<void>,
): Promise<boolean> {
  ctx.setStageInFlight(stage, count);
  try {
    await fn();
  } finally {
    ctx.setStageInFlight(stage, 0);
  }
  return true;
}

export async function runScreenStage(ctx: StageContext): Promise<boolean> {
  const pending = await ctx.store.nextPendingWork('screen', {
    limit: ctx.limits.JUDGE_BATCH_SIZE,
    now_ms: ctx.nowMs(),
  });
  if (pending.length === 0) return false;
  return withStageFlight(ctx, 'screen', pending.length, async () => {
    for (const work of pending) {
      if (ctx.signal.aborted) break;
      try {
        await ctx.store.rescreenItem(work.item_id);
      } catch (err) {
        await ctx.recordFailure(work.item_id, 'screen', err);
      }
    }
  });
}

function toSortItem(item: ScopedItem): SortStageItem | null {
  if (
    item.status !== 'live' ||
    item.tier === LEVEL_SECRET ||
    item.tier_source !== 'pending' ||
    item.body_text === null ||
    item.body_hash === null
  ) {
    return null;
  }
  const meta = [
    item.resolved_sender?.display_name && `sender: ${item.resolved_sender.display_name}`,
    item.conversation_title && `conversation: ${item.conversation_title}`,
    item.folder_names.length > 0 && `folders: ${item.folder_names.join(', ')}`,
  ]
    .filter(Boolean)
    .join(' | ');
  return {
    item_id: item.id,
    body_hash: item.body_hash,
    title: item.title,
    body_text: item.body_text,
    source: item.source,
    media_kind: item.media_kind,
    ...(meta ? { metadata_summary: meta } : {}),
  };
}

export async function runJudgeStage(ctx: StageContext): Promise<boolean> {
  const picked = ctx.pickNextJudgePending ? await ctx.pickNextJudgePending() : null;
  const loaded =
    picked !== null
      ? picked.length > 0
        ? orderByParent(
            await ctx.store.getItems(
              ctx.elevatedScope,
              picked.map((p) => p.item_id),
            ),
            (i) => i.id,
            (i) => i.parent_item_id,
          )
        : []
      : await loadPending(ctx, 'judge');
  const inputs = loaded.map(toSortItem).filter((x): x is SortStageItem => x !== null);
  if (inputs.length === 0) return false;
  return withStageFlight(ctx, 'judge', inputs.length, async () => {
    const judgeOneByOne = async (list: readonly SortStageItem[]): Promise<boolean> => {
      for (const item of list) {
        if (ctx.signal.aborted) return false;
        const startedAt = ctx.nowMs();
        try {
          const res = await ctx.sortStage.sort([item], { signal: ctx.signal });
          let handled = false;
          for (const v of res.verdicts) {
            if (v.item_id !== item.item_id) continue;
            handled = true;
            await ctx.store.recordJudgeVerdict({ ...v, judged_at: ctx.nowMs() });
            ctx.recordCompleted?.('judge', 1, Math.max(1, ctx.nowMs() - startedAt));
          }
          for (const u of res.undecided) {
            if (u.item_id !== item.item_id) continue;
            handled = true;
            await ctx.recordFailure(u.item_id, 'judge', 'model_bad_output');
          }
          if (!handled) {
            await ctx.recordFailure(item.item_id, 'judge', 'model_bad_output');
          }
        } catch (err) {
          await handleStageErr(ctx, 'judge', [item.item_id], err);
          if (
            err instanceof WorkerDiedError ||
            (isModelCallError(err) && err.kind !== 'provider_error')
          ) {
            return false;
          }
        }
      }
      return true;
    };

    const shortItems = inputs.filter((i) => i.body_text.length <= JUDGE_SHORT_ITEM_MAX_CHARS);
    const longItems = inputs.filter((i) => i.body_text.length > JUDGE_SHORT_ITEM_MAX_CHARS);

    if (shortItems.length >= 2) {
      const startedAt = ctx.nowMs();
      try {
        const res = await ctx.sortStage.sort(shortItems, { signal: ctx.signal });
        const handled = new Set<string>();
        let verdictCount = 0;
        for (const v of res.verdicts) {
          if (handled.has(v.item_id)) continue;
          handled.add(v.item_id);
          verdictCount += 1;
          await ctx.store.recordJudgeVerdict({ ...v, judged_at: ctx.nowMs() });
        }
        if (verdictCount > 0) {
          ctx.recordCompleted?.('judge', verdictCount, Math.max(1, ctx.nowMs() - startedAt));
        }
        for (const u of res.undecided) {
          if (handled.has(u.item_id)) continue;
          handled.add(u.item_id);
          await ctx.recordFailure(u.item_id, 'judge', 'model_bad_output');
        }
        for (const item of shortItems) {
          if (!handled.has(item.item_id)) {
            await ctx.recordFailure(item.item_id, 'judge', 'model_bad_output');
          }
        }
      } catch (err) {
        if (err instanceof WorkerDiedError || (isModelCallError(err) && err.kind === 'cancelled')) {
          await handleStageErr(
            ctx,
            'judge',
            shortItems.map((i) => i.item_id),
            err,
          );
          return;
        }
        const ok = await judgeOneByOne(shortItems);
        if (!ok) return;
      }
    } else if (shortItems.length === 1) {
      const ok = await judgeOneByOne(shortItems);
      if (!ok) return;
    }

    if (!ctx.signal.aborted && longItems.length > 0) {
      await judgeOneByOne(longItems);
    }
  });
}

const BACKGROUND_EMBED_SLICE = 1; // number-ok: 1 chunk per background embed call so interactive search preempts promptly on CPU
const EMBED_BATCH_MAX_ITEMS = 1; // number-ok: 1 item per CPU-bound embed turn so extract and search stay responsive

export async function runEmbedStage(ctx: StageContext): Promise<boolean> {
  const pendingEmbed = ctx.pickNextEmbedPending
    ? await ctx.pickNextEmbedPending(EMBED_BATCH_MAX_ITEMS)
    : null;
  const loadedEmbed =
    pendingEmbed !== null
      ? pendingEmbed.length > 0
        ? orderByParent(
            await ctx.store.getItems(
              ctx.elevatedScope,
              pendingEmbed.map((p) => p.item_id),
            ),
            (i) => i.id,
            (i) => i.parent_item_id,
          )
        : []
      : await loadPending(ctx, 'embed', EMBED_BATCH_MAX_ITEMS);
  const items: WorkerEmbedItem[] = loadedEmbed
    .filter(
      (i) =>
        i.status === 'live' &&
        i.tier !== LEVEL_SECRET &&
        i.body_text !== null &&
        i.body_hash !== null,
    )
    .map((i) => ({
      item_id: i.id,
      account_id: i.account_id,
      conversation_id: i.conversation_id,
      media_kind: i.media_kind,
      body_text: i.body_text!,
      body_hash: i.body_hash!,
      timestamp_ms: i.authored_at ?? i.saved_at,
    }));
  if (items.length === 0) return false;
  const version = await ctx.store.getActiveIndexVersion();
  if (!version) return false;
  const itemsById = new Map(items.map((it) => [it.item_id, it]));
  const embedSpec = ctx.models.getActiveModel('embed');
  const canEmbedImages = Boolean(ctx.dataDir && embedSpec?.capabilities.image_embed === true);
  return withStageFlight(ctx, 'embed', items.length, async () => {
    try {
      await ctx.supervisor.prepareEmbed(
        {
          items,
          chunkTargetChars: ctx.limits.CHUNK_TARGET_CHARS,
          chunkOverlapChars: ctx.limits.CHUNK_OVERLAP_CHARS,
          chatStretchMaxMessages: ctx.limits.CHAT_STRETCH_MAX_MESSAGES,
          chatStretchMaxGapMs: ctx.limits.CHAT_STRETCH_MAX_GAP_MS,
        },
        async (drafts) => {
          // Group drafts by anchor item and commit each anchor immediately after embedding its
          // chunks, so preemption mid-batch never discards already-embedded items.
          const byAnchor = new Map<string, PreparedChunkDraft[]>();
          const draftMembers = new Set<string>();
          for (const d of drafts) {
            const list = byAnchor.get(d.anchorItemId) ?? [];
            list.push(d);
            byAnchor.set(d.anchorItemId, list);
            for (const m of d.members) draftMembers.add(m.item_id);
          }
          for (const it of items) {
            if (!draftMembers.has(it.item_id)) {
              if (it.body_text.trim().length === 0) {
                await ctx.store.recordExtractResult({
                  item_id: it.item_id,
                  extract_status: 'skipped',
                  extract_error: 'empty',
                  body_text: null,
                });
              } else {
                await ctx.recordFailure(it.item_id, 'embed', 'internal');
              }
            }
          }
          for (const [anchorId, anchorDrafts] of byAnchor) {
            const anchorStarted = ctx.nowMs();
            const vecs = new Map<
              string,
              { readonly id: string; readonly vector: Float32Array; readonly dim: number }
            >();
            let modelShortName = '';
            for (let i = 0; i < anchorDrafts.length; i += BACKGROUND_EMBED_SLICE) {
              const slice = anchorDrafts.slice(i, i + BACKGROUND_EMBED_SLICE);
              const res = await ctx.models.run(
                'embed',
                {
                  items: slice.map((d) => ({
                    id: d.embedId,
                    text: d.text,
                    task: 'document' as const,
                  })),
                },
                { signal: ctx.signal, priority: 'background' },
              );
              modelShortName = res.model_short_name;
              for (const v of res.output.vectors) vecs.set(v.id, v);
            }
            const chunks: UpsertChunkInput[] = [];
            const members = new Set<string>();
            for (const d of anchorDrafts) {
              const vec = vecs.get(d.embedId);
              if (!vec) continue;
              const buf = vec.vector.buffer;
              chunks.push({
                last_item_id: d.lastItemId,
                chunk_index: d.chunkIndex,
                start_char: d.startChar,
                end_char: d.endChar,
                text: d.text,
                text_hash: d.textHash,
                embedding: new Uint8Array(
                  buf.slice(vec.vector.byteOffset, vec.vector.byteOffset + vec.vector.byteLength),
                ),
                embedding_model: modelShortName,
                embedding_dim: vec.dim,
                index_version: version,
                members: d.members,
              });
              for (const m of d.members) members.add(m.item_id);
            }
            const anchorItem = itemsById.get(anchorId);
            if (
              canEmbedImages &&
              ctx.dataDir &&
              anchorItem?.media_kind === 'image' &&
              anchorDrafts.length > 0 &&
              !ctx.signal.aborted
            ) {
              const origPath = accountOriginalPath(ctx.dataDir, anchorItem.account_id, anchorId);
              const check = walkPathUnderDataDir(ctx.dataDir, origPath, {
                createDirs: false,
                leaf: 'file',
              });
              if (
                check.ok &&
                check.stat &&
                check.stat.size >= ctx.limits.PHOTO_MIN_BYTES &&
                check.stat.size <= ctx.limits.EXTRACT_MAX_FILE_BYTES
              ) {
                try {
                  const imgEmbedId = `${anchorId}#img`;
                  const imgRes = await ctx.models.run(
                    'embed',
                    {
                      items: [
                        { id: imgEmbedId, image_path: check.fullPath, task: 'document' as const },
                      ],
                    },
                    { signal: ctx.signal, priority: 'background' },
                  );
                  const imgVec = imgRes.output.vectors.find((v) => v.id === imgEmbedId);
                  if (imgVec) {
                    const imgBytes = await readFile(check.fullPath);
                    const imgSha = createHash('sha256').update(imgBytes).digest('hex');
                    const firstDraft = anchorDrafts[0]!;
                    const buf = imgVec.vector.buffer;
                    chunks.push({
                      last_item_id: firstDraft.lastItemId,
                      chunk_index: anchorDrafts.length,
                      heading: 'Visual embedding',
                      start_char: 0,
                      end_char: firstDraft.endChar,
                      text: firstDraft.text,
                      text_hash: createHash('sha256').update(`image:${imgSha}`).digest('hex'),
                      embedding: new Uint8Array(
                        buf.slice(
                          imgVec.vector.byteOffset,
                          imgVec.vector.byteOffset + imgVec.vector.byteLength,
                        ),
                      ),
                      embedding_model: imgRes.model_short_name,
                      embedding_dim: imgVec.dim,
                      index_version: version,
                      members: firstDraft.members,
                    });
                  }
                } catch (err) {
                  if (
                    err instanceof WorkerDiedError ||
                    (isModelCallError(err) && err.kind === 'cancelled')
                  ) {
                    throw err;
                  }
                  // Non-fatal: keep text metadata chunks if visual embed fails on a single image.
                }
              }
            }
            if (chunks.length > 0) {
              const res = await ctx.store.replaceChunks({
                item_id: anchorId,
                expected_body_hash: anchorDrafts[0]!.anchorBodyHash,
                chunks,
              });
              if (res.applied) {
                for (const id of members) {
                  await ctx.store.clearWorkFailure(id, 'embed');
                }
                ctx.recordCompleted?.(
                  'embed',
                  members.size,
                  Math.max(1, ctx.nowMs() - anchorStarted),
                );
              }
            }
          }
          return { committed: true };
        },
        ctx.signal,
      );
    } catch (err) {
      await handleStageErr(
        ctx,
        'embed',
        items.map((i) => i.item_id),
        err,
      );
    }
  });
}
