import { expect, test } from '../../../../testkit.ts';
import { mapChatConversation } from '../../src/connectors/chat-kit.ts';
import { createIngestHandler } from '../../src/connectors/ingest.ts';
import type {
  NormalizedBatch,
  NormalizedConversation,
  NormalizedSenderIdentity,
} from '../../src/contracts/connector.ts';
import { createQueue } from '../../src/queue/index.ts';
import { observeStore } from '../queue/class-store.ts';
import {
  addAccount,
  item,
  limits,
  part,
  queueDeps,
  scriptedConnector,
  source,
  withStore,
} from '../queue/fixture.ts';
import { token } from './push-fixture.ts';

const smallLimits = { ...limits, PUSH_BATCH_MAX_ITEMS: 2 };
const members: NormalizedSenderIdentity[] = Array.from({ length: 5 }, (_, i) => ({
  kind: 'handle',
  value_norm: `member-${i}`,
  name_source: 'profile',
}));
const chat = (id: string, extra: Partial<NormalizedConversation> = {}) => ({
  ...mapChatConversation(id, 'group', 'Trail Group'),
  ...extra,
});
const prefix = { items: [item('first')], cursor: { page: 1 } };
const oversized: Record<string, NormalizedBatch> = {
  items: { ...prefix, items: [item('first'), item('second'), item('third')] },
  conversations: { ...prefix, conversations: [chat('a'), chat('b'), chat('c')] },
  alias_external_ids: {
    ...prefix,
    conversations: [chat('a', { alias_external_ids: ['one', 'two', 'three'] })],
  },
  folders: {
    ...prefix,
    folders: ['one', 'two', 'three'].map((name) => ({
      external_id: name,
      name,
      grouping_kind: 'folder',
    })),
  },
  participants: { ...prefix, conversations: [chat('a', { participants: members.slice(0, 3) })] },
};

for (const [field, batch] of Object.entries(oversized)) {
  for (const door of ['push', 'connector'] as const) {
    test(`${door} refuses oversized ${field} before any write`, async () => {
      await withStore(async (store) => {
        const account = await addAccount(store);
        const writes: string[] = [];
        let insideEmit = door === 'push';
        const observed = observeStore(store, (method, _, run) => {
          if (insideEmit && /^(upsert|update|record|ensure|join)/.test(method)) writes.push(method);
          return run();
        });
        if (door === 'push') {
          const result = await createIngestHandler({ store: observed, limits: smallLimits }).ingest(
            { account_id: account.id, source, part },
            batch,
            token,
          );
          expect({ accepted: result.accepted, writes }).toEqual({ accepted: 0, writes: [] });
          expect(result.errors?.some(({ message }) => message.includes(field))).toBe(true);
          return;
        }

        let refusal: string | undefined;
        const connector = scriptedConnector(async (ctx) => {
          insideEmit = true;
          try {
            await ctx.emit(batch);
          } catch (error) {
            refusal = String(error);
          } finally {
            insideEmit = false;
          }
          return { outcome: 'ok', items_emitted: 0 };
        });
        const queue = createQueue({ ...queueDeps(observed, [connector]), limits: smallLimits });
        try {
          await queue.requestFreshness({ source }, { force: true });
        } finally {
          await queue.stop();
        }
        expect(writes).toEqual([]);
        expect(refusal).toContain(field);
        expect((await store.getAccount(account.id))?.cursor_json).toBe('{}');
      });
    });
  }
}

test('one chat imports a roster longer than the batch limit across successive pages', async () => {
  await withStore(async (store) => {
    const account = await addAccount(store);
    const created: string[] = [];
    const observed = observeStore(store, (method, _, run) => {
      if (method === 'upsertPerson') created.push(method);
      return run();
    });
    const connector = scriptedConnector(async (ctx) => {
      const bound = ctx.limits.PUSH_BATCH_MAX_ITEMS;
      for (let start = 0; start < members.length; start += bound) {
        const page = members.slice(start, start + bound);
        await ctx.emit({
          items: [{ ...item(`page-${start}`), conversation_external_id: 'trail' }],
          conversations: [
            mapChatConversation('trail', 'group', 'Trail Group', { participants: page }),
          ],
          cursor: { next: start + page.length },
        });
      }
      return { outcome: 'ok', items_emitted: Math.ceil(members.length / bound) };
    });
    const queue = createQueue({ ...queueDeps(observed, [connector]), limits: smallLimits });
    try {
      const result = await queue.requestFreshness({ source }, { force: true });
      expect(result.sources.map(({ outcome }) => outcome)).toEqual(['synced']);
    } finally {
      await queue.stop();
    }
    const ids = await Promise.all(
      members.map(({ kind, value_norm }) => store.findIdentity({ source, kind, value_norm })),
    );
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids.map((identity) => identity?.person_id)).size).toBe(members.length);
    expect(created).toHaveLength(members.length);
    expect(JSON.parse((await store.getAccount(account.id))!.cursor_json)).toEqual({
      next: members.length,
    });
  });
});
