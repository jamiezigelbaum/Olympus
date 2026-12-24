import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  accountOriginalPath,
  createConnectorRegistry,
  createElevatedReadScope,
  makeIndexVersion,
  type CredentialStore,
  type EmbedJobInput,
  type ModelRouter,
  type SortStage,
} from '../src/index.ts';
import { createIngestHandler } from '../src/connectors/ingest.ts';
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

describe('photo thumbnail ingest and visual embedding', () => {
  test('inline_bytes_base64 + defer_media_extract stores local original, skips see, and creates visual embedding chunk', async () => {
    await withTempDir('olympus-photo-thumb-', async (root) => {
      const dataDir = join(root, 'data');
      const scope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'test-photo-thumb',
        reason: 'verify-photo-embed',
      });
      const store = await openStore(dataDir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      await store.setActiveIndexVersion(makeIndexVersion('local:test-image-embed'));
      await store.upsertAccount({
        id: 'acct_photos_test',
        source: 'photo-lib',
        external_account_id: 'photo-lib-test-owner',
        display_name: 'Photo Library Test',
      });

      // Synthetic JPEG-like thumbnail exceeding PHOTO_MIN_BYTES (1024).
      const thumbBytes = Buffer.alloc(2048, 0xab);
      thumbBytes[0] = 0xff;
      thumbBytes[1] = 0xd8;
      thumbBytes[2] = 0xff;
      thumbBytes[thumbBytes.length - 2] = 0xff;
      thumbBytes[thumbBytes.length - 1] = 0xd9;

      const embedCalls: EmbedJobInput[] = [];
      let seeCalls = 0;
      const models: ModelRouter = {
        getActiveModel: (job) =>
          job === 'embed'
            ? {
                short_name: 'local-embeddinggemma-2',
                provider: 'local',
                provider_model_id: 'embeddinggemma-2',
                trust_kind: 'local',
                trust_label: 'on this computer',
                capabilities: { image_embed: true },
              }
            : null,
        listJobAssignments: () => [],
        run: (async (job: string, input: unknown) => {
          if (job === 'see') {
            seeCalls += 1;
            throw new Error('see must not run when defer_media_extract is true');
          }
          if (job === 'embed') {
            const req = input as EmbedJobInput;
            embedCalls.push(req);
            return {
              model_short_name: 'local-embeddinggemma-2',
              provider: 'local',
              output: {
                vectors: req.items.map((it) => ({
                  id: it.id,
                  vector: new Float32Array(it.image_path ? [0, 1, 0, 0] : [1, 0, 0, 0]),
                  dim: 4,
                })),
              },
            };
          }
          throw new Error(`Unexpected job ${job}`);
        }) as ModelRouter['run'],
      };

      const ingest = createIngestHandler({
        store,
        limits: DEFAULT_LIMITS,
      });

      const res = await ingest.ingest(
        { account_id: 'acct_photos_test', source: 'photo-lib', part: 'photos' },
        {
          items: [
            {
              part: 'photos',
              external_id: 'asset-001',
              media_kind: 'image',
              title: 'IMG_4821.JPG',
              body_text: 'Photo: IMG_4821.JPG | Camera original | iPhone 16 Pro | Album: Museums',
              authored_at: 1_790_000_000_000,
              saved_at: 1_790_000_000_000,
              defer_media_extract: true,
              attachment_ref: {
                inline_bytes_base64: thumbBytes.toString('base64'),
                mime_type: 'image/jpeg',
                filename: 'IMG_4821.jpg',
                size_bytes: thumbBytes.byteLength,
              },
              metadata: {
                origin_kind: 'camera_original',
                camera_make: 'Apple',
                camera_model: 'iPhone 16 Pro',
              },
            },
          ],
        },
        {
          id: 'tok_test',
          surface: 'cli',
          label: 'test',
          is_secure_model_agent: false,
          may_vouch_owner_turn: false,
          approval_channels: [],
          created_at: 1,
          revoked_at: null,
        },
      );

      expect(res.accepted).toBe(1);
      expect(res.rejected).toBe(0);

      const listed = await store.listItems(scope, {
        filter: { source: 'photo-lib' },
        limit: 10,
      });
      expect(listed.items.length).toBe(1);
      const item = listed.items[0]!;
      expect(item.extract_status).toBe('ready');

      const storedBytes = await readFile(accountOriginalPath(dataDir, 'acct_photos_test', item.id));
      expect(storedBytes.equals(thumbBytes)).toBe(true);

      const queue = createQueue({
        store,
        models,
        extractors: [],
        sortStage: NOOP_SORT,
        connectorRegistry: createConnectorRegistry([]),
        credentialStore: EMPTY_CREDS,
        limits: DEFAULT_LIMITS,
        elevatedScope: scope,
        dataDir,
        connectors: [],
      });

      queue.start();
      try {
        await waitFor(async () => {
          const chunks = await store.getChunksForItem(scope, item.id, { limit: 10 });
          return chunks.length >= 2;
        }, 8_000);
      } finally {
        await queue.stop();
      }

      const chunks = await store.getChunksForItem(scope, item.id, { limit: 10 });
      expect(seeCalls).toBe(0);
      expect(chunks.length).toBe(2);
      expect(chunks.some((c) => c.heading === 'Visual embedding')).toBe(true);
      expect(embedCalls.some((c) => c.items.some((it) => typeof it.image_path === 'string'))).toBe(
        true,
      );

      await store.close();
    });
  });
});
