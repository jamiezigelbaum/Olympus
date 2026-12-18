import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  createConnectorRegistry,
  createElevatedReadScope,
  type Connector,
  type CredentialStore,
  type Extractor,
  type ModelRouter,
  type SortStage,
  type SourceDescriptor,
} from '../src/index.ts';
import { createQueue } from '../src/queue/index.ts';
import { createSecretScreen } from '../src/secrets/index.ts';
import { openStore } from '../src/store/index.ts';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';

const EMPTY_CREDS: CredentialStore = {
  get: async () => null,
  set: async () => undefined,
  delete: async () => false,
  listKeys: async () => [],
  withRefreshLock: async (_id, fn) => fn(),
};

const NOOP_MODELS: ModelRouter = {
  run: async () => {
    throw new Error('models.run should not be called');
  },
  getActiveModel: () => null,
  listJobAssignments: () => [],
};

const NOOP_SORT: SortStage = {
  sort: async (items) => ({
    verdicts: items.map((i) => ({
      item_id: i.item_id,
      judged_hash: i.body_hash,
      level: LEVEL_PRIVATE,
      model: 'stub',
      judge_version: 'v1',
      reason: 'stub',
    })),
    undecided: [],
  }),
};

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe('queue extract fallback via connector.fetchOriginal on folder promotion', () => {
  test('reconciles promoted names_only item with null original, downloads via fetchOriginal, and extracts text', async () => {
    await withTempDir('olympus-q-fetch-orig-', async (root) => {
      const dataDir = join(root, 'data');
      const scope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'test-fetch-orig',
        reason: 'verify-promoted-extract',
      });
      const store = await openStore(dataDir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      const fetchedExternalIds: string[] = [];
      const descriptor: SourceDescriptor = {
        sourceId: 'cloud-files',
        displayName: 'Cloud Files',
        logoSvg: '<svg></svg>',
        auth: { kind: 'none' },
        capabilities: {
          folders: true,
          conversations: false,
          labels: false,
          senders: false,
          media: true,
          children: false,
        },
        ruleGroupings: ['source', 'account', 'folder', 'item'],
        parts: [
          {
            partId: 'files',
            displayName: 'Files',
            recordKind: 'document',
            freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
            costModel: { kind: 'free' },
          },
        ],
      };
      const connector: Connector = {
        descriptor,
        sync: async () => ({ outcome: 'ok', items_emitted: 0 }),
        fetchOriginal: async (_ctx, target) => {
          fetchedExternalIds.push(target.external_id);
          return {
            bytes: new TextEncoder().encode(`PDF-BODY:${target.external_id}`),
            mime_type: 'application/pdf',
            filename: target.title ?? `${target.external_id}.pdf`,
          };
        },
      };
      const registry = createConnectorRegistry([descriptor]);
      const pdfExtractor: Extractor = {
        name: 'stub-pdf',
        supportedMimeTypes: ['application/pdf'],
        supports: (mime) => mime === 'application/pdf',
        extract: async (req) => ({
          status: 'ready',
          text: await readFile(req.file_path, 'utf8'),
          partial: false,
        }),
      };

      const queue = createQueue({
        store,
        models: NOOP_MODELS,
        extractors: [pdfExtractor],
        sortStage: NOOP_SORT,
        connectorRegistry: registry,
        connectors: [connector],
        credentialStore: EMPTY_CREDS,
        limits: DEFAULT_LIMITS,
        elevatedScope: scope,
        dataDir,
      });

      try {
        const acct = await store.upsertAccount({
          source: 'cloud-files',
          part: 'files',
          external_account_id: 'acct-1',
          display_name: 'Cloud Files',
          status: 'active',
        });
        const archive = await store.upsertFolder({
          account_id: acct.id,
          external_id: '/4 Archive',
          name: '4 Archive',
          path: '/4 Archive',
          sync_mode: 'names_only',
        });
        const otter = await store.upsertFolder({
          account_id: acct.id,
          external_id: '/4 Archive/Otter',
          name: 'Otter',
          path: '/4 Archive/Otter',
          parent_folder_id: archive.id,
        });

        const pdfRow = await store.upsertItem({
          account_id: acct.id,
          source: 'cloud-files',
          part: 'files',
          external_id: 'id:otter-dictation-1',
          media_kind: 'document',
          title: '2026-04-14 Dictation.pdf',
          folder_ids: [otter.id],
          extract_status: 'skipped',
        });
        await store.recordExtractResult({
          item_id: pdfRow.item_id,
          extract_status: 'skipped',
          extract_error: 'names_only',
        });

        const stayRow = await store.upsertItem({
          account_id: acct.id,
          source: 'cloud-files',
          part: 'files',
          external_id: 'id:archive-other',
          media_kind: 'document',
          title: 'Old.pdf',
          folder_ids: [archive.id],
          extract_status: 'skipped',
        });
        await store.recordExtractResult({
          item_id: stayRow.item_id,
          extract_status: 'skipped',
          extract_error: 'names_only',
        });

        // Promote Otter to full before queue startup.
        await store.setFolderSyncMode!(otter.id, 'full');
        await queue.start();

        await waitFor(async () => {
          const item = await store.getItem(scope, pdfRow.item_id);
          return item?.extract_status === 'ready';
        });

        const extracted = await store.getItem(scope, pdfRow.item_id);
        expect(extracted?.extract_status).toBe('ready');
        expect(extracted?.body_text).toBe('PDF-BODY:id:otter-dictation-1');
        expect(fetchedExternalIds).toEqual(['id:otter-dictation-1']);

        const untouched = await store.getItem(scope, stayRow.item_id);
        expect(untouched?.extract_status).toBe('skipped');
        expect(untouched?.extract_error).toBe('names_only');
      } finally {
        await queue.stop();
        await store.close();
      }
    });
  });
});
