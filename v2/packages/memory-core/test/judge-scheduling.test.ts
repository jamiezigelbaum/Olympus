import { join } from 'node:path';
import {
  DEFAULT_LIMITS,
  JUDGE_SHORT_ITEM_MAX_CHARS,
  LEVEL_PRIVATE,
  createElevatedReadScope,
  LEVEL_SECURE,
  type CredentialStore,
  type ModelRouter,
  type SortStage,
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

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe('judge lane scheduling, short-item batching, and on-demand priority', () => {
  test('indexed nextPendingWork and countPendingJudge filter by lane, source, account, and conversation', async () => {
    await withTempDir('olympus-judge-idx-', async (root) => {
      const store = await openStore(join(root, 'data'), {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      try {
        const filesAcct = await store.upsertAccount({
          source: 'files-src',
          part: 'files',
          external_account_id: 'f1',
          display_name: 'Files',
          status: 'active',
        });
        const chatAcct = await store.upsertAccount({
          source: 'chat-src',
          part: 'messages',
          external_account_id: 'c1',
          display_name: 'Chat',
          status: 'active',
        });
        const convA = await store.upsertConversation({
          account_id: chatAcct.id,
          external_id: 'chat-a',
          title: 'Happy 5th',
          kind: 'group',
        });
        const convB = await store.upsertConversation({
          account_id: chatAcct.id,
          external_id: 'chat-b',
          title: 'Other Chat',
          kind: 'group',
        });

        await store.upsertItem({
          account_id: filesAcct.id,
          source: 'files-src',
          external_id: 'big-1',
          media_kind: 'document',
          title: 'Huge PDF',
          body_text: 'A'.repeat(JUDGE_SHORT_ITEM_MAX_CHARS + 500),
          authored_at: 1_750_000_000_000,
          saved_at: 1_750_000_000_000,
          extract_status: 'ready',
        });
        await store.upsertItem({
          account_id: filesAcct.id,
          source: 'files-src',
          external_id: 'small-1',
          media_kind: 'document',
          title: 'Small Note',
          body_text: 'short files note',
          authored_at: 1_740_000_000_000,
          saved_at: 1_740_000_000_000,
          extract_status: 'ready',
        });
        await store.upsertItem({
          account_id: chatAcct.id,
          source: 'chat-src',
          external_id: 'c-a-1',
          conversation_id: convA.id,
          media_kind: 'text',
          body_text: 'gm crypto friends',
          authored_at: 1_730_000_000_000,
          saved_at: 1_730_000_000_000,
          extract_status: 'ready',
        });
        await store.upsertItem({
          account_id: chatAcct.id,
          source: 'chat-src',
          external_id: 'c-a-big',
          conversation_id: convA.id,
          media_kind: 'text',
          body_text: 'B'.repeat(JUDGE_SHORT_ITEM_MAX_CHARS + 100),
          authored_at: 1_730_000_001_000,
          saved_at: 1_730_000_001_000,
          extract_status: 'ready',
        });
        await store.upsertItem({
          account_id: chatAcct.id,
          source: 'chat-src',
          external_id: 'c-b-1',
          conversation_id: convB.id,
          media_kind: 'text',
          body_text: 'hello other chat',
          authored_at: 1_735_000_000_000,
          saved_at: 1_735_000_000_000,
          extract_status: 'ready',
        });

        const now = 1_800_000_000_000;
        const filesShort = await store.nextPendingWork('judge', {
          source: 'files-src',
          lane: 'short',
          limit: 10,
          now_ms: now,
        });
        const filesLong = await store.nextPendingWork('judge', {
          source: 'files-src',
          lane: 'long',
          limit: 10,
          now_ms: now,
        });
        expect(filesShort).toHaveLength(1);
        expect(filesLong).toHaveLength(1);

        const convAShort = await store.nextPendingWork('judge', {
          conversation_id: convA.id,
          lane: 'short',
          limit: 10,
          now_ms: now,
        });
        const convALong = await store.nextPendingWork('judge', {
          conversation_id: convA.id,
          lane: 'long',
          limit: 10,
          now_ms: now,
        });
        expect(convAShort).toHaveLength(1);
        expect(convALong).toHaveLength(1);

        expect(await store.countPendingJudge?.({ conversation_id: convA.id })).toBe(2);
        expect(await store.countPendingJudge?.({ conversation_id: convB.id })).toBe(1);
        expect(await store.countPendingJudge?.({ account_id: chatAcct.id })).toBe(3);
        expect(await store.countPendingJudge?.({ source: 'files-src' })).toBe(2);
      } finally {
        await store.close();
      }
    });
  });

  test('short/long lanes prevent giant docs from starving short chat batches and pack >8 short items per call', async () => {
    await withTempDir('olympus-judge-lanes-', async (root) => {
      const store = await openStore(join(root, 'data'), {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      const batches: { readonly sources: string[]; readonly sizes: number[] }[] = [];
      const sortStage: SortStage = {
        async sort(items) {
          batches.push({
            sources: items.map((i) => i.source ?? 'unknown'),
            sizes: items.map((i) => i.body_text.length),
          });
          return {
            verdicts: items.map((item) => ({
              item_id: item.item_id,
              judged_hash: item.body_hash,
              level: LEVEL_PRIVATE,
              judge_version: 'v-test',
              model: 'test-sort',
              reason: 'ordinary',
              windows_evaluated: 1,
            })),
            undecided: [],
          };
        },
      };

      const queue = createQueue({
        store,
        models: NOOP_MODELS,
        extractors: [],
        sortStage,
        connectorRegistry: {
          find: () => undefined,
          descriptors: [],
          listSourceIds: () => [],
        },
        credentialStore: EMPTY_CREDS,
        limits: DEFAULT_LIMITS,
        elevatedScope: createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'judge-test',
          reason: 'judge scheduler test',
        }),
        dataDir: join(root, 'data'),
        installBinDir: join(root, 'bin'),
        probeHostPacing: async () => ({ is_laptop: false, on_power: true, idle_ms: null }),
      });

      try {
        const filesAcct = await store.upsertAccount({
          source: 'files-src',
          part: 'files',
          external_account_id: 'f1',
          display_name: 'Files',
          status: 'active',
        });
        const chatAcct = await store.upsertAccount({
          source: 'chat-src',
          part: 'messages',
          external_account_id: 'c1',
          display_name: 'Chat',
          status: 'active',
        });

        // Newer giant docs that previously caused head-of-line blocking
        for (let i = 0; i < 3; i += 1) {
          await store.upsertItem({
            account_id: filesAcct.id,
            source: 'files-src',
            external_id: `big-${i}`,
            media_kind: 'document',
            title: `Huge Doc ${i}`,
            body_text: 'D'.repeat(JUDGE_SHORT_ITEM_MAX_CHARS + 1_000),
            authored_at: 1_760_000_000_000 + i,
            saved_at: 1_760_000_000_000 + i,
            extract_status: 'ready',
          });
        }
        // Older short chat messages (20 messages -> should pack into a single batch > JUDGE_BATCH_SIZE=8)
        for (let i = 0; i < 20; i += 1) {
          await store.upsertItem({
            account_id: chatAcct.id,
            source: 'chat-src',
            external_id: `msg-${i}`,
            media_kind: 'text',
            body_text: `short chat message #${i}`,
            authored_at: 1_700_000_000_000 + i,
            saved_at: 1_700_000_000_000 + i,
            extract_status: 'ready',
          });
        }

        await queue.start();
        await waitFor(async () => (await store.countPendingWork?.('judge')) === 0);

        // First batch must be the short chat batch (not blocked by newer giant docs),
        // and all 20 short messages pack into 1 batch (> JUDGE_BATCH_SIZE=8).
        expect(batches.length).toBeGreaterThanOrEqual(4);
        expect(batches[0]!.sources.every((s) => s === 'chat-src')).toBe(true);
        expect(batches[0]!.sizes).toHaveLength(20);
        // Each giant doc is judged individually (1 per long-lane turn).
        const filesBatches = batches.filter((b) => b.sources[0] === 'files-src');
        expect(filesBatches).toHaveLength(3);
        for (const fb of filesBatches) expect(fb.sizes).toHaveLength(1);
      } finally {
        await queue.stop();
        await store.close();
      }
    });
  });

  test('prioritizeJudge jumps a target conversation ahead of newer items and auto-clears when drained', async () => {
    await withTempDir('olympus-judge-prio-', async (root) => {
      const store = await openStore(join(root, 'data'), {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      const judgedOrder: string[] = [];
      const sortStage: SortStage = {
        async sort(items) {
          for (const it of items) judgedOrder.push(it.body_text);
          return {
            verdicts: items.map((item) => ({
              item_id: item.item_id,
              judged_hash: item.body_hash,
              level: LEVEL_PRIVATE,
              judge_version: 'v-test',
              model: 'test-sort',
              reason: 'ordinary',
              windows_evaluated: 1,
            })),
            undecided: [],
          };
        },
      };

      const queue = createQueue({
        store,
        models: NOOP_MODELS,
        extractors: [],
        sortStage,
        connectorRegistry: {
          find: () => undefined,
          descriptors: [],
          listSourceIds: () => [],
        },
        credentialStore: EMPTY_CREDS,
        limits: DEFAULT_LIMITS,
        elevatedScope: createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'judge-prio-test',
          reason: 'judge priority test',
        }),
        dataDir: join(root, 'data'),
        installBinDir: join(root, 'bin'),
        probeHostPacing: async () => ({ is_laptop: false, on_power: true, idle_ms: null }),
      });

      try {
        const chatAcct = await store.upsertAccount({
          source: 'chat-src',
          part: 'messages',
          external_account_id: 'c1',
          display_name: 'Chat',
          status: 'active',
        });
        const other = await store.upsertConversation({
          account_id: chatAcct.id,
          external_id: 'other-chat',
          title: 'Other Chat',
          kind: 'group',
        });
        const target = await store.upsertConversation({
          account_id: chatAcct.id,
          external_id: 'happy-5th',
          title: 'Happy 5th',
          kind: 'group',
        });

        await store.upsertItem({
          account_id: chatAcct.id,
          source: 'chat-src',
          external_id: 'other-1',
          conversation_id: other.id,
          media_kind: 'text',
          body_text: 'OTHER_CHAT_NEWER',
          authored_at: 1_780_000_000_000,
          saved_at: 1_780_000_000_000,
          extract_status: 'ready',
        });
        await store.upsertItem({
          account_id: chatAcct.id,
          source: 'chat-src',
          external_id: 'happy-1',
          conversation_id: target.id,
          media_kind: 'text',
          body_text: 'HAPPY_5TH_OLDER',
          authored_at: 1_710_000_000_000,
          saved_at: 1_710_000_000_000,
          extract_status: 'ready',
        });

        const prio = await queue.prioritizeJudge!({ conversation_id: target.id });
        expect(prio.pending_in_scope).toBe(1);
        expect(prio.targets).toHaveLength(1);
        expect((await queue.status()).judge_priority).toHaveLength(1);

        await queue.start();
        await waitFor(async () => (await store.countPendingWork?.('judge')) === 0);

        expect(judgedOrder).toEqual(['HAPPY_5TH_OLDER', 'OTHER_CHAT_NEWER']);
        expect((await queue.status()).judge_priority).toBeUndefined();
      } finally {
        await queue.stop();
        await store.close();
      }
    });
  });
});
