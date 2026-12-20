// Archive Imports Connector covering all 7 archive formats on the push path
// (mbox, WhatsApp, Telegram Desktop, Reflect, Roam, Evernote .enex, and ChatGPT/Claude AI chats).

import type * as Core from '@olympus/memory-core';
import { parseMboxArchive, parseTelegramArchive, parseWhatsAppArchive } from './parsers-comms.ts';
import {
  parseChatGptArchive,
  parseClaudeArchive,
  parseEvernoteEnexArchive,
  parseReflectArchive,
  parseRoamArchive,
} from './parsers-notes-ai.ts';

export { ArchiveParseError } from './hash.ts';
export * from './parsers-comms.ts';
export * from './parsers-notes-ai.ts';

export type ArchiveFormat =
  | 'mbox'
  | 'whatsapp'
  | 'telegram'
  | 'reflect'
  | 'roam'
  | 'evernote'
  | 'chatgpt'
  | 'claude';

const free = { kind: 'free' } as const;
const push = { mode: 'push' } as const;

const ARCHIVE_PARTS: readonly Core.SourcePartDescriptor[] = [
  {
    partId: 'mbox',
    displayName: 'Email (mbox)',
    recordKind: 'email',
    freshness: push,
    costModel: free,
  },
  {
    partId: 'whatsapp',
    displayName: 'WhatsApp Export',
    recordKind: 'text',
    freshness: push,
    costModel: free,
  },
  {
    partId: 'telegram',
    displayName: 'Telegram Desktop Export',
    recordKind: 'text',
    freshness: push,
    costModel: free,
  },
  {
    partId: 'reflect',
    displayName: 'Reflect Export',
    recordKind: 'document',
    freshness: push,
    costModel: free,
  },
  {
    partId: 'roam',
    displayName: 'Roam Research Export',
    recordKind: 'document',
    freshness: push,
    costModel: free,
  },
  {
    partId: 'evernote',
    displayName: 'Evernote (.enex) Export',
    recordKind: 'document',
    freshness: push,
    costModel: free,
  },
  {
    partId: 'chatgpt',
    displayName: 'ChatGPT Data Export',
    recordKind: 'text',
    freshness: push,
    costModel: free,
  },
  {
    partId: 'claude',
    displayName: 'Claude Data Export',
    recordKind: 'text',
    freshness: push,
    costModel: free,
  },
];

const VALID_PARTS = new Set(ARCHIVE_PARTS.map((p) => p.partId));

export const ARCHIVE_IMPORTS_SOURCE_DESCRIPTOR: Core.SourceDescriptor =
  Object.freeze<Core.SourceDescriptor>({
    sourceId: 'archive-imports',
    displayName: 'Archive Imports',
    logoSvg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">' +
      '<path d="M3 5h18v4H3V5Zm2 6h14v8H5v-8Zm5 2v2h4v-2h-4Z"/></svg>',
    auth: { kind: 'none' },
    capabilities: {
      folders: false,
      conversations: true,
      labels: false,
      senders: true,
      media: false,
      children: true,
    },
    ruleGroupings: ['source', 'account', 'conversation', 'person', 'item'],
    parts: ARCHIVE_PARTS,
  });

export function parseArchiveContent(
  format: ArchiveFormat,
  content: string,
  options: { readonly chatTitle?: string; readonly nowMs?: number } = {},
): Core.NormalizedBatch {
  const now = options.nowMs ?? Date.now();
  switch (format) {
    case 'mbox':
      return parseMboxArchive(content, now);
    case 'whatsapp':
      return parseWhatsAppArchive(content, { chatTitle: options.chatTitle, nowMs: now });
    case 'telegram':
      return parseTelegramArchive(content, now);
    case 'reflect':
      return parseReflectArchive(content, now);
    case 'roam':
      return parseRoamArchive(content, now);
    case 'evernote':
      return parseEvernoteEnexArchive(content, now);
    case 'chatgpt':
      return parseChatGptArchive(content, now);
    case 'claude':
      return parseClaudeArchive(content, now);
  }
}

const DEFAULT_ARCHIVE_CHUNK_SIZE = 500; // number-ok: matches PUSH_BATCH_MAX_ITEMS default

/** Splits a NormalizedBatch into bounded chunks (<= maxItems each) safe for /v1/ingest push. */
export function chunkArchiveBatch(
  batch: Core.NormalizedBatch,
  maxItems = DEFAULT_ARCHIVE_CHUNK_SIZE,
): Core.NormalizedBatch[] {
  const cap = Math.max(1, Math.trunc(maxItems));
  const convs = batch.conversations ?? [];
  const folders = batch.folders ?? [];
  const items = batch.items;
  if (convs.length <= cap && folders.length <= cap && items.length <= cap) {
    return [batch];
  }
  const out: Core.NormalizedBatch[] = [];
  for (let i = 0; i < folders.length; i += cap) {
    out.push({ folders: folders.slice(i, i + cap), items: [], done: false });
  }
  for (let i = 0; i < convs.length; i += cap) {
    out.push({ conversations: convs.slice(i, i + cap), items: [], done: false });
  }
  if (items.length === 0) {
    if (out.length === 0) return [batch];
    const last = out[out.length - 1]!;
    out[out.length - 1] = {
      ...last,
      ...(batch.cursor ? { cursor: batch.cursor } : {}),
      done: batch.done,
    };
    return out;
  }
  for (let i = 0; i < items.length; i += cap) {
    const isLast = i + cap >= items.length;
    out.push({
      items: items.slice(i, i + cap),
      ...(isLast && batch.cursor ? { cursor: batch.cursor } : {}),
      done: isLast ? batch.done : false,
    });
  }
  return out;
}

export function parseArchiveContentBatches(
  format: ArchiveFormat,
  content: string,
  options: {
    readonly chatTitle?: string;
    readonly nowMs?: number;
    readonly maxItems?: number;
  } = {},
): Core.NormalizedBatch[] {
  const full = parseArchiveContent(format, content, options);
  return chunkArchiveBatch(full, options.maxItems);
}

export function createArchiveImportsConnector(): Core.Connector {
  return {
    descriptor: ARCHIVE_IMPORTS_SOURCE_DESCRIPTOR,
    async sync(ctx): Promise<Core.ConnectorSyncResult> {
      if (!VALID_PARTS.has(ctx.partId)) {
        return {
          outcome: 'item_bad',
          items_emitted: 0,
          message: `Unsupported archive part: ${ctx.partId}`,
        };
      }
      return { outcome: 'ok', items_emitted: 0 };
    },
  };
}

export const archiveImportsConnector: Core.Connector = createArchiveImportsConnector();
