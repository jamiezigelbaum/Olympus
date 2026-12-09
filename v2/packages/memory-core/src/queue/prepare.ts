// Extract/prepare stage runner and extract-before-screen media exception (Plan 3.2, 7, P9).

import type { ModelRunResult } from '../contracts/model-provider.ts';
import type { RecordExtractResultInput, ScopedItem } from '../contracts/store.ts';
import { handleStageErr, loadPending, type StageContext, withStageFlight } from './stages.ts';

const FIXED_SEE_PROMPT =
  'Transcribe any visible text verbatim and briefly describe what the image shows.';

export interface ExtractFileHandle {
  readonly file_path: string;
  readonly mime_type: string;
  readonly filename?: string;
  readonly size_bytes: number;
  readonly release?: () => Promise<void>;
}

/**
 * Stub for L11 second job (Amendments 17 & 18): resolves an item's local or remote original file
 * for extraction without inventing paths from source, account, or item id.
 */
export async function resolveExtractFile(_item: ScopedItem): Promise<ExtractFileHandle | null> {
  return null;
}

const writeExtract = (ctx: StageContext, input: RecordExtractResultInput) =>
  ctx.trackedWrite(() => ctx.store.recordExtractResult(input));

const skipExtract = (ctx: StageContext, itemId: string, reason: string) =>
  writeExtract(ctx, { item_id: itemId, extract_status: 'skipped', extract_error: reason });

async function processExtractFile(
  ctx: StageContext,
  item: ScopedItem,
  file: ExtractFileHandle,
): Promise<void> {
  if (file.size_bytes > ctx.limits.EXTRACT_MAX_FILE_BYTES) {
    await skipExtract(ctx, item.id, 'too_large');
    return;
  }
  const ext = ctx.extractors.find((e) => e.supports(file.mime_type, file.filename));
  if (ext) {
    const res = await ctx.supervisor.run(
      'extract',
      { item_id: item.id },
      () => ext.extract({ ...file, item_id: item.id, signal: ctx.signal }),
      ctx.signal,
    );
    if (res.status === 'ready') {
      await writeExtract(ctx, {
        item_id: item.id,
        extract_status: 'ready',
        body_text: res.text,
        extract_partial: res.partial,
        extract_model: res.model_used ?? null,
      });
    } else if (res.status === 'skipped') {
      await skipExtract(ctx, item.id, res.reason);
    } else if (res.retryable) {
      await ctx.recordFailure(item.id, 'extract', new Error(res.error));
    } else {
      await writeExtract(ctx, {
        item_id: item.id,
        extract_status: 'failed',
        extract_error: res.error,
      });
    }
    return;
  }
  if (item.media_kind === 'audio' || item.media_kind === 'image') {
    // Extract-before-screen exception (P9): media + fixed prompt only; output enters store write only.
    const opts = { signal: ctx.signal, priority: 'background' as const };
    const res = await ctx.supervisor.run<
      { readonly item_id: string },
      ModelRunResult<'transcribe'> | ModelRunResult<'see'>
    >(
      'extract',
      { item_id: item.id },
      () =>
        item.media_kind === 'audio'
          ? ctx.models.run(
              'transcribe',
              { audio_path: file.file_path, mime_type: file.mime_type },
              opts,
            )
          : ctx.models.run(
              'see',
              { image_path: file.file_path, mime_type: file.mime_type, prompt: FIXED_SEE_PROMPT },
              opts,
            ),
      ctx.signal,
    );
    await writeExtract(ctx, {
      item_id: item.id,
      extract_status: 'ready',
      body_text: res.output.text,
      extract_model: res.model_short_name,
    });
    return;
  }
  await skipExtract(ctx, item.id, 'unsupported');
}

export async function runPrepareStage(ctx: StageContext): Promise<boolean> {
  const rows = await loadPending(ctx, 'extract');
  if (rows.length === 0) return false;
  return withStageFlight(ctx, 'extract', rows.length, async () => {
    for (const item of rows) {
      if (ctx.signal.aborted || item.status !== 'live' || item.extract_status !== 'pending') {
        continue;
      }
      if (item.body_text !== null) {
        await writeExtract(ctx, { item_id: item.id, extract_status: 'ready' });
        continue;
      }
      const file = await resolveExtractFile(item);
      if (!file) {
        await skipExtract(ctx, item.id, 'no_file');
        continue;
      }
      try {
        await processExtractFile(ctx, item, file);
      } catch (err) {
        await handleStageErr(ctx, 'extract', [item.id], err);
      } finally {
        await file.release?.();
      }
    }
  });
}
