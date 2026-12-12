// Apple Messages + Mac Contacts Connector (M5, Plan §9, R31, R41, R50).
// Push-mode descriptor so a Mac reader can push iMessage & Contacts to Olympus on this Mac or a remote server.

import type * as Core from '@olympus/memory-core';
export * from './normalize.ts';

const PART = 'messages';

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
        freshness: { mode: 'push' },
        costModel: { kind: 'free' },
      },
    ],
  });

export function createAppleMessagesConnector(): Core.Connector {
  return {
    descriptor: APPLE_MESSAGES_SOURCE_DESCRIPTOR,
    async sync(ctx): Promise<Core.ConnectorSyncResult> {
      if (ctx.partId !== PART) {
        return {
          outcome: 'item_bad',
          items_emitted: 0,
          message: `Unsupported part: ${ctx.partId}`,
        };
      }
      return { outcome: 'ok', items_emitted: 0 };
    },
  };
}

export const appleMessagesConnector: Core.Connector = createAppleMessagesConnector();
