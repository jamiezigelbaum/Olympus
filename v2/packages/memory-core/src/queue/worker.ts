// Bun worker thread for off-writer stage prep: chunking, chat stretches, and sort payloads.

import { createHash } from 'node:crypto';
import { parentPort } from 'node:worker_threads';
import type { SortStageItem } from '../contracts/sort-stage.ts';
import type { ChunkMemberInput } from '../contracts/store.ts';
import type { MediaKind } from '../types.ts';

export interface WorkerEmbedItem {
  readonly item_id: string;
  readonly account_id: string;
  readonly conversation_id: string | null;
  readonly media_kind: MediaKind;
  readonly body_text: string;
  readonly body_hash: string;
  readonly timestamp_ms: number;
}

export interface WorkerEmbedPayload {
  readonly items: readonly WorkerEmbedItem[];
  readonly chunkTargetChars: number;
  readonly chunkOverlapChars: number;
  readonly chatStretchMaxMessages: number;
  readonly chatStretchMaxGapMs: number;
}

export interface PreparedChunkDraft {
  readonly embedId: string;
  readonly anchorItemId: string;
  readonly anchorBodyHash: string;
  readonly lastItemId: string | null;
  readonly chunkIndex: number;
  readonly startChar: number;
  readonly endChar: number;
  readonly text: string;
  readonly textHash: string;
  readonly members: readonly ChunkMemberInput[];
}

export type WorkerRequest =
  | { readonly id: number; readonly stage: 'judge'; readonly payload: readonly SortStageItem[] }
  | { readonly id: number; readonly stage: 'embed'; readonly payload: WorkerEmbedPayload }
  | {
      readonly id: number;
      readonly stage: 'extract';
      readonly payload: { readonly item_id: string };
    };

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

function makeDraft(
  anchor: WorkerEmbedItem,
  idx: number,
  startChar: number,
  endChar: number,
  text: string,
  members: readonly ChunkMemberInput[],
  lastItemId: string | null,
): PreparedChunkDraft {
  return {
    embedId: `${anchor.item_id}:${idx}`,
    anchorItemId: anchor.item_id,
    anchorBodyHash: anchor.body_hash,
    lastItemId,
    chunkIndex: idx,
    startChar,
    endChar,
    text,
    textHash: sha256(text),
    members,
  };
}

function chunkDoc(
  item: WorkerEmbedItem,
  targetChars: number,
  overlapChars: number,
): PreparedChunkDraft[] {
  const text = item.body_text;
  const target = Math.max(1, targetChars);
  const overlap = Math.min(Math.max(0, overlapChars), Math.max(0, target - 1));
  const out: PreparedChunkDraft[] = [];
  const self = [{ item_id: item.item_id, body_hash: item.body_hash }];
  for (let start = 0, idx = 0; start < text.length; idx += 1) {
    const end = Math.min(text.length, start + target);
    out.push(makeDraft(item, idx, start, end, text.slice(start, end), self, null));
    if (end >= text.length) break;
    start = end - overlap;
  }
  return out;
}

function prepareEmbed(p: WorkerEmbedPayload): PreparedChunkDraft[] {
  const byConv = new Map<string, WorkerEmbedItem[]>();
  const drafts: PreparedChunkDraft[] = [];
  for (const item of p.items) {
    if (item.conversation_id !== null && item.media_kind === 'text') {
      const key = `${item.account_id}\0${item.conversation_id}`;
      const list = byConv.get(key) ?? [];
      list.push(item);
      byConv.set(key, list);
    } else {
      drafts.push(...chunkDoc(item, p.chunkTargetChars, p.chunkOverlapChars));
    }
  }
  const maxMsgs = Math.max(1, p.chatStretchMaxMessages);
  const maxGap = Math.max(0, p.chatStretchMaxGapMs);
  for (const list of byConv.values()) {
    list.sort((a, b) => a.timestamp_ms - b.timestamp_ms || a.item_id.localeCompare(b.item_id));
    let stretch: WorkerEmbedItem[] = [];
    const flush = (): void => {
      if (stretch.length === 1) {
        drafts.push(...chunkDoc(stretch[0]!, p.chunkTargetChars, p.chunkOverlapChars));
      } else if (stretch.length > 1) {
        const text = stretch.map((m) => m.body_text).join('\n');
        const members = stretch.map((m) => ({ item_id: m.item_id, body_hash: m.body_hash }));
        drafts.push(
          makeDraft(stretch[0]!, 0, 0, text.length, text, members, stretch.at(-1)!.item_id),
        );
      }
      stretch = [];
    };
    for (const msg of list) {
      const prev = stretch.at(-1);
      if (prev && (stretch.length >= maxMsgs || msg.timestamp_ms - prev.timestamp_ms > maxGap))
        flush();
      stretch.push(msg);
    }
    flush();
  }
  return drafts;
}

parentPort?.on('message', (req: WorkerRequest) => {
  try {
    const prepared = req.stage === 'embed' ? prepareEmbed(req.payload) : req.payload;
    parentPort?.postMessage({ id: req.id, ok: true, prepared });
  } catch (err) {
    parentPort?.postMessage({
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
