// Apple Messages + Mac Contacts Connector (M5, Plan §9, R31, R41, R50).
// Works locally on macOS via ctx.local spool hand-over AND accepts remote Mac pushes over /v1/ingest.
// Zero ambient host access: never imports node:fs/node:child_process, never reads process.env, never calls fetch.

import { localRelInside } from '@olympus/memory-core';
import type * as Core from '@olympus/memory-core';
import {
  buildAppleMessagesBatch,
  type AppleChatRow,
  type AppleContactRow,
  type AppleMessageRow,
} from './normalize.ts';

export * from './normalize.ts';

const PART = 'messages';
const HANDOVER = 'spool';
const utf8 = new TextDecoder();

export const APPLE_MESSAGES_SOURCE_DESCRIPTOR: Core.SourceDescriptor =
  Object.freeze<Core.SourceDescriptor>({
    sourceId: 'apple-messages',
    displayName: 'Apple Messages',
    logoSvg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">' +
      '<path d="M12 3C6.48 3 2 6.82 2 11.5c0 2.55 1.33 4.84 3.44 6.4L4 21l3.67-1.47' +
      'c1.33.42 2.79.65 4.33.65 5.52 0 10-3.82 10-8.5S17.52 3 12 3Z"/></svg>',
    auth: { kind: 'none' },
    capabilities: {
      folders: false,
      conversations: true,
      labels: false,
      senders: true,
      media: true,
      children: true,
    },
    ruleGroupings: ['source', 'account', 'conversation', 'person', 'item'],
    parts: [
      {
        partId: PART,
        displayName: 'Messages & Contacts',
        recordKind: 'text',
        freshness: { mode: 'push', localScheduledIntervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
        costModel: { kind: 'free' },
      },
    ],
    local: { helper: 'apple-messages-reader', handover: HANDOVER },
  });

export function createAppleMessagesHelperTable(binDir: string) {
  return Object.freeze({
    'apple-messages-reader': Object.freeze({
      program: `${binDir.replace(/\/+$/, '')}/olympus-apple-messages-reader`,
      stateDirEnv: 'OLYMPUS_APPLE_MESSAGES_STATE_DIR',
      actions: Object.freeze({
        scan: Object.freeze({
          args: Object.freeze(['--scan']),
          wait: true,
        }),
      }),
    }),
  });
}

function parseJsonObj(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function createAppleMessagesConnector(): Core.Connector {
  return {
    descriptor: APPLE_MESSAGES_SOURCE_DESCRIPTOR,
    async identify(ctx) {
      return { external_account_id: ctx.accountId, display_name: 'Apple Messages' };
    },
    async sync(ctx): Promise<Core.ConnectorSyncResult> {
      if (ctx.partId && ctx.partId !== PART) {
        return {
          outcome: 'item_bad',
          items_emitted: 0,
          message: `Unsupported part: ${ctx.partId}`,
        };
      }
      const local = ctx.local;
      if (!local) {
        return {
          outcome: 'ok',
          items_emitted: 0,
          message: 'Apple Messages push mode ready (push from a Mac via /v1/ingest).',
        };
      }
      if (ctx.signal.aborted) return { outcome: 'transient', items_emitted: 0, message: 'Aborted' };

      const scanRes = await local.run('scan');
      if (scanRes.outcome === 'transient') {
        return { outcome: 'transient', items_emitted: 0, message: scanRes.message };
      }
      if (scanRes.outcome === 'item_bad') {
        // Helper not present on this platform (e.g., Linux server awaiting Mac push).
        return { outcome: 'ok', items_emitted: 0, message: scanRes.message };
      }
      const parsedOut = parseJsonObj(scanRes.output.trim());
      if (parsedOut?.['status'] === 'needs_permission') {
        return {
          outcome: 'auth_expired',
          items_emitted: 0,
          message:
            typeof parsedOut['message'] === 'string'
              ? parsedOut['message']
              : 'Full Disk Access is required to read Apple Messages.',
        };
      }
      if (parsedOut?.['status'] === 'unavailable') {
        return {
          outcome: 'ok',
          items_emitted: 0,
          message:
            typeof parsedOut['message'] === 'string'
              ? parsedOut['message']
              : 'Apple Messages database not on this host; awaiting push from a Mac.',
        };
      }
      if (scanRes.exit_code !== null && scanRes.exit_code !== 0) {
        return {
          outcome: 'transient',
          items_emitted: 0,
          message: scanRes.output.trim() || `Apple Messages reader exited (${scanRes.exit_code})`,
        };
      }

      const listRes = await local.list(HANDOVER);
      if (listRes.outcome !== 'ok') {
        return listRes.outcome === 'item_bad'
          ? { outcome: 'ok', items_emitted: 0 }
          : { outcome: listRes.outcome, items_emitted: 0, message: listRes.message };
      }

      const files = listRes.entries
        .filter((e) => e.kind === 'file' && !e.name.startsWith('.') && e.name.endsWith('.json'))
        .map((e) => e.name)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

      let emitted = 0;
      const maxBatch = Math.max(1, ctx.limits.PUSH_BATCH_MAX_ITEMS);
      for (const name of files) {
        if (ctx.signal.aborted) {
          return { outcome: 'transient', items_emitted: emitted, message: 'Aborted' };
        }
        const rel = `${HANDOVER}/${name}`;
        if (!localRelInside(rel, HANDOVER)) continue;
        const readRes = await local.read(rel);
        if (readRes.outcome !== 'ok') {
          return { outcome: readRes.outcome, items_emitted: emitted, message: readRes.message };
        }
        const raw = parseJsonObj(utf8.decode(readRes.bytes));
        if (!raw) {
          await local.remove(rel);
          continue;
        }
        const allChats = Array.isArray(raw['chats']) ? (raw['chats'] as AppleChatRow[]) : [];
        const allMessages = Array.isArray(raw['messages'])
          ? (raw['messages'] as AppleMessageRow[])
          : [];
        const contacts = Array.isArray(raw['contacts'])
          ? (raw['contacts'] as AppleContactRow[])
          : [];
        const syncedAtMs =
          typeof raw['synced_at_ms'] === 'number' ? Math.trunc(raw['synced_at_ms']) : Date.now();
        const done = raw['done'] === true;

        // Chunk chats so we never exceed PUSH_BATCH_MAX_ITEMS even with >500 chats
        if (allChats.length > maxBatch) {
          for (let i = 0; i < allChats.length; i += maxBatch) {
            const slice = allChats.slice(i, i + maxBatch);
            const rosterBatch = buildAppleMessagesBatch({
              chats: slice,
              messages: [],
              contacts: i === 0 ? contacts : [],
              synced_at_ms: syncedAtMs,
              max_participants: maxBatch,
              done: false,
            });
            await ctx.emit(rosterBatch);
          }
        }
        if (allMessages.length > 0 || allChats.length <= maxBatch) {
          const msgChats =
            allChats.length <= maxBatch
              ? allChats
              : allChats.filter((c) => allMessages.some((m) => m.chat_guid === c.chat_guid));
          for (let i = 0; i < Math.max(1, allMessages.length); i += maxBatch) {
            const msgSlice = allMessages.slice(i, i + maxBatch);
            const isLast = i + maxBatch >= allMessages.length;
            const batch = buildAppleMessagesBatch({
              chats: i === 0 ? msgChats.slice(0, maxBatch) : [],
              messages: msgSlice,
              contacts,
              synced_at_ms: syncedAtMs,
              max_participants: maxBatch,
              done: done && isLast,
            });
            await ctx.emit(batch);
            emitted += batch.items.length;
            for (const item of batch.items) {
              const lp = item.attachment_ref?.local_path;
              if (lp && localRelInside(lp, HANDOVER)) {
                await local.remove(lp).catch(() => undefined);
              }
            }
          }
        }
        await local.remove(rel);
      }

      return { outcome: 'ok', items_emitted: emitted };
    },
  };
}

export const appleMessagesConnector: Core.Connector = createAppleMessagesConnector();
