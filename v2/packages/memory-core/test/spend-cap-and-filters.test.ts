// Regression tests for metered spend-cap deferral, background embed slicing, and non-correlated filters.

import { describe, expect, test } from '../../../testkit.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnectorContext, DAILY_SPEND_CAP_MESSAGE } from '../src/connectors/context.ts';
import { createSpendGuard, utcDayString } from '../src/connectors/spend.ts';
import type { Connector, SourceDescriptor } from '../src/contracts/connector.ts';
import type { CredentialStore } from '../src/contracts/credential-store.ts';
import type { ModelRouter } from '../src/contracts/model-provider.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { runAccountSync, type SyncRunnerDeps } from '../src/queue/freshness.ts';
import { runEmbedStage, type StageContext } from '../src/queue/stages.ts';
import { createScriptedSecretScreen } from './fixtures/secret-screen.ts';
import { openStore } from '../src/store/index.ts';
import { createElevatedReadScope, createPrivateReadScope, LEVEL_SECURE } from '../src/types.ts';

async function withTempStore<T>(
  fn: (store: Awaited<ReturnType<typeof openStore>>) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'olympus-spend-filter-'));
  const store = await openStore(dir, {
    limits: DEFAULT_LIMITS,
    secretScreen: createScriptedSecretScreen(),
  });
  try {
    return await fn(store);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const METERED_DESCRIPTOR: SourceDescriptor = {
  sourceId: 'metered-feed',
  displayName: 'Metered Feed',
  logoSvg: '<svg></svg>',
  auth: { kind: 'none' },
  http: { signed: ['https://example.invalid'] },
  capabilities: {
    folders: false,
    conversations: false,
    labels: false,
    senders: true,
    media: false,
    children: false,
  },
  ruleGroupings: ['source'],
  parts: [
    {
      partId: 'bookmarks',
      displayName: 'Bookmarks',
      recordKind: 'bookmark',
      freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
      costModel: {
        kind: 'metered',
        bucket: 'metered.feed',
        daily_cap_limit_name: 'X_BOOKMARKS_DAILY_CAP_MICROUSD',
      },
    },
  ],
};

const EMPTY_CREDS: CredentialStore = {
  get: async () => null,
  set: async () => undefined,
  delete: async () => false,
  listKeys: async () => [],
  withRefreshLock: (_id, fn) => fn(),
};

describe('spend cap mid-sync deferral', () => {
  test('tryHold cap refusal returns ms-until-UTC-midnight and freshness defers cleanly as cap_reached', async () => {
    await withTempStore(async (store) => {
      const now = Date.UTC(2026, 11, 11, 23, 30, 0);
      const nextUtcDay = Date.UTC(2026, 11, 12, 0, 0, 0);
      const acct = await store.upsertAccount({
        source: 'metered-feed',
        part: 'bookmarks',
        external_account_id: 'u1',
        display_name: 'Feed',
      });
      await store.recordSpending({
        bucket: 'metered.feed',
        day_utc: utcDayString(now),
        units: 409,
        cost_microusd: 409_000,
      });

      const spendGuard = createSpendGuard();
      const ctx = createConnectorContext({
        store,
        account: acct,
        descriptor: METERED_DESCRIPTOR,
        credentialStore: EMPTY_CREDS,
        limits: DEFAULT_LIMITS,
        signal: new AbortController().signal,
        nowMs: () => now,
        spendGuard,
      });
      const res = await ctx.http({
        method: 'GET',
        url: 'https://example.invalid/page',
        signal: ctx.signal,
        spend: {
          max_cost_microusd: 100_000,
          billed: () => ({ units: 10, cost_microusd: 10_000 }),
        },
      });
      expect(res.outcome).toBe('rate_limited');
      if (res.outcome === 'rate_limited') {
        expect(res.message).toBe(DAILY_SPEND_CAP_MESSAGE);
        expect(res.retryAfterMs).toBe(nextUtcDay - now);
      }

      const connector: Connector = {
        descriptor: METERED_DESCRIPTOR,
        identify: async () => ({ external_account_id: 'u1', display_name: 'Feed' }),
        sync: async (c) => {
          const r = await c.http({
            method: 'GET',
            url: 'https://example.invalid/page',
            signal: c.signal,
            spend: {
              max_cost_microusd: 100_000,
              billed: () => ({ units: 10, cost_microusd: 10_000 }),
            },
          });
          if (r.outcome === 'rate_limited') {
            return {
              outcome: 'rate_limited',
              items_emitted: 0,
              message: r.message,
              retry_after_ms: r.retryAfterMs,
            };
          }
          return { outcome: 'ok', items_emitted: 0 };
        },
      };

      let recordedDefer: number | undefined;
      const deps: SyncRunnerDeps = {
        store,
        connectorRegistry: {
          find: (s) => (s === 'metered-feed' ? METERED_DESCRIPTOR : undefined),
          descriptors: [METERED_DESCRIPTOR],
          listSourceIds: () => ['metered-feed'],
        },
        connectorsBySource: new Map([['metered-feed', connector]]),
        credentialStore: EMPTY_CREDS,
        limits: DEFAULT_LIMITS,
        elevatedScope: createPrivateReadScope('test'),
        spendGuard,
        admit: (fn) => fn(new AbortController().signal),
        withAccountHold: (_id, fn) => fn(),
        nowMs: () => now,
        onEmit: () => undefined,
        onSyncStart: () => undefined,
        onSyncEnd: (_id, _upd, deferUntilMs) => {
          recordedDefer = deferUntilMs;
        },
      };

      const entry = await runAccountSync(
        deps,
        acct,
        METERED_DESCRIPTOR,
        METERED_DESCRIPTOR.parts[0]!,
        connector,
      );
      expect(entry.outcome).toBe('cap_reached');
      expect(recordedDefer).toBe(nextUtcDay);
      const after = await store.getAccount(acct.id);
      expect(after?.status).toBe('active');
      expect(after?.consecutive_failures).toBe(0);
      expect(after?.last_error).toBeNull();
      expect(after?.next_attempt_at).toBe(nextUtcDay);
    });
  });
});

describe('background embed slicing', () => {
  test('runEmbedStage slices multi-chunk drafts into small background embed calls', async () => {
    await withTempStore(async (store) => {
      const now = Date.now();
      const notesAcct = await store.upsertAccount({
        source: 'notes-feed',
        part: 'items',
        external_account_id: 'u1',
        display_name: 'Notes',
      });
      const longText = 'alpha beta gamma '.repeat(700);
      const item1 = await store.upsertItem({
        account_id: notesAcct.id,
        source: 'notes-feed',
        part: 'items',
        external_id: 'ext-1',
        media_kind: 'text',
        title: 'Long Doc',
        body_text: longText,
        body_hash: 'h1',
        authored_at: now,
        saved_at: now,
        extract_status: 'ready',
      });
      await store.setActiveIndexVersion('test-idx-v1');

      const batchSizes: number[] = [];
      const models: ModelRouter = {
        run: (async (_job, input) => {
          const items = (input as { items: readonly { id: string }[] }).items;
          batchSizes.push(items.length);
          return {
            job: 'embed',
            model_short_name: 'test-embed',
            provider: 'local',
            latency_ms: 1,
            spend: { bucket: 'local', cost_microusd: 0 },
            output: {
              vectors: items.map((it) => ({
                id: it.id,
                vector: new Float32Array([1, 0, 0, 0]),
                dim: 4,
              })),
            },
          };
        }) as ModelRouter['run'],
        getActiveModel: () => null,
        listJobAssignments: () => [],
      };

      const stageCtx: StageContext = {
        store,
        models,
        extractors: [],
        sortStage: { sort: async () => ({ verdicts: [], undecided: [] }) },
        connectorRegistry: {
          find: () => undefined,
          descriptors: [],
          listSourceIds: () => [],
        },
        credentialStore: EMPTY_CREDS,
        limits: DEFAULT_LIMITS,
        elevatedScope: createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'embed-test',
          reason: 'embed slicing test',
        }),
        nowMs: () => now,
        supervisor: {
          prepareEmbed: async (_payload, run) => {
            const drafts = Array.from({ length: 10 }, (_, idx) => ({
              embedId: `${item1.item_id}:${idx}`,
              anchorItemId: item1.item_id,
              anchorBodyHash: 'h1',
              lastItemId: null,
              chunkIndex: idx,
              startChar: idx * 100,
              endChar: (idx + 1) * 100,
              text: `chunk ${idx}`,
              textHash: `th-${idx}`,
              members: [{ item_id: item1.item_id, body_hash: 'h1' }],
            }));
            return run(drafts);
          },
          getRestartCount: () => 0,
          stop: async () => undefined,
        },
        signal: new AbortController().signal,
        setStageInFlight: () => undefined,
        recordFailure: async () => undefined,
        onPreempted: () => undefined,
      };

      const ran = await runEmbedStage(stageCtx);
      expect(ran).toBe(true);
      expect(batchSizes).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
    });
  });
});

describe('non-correlated person, author, and conversation_query filters', () => {
  test('listItems matches person, author, and conversation_query accurately', async () => {
    await withTempStore(async (store) => {
      const now = Date.now();
      const acct = await store.upsertAccount({
        source: 'chat-feed',
        part: 'messages',
        external_account_id: 'u1',
        display_name: 'Chat',
      });
      const conv = await store.upsertConversation({
        account_id: acct.id,
        external_id: 'c1',
        kind: 'group',
        title: 'Mac Studio Tuning',
        last_item_at: now,
      });
      const person = await store.upsertPerson({
        display_name: 'Alice Example',
      });
      const aliceIdent = await store.upsertIdentity({
        person_id: person.id,
        source: 'chat-feed',
        kind: 'email',
        value_norm: 'alice@example.com',
        display_name: 'Alice Example',
        name_source: 'profile',
        link_reason: 'self',
      });
      const msg1 = await store.upsertItem({
        account_id: acct.id,
        source: 'chat-feed',
        part: 'messages',
        external_id: 'm1',
        conversation_id: conv.id,
        sender_identity_id: aliceIdent.id,
        media_kind: 'text',
        message_kind: 'message',
        title: 'Benchmarks',
        body_text: 'MLX benchmark results',
        body_hash: 'mh1',
        authored_at: now,
        saved_at: now,
        extract_status: 'ready',
      });
      await store.upsertItem({
        account_id: acct.id,
        source: 'chat-feed',
        part: 'messages',
        external_id: 'm2',
        media_kind: 'text',
        message_kind: 'message',
        title: 'Unrelated',
        body_text: 'Unrelated note',
        body_hash: 'mh2',
        authored_at: now - 1000,
        saved_at: now - 1000,
        extract_status: 'ready',
      });

      const scope = createPrivateReadScope('filter-test');
      const byPerson = await store.listItems(scope, {
        filter: { person: 'alice@example.com' },
        limit: 10,
      });
      expect(byPerson.items.map((i) => i.id)).toEqual([msg1.item_id]);

      const byAuthor = await store.listItems(scope, {
        filter: { author: 'Alice Example' },
        limit: 10,
      });
      expect(byAuthor.items.map((i) => i.id)).toEqual([msg1.item_id]);

      const byConv = await store.listItems(scope, {
        filter: { conversation_query: 'Mac Studio' },
        limit: 10,
      });
      expect(byConv.items.map((i) => i.id)).toEqual([msg1.item_id]);
    });
  });
});
