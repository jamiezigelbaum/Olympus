// Apple Photos Connector (push over /v1/ingest from signed macOS PhotoKit helper).
// Zero ambient host access: never imports node:fs/node:child_process, never calls fetch(), never reads process.env.

import type * as Core from '@olympus/memory-core';

export * from './normalize.ts';

const PART = 'photos';

export const APPLE_PHOTOS_SOURCE_DESCRIPTOR: Core.SourceDescriptor =
  Object.freeze<Core.SourceDescriptor>({
    sourceId: 'apple-photos',
    displayName: 'Apple Photos',
    logoSvg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">' +
      '<path d="M12 2a3.5 3.5 0 0 1 3.5 3.5c0 1.25-.66 2.35-1.65 2.97A3.5 3.5 0 0 1 20.5 12' +
      'a3.5 3.5 0 0 1-3.5 3.5c-1.25 0-2.35-.66-2.97-1.65A3.5 3.5 0 0 1 12 20.5A3.5 3.5 0 0 1 8.5 17' +
      'c0-1.25.66-2.35 1.65-2.97A3.5 3.5 0 0 1 3.5 12A3.5 3.5 0 0 1 7 8.5c1.25 0 2.35.66 2.97 1.65' +
      'A3.5 3.5 0 0 1 12 2Z"/></svg>',
    auth: { kind: 'none' },
    capabilities: {
      folders: true,
      conversations: false,
      labels: true,
      senders: false,
      media: true,
      children: false,
    },
    ruleGroupings: ['source', 'account', 'folder', 'item'],
    parts: [
      {
        partId: PART,
        displayName: 'Photos & Albums',
        recordKind: 'image',
        freshness: { mode: 'push', localScheduledIntervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
        costModel: { kind: 'free' },
      },
    ],
  });

export function createApplePhotosConnector(): Core.Connector {
  return {
    descriptor: APPLE_PHOTOS_SOURCE_DESCRIPTOR,
    async identify(ctx) {
      return { external_account_id: ctx.accountId, display_name: 'Apple Photos' };
    },
    async sync(ctx): Promise<Core.ConnectorSyncResult> {
      if (ctx.partId && ctx.partId !== PART) {
        return {
          outcome: 'item_bad',
          items_emitted: 0,
          message: `Unsupported part: ${ctx.partId}`,
        };
      }
      return {
        outcome: 'ok',
        items_emitted: 0,
        message: 'Apple Photos push mode ready (push from a Mac via Olympus Photos Sync).',
      };
    },
  };
}

export const applePhotosConnector: Core.Connector = createApplePhotosConnector();
