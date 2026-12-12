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
      children: false,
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
