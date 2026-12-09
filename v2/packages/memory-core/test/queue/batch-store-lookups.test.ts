import { expect, test } from '../../../../testkit.ts';
import { hashExternalItemId } from '../../src/connectors/ingest.ts';
import type { NormalizedBatch } from '../../src/contracts/connector.ts';
import type { Store } from '../../src/contracts/store.ts';
import type { UpsertItemInput } from '../../src/contracts/store-types.ts';
import { createQueue } from '../../src/queue/index.ts';
import { observeStore } from './class-store.ts';
import { addAccount, item, queueDeps, scriptedConnector, source, withStore } from './fixture.ts';

test('later batches in the same sync ask the store again for items, chats, aliases and folders', async () => {
  await withStore(async (store) => {
    const account = await addAccount(store);
    const groups = Array.from({ length: 12 }, (_, n) => ({
      chat: `chat-${n}`,
      alias: `alias-${n}`,
      folder: `folder-${n}`,
      parent: `parent-${n}`,
    }));
    const calls: (keyof Store)[] = [];
    let observeProbe = false;
    const writes: UpsertItemInput[] = [];
    const recorded = observeStore(store, (method, args, run) => {
      if (observeProbe) {
        calls.push(method);
        if (method === 'upsertItem') writes.push(args[0] as UpsertItemInput);
      }
      return run();
    });

    const known: boolean[] = [];
    const accepted: number[] = [];
    const lookedUp: Record<'item' | 'chat' | 'alias' | 'folder', number> = {
      item: 0,
      chat: 0,
      alias: 0,
      folder: 0,
    };
    const connector = scriptedConnector(async (ctx) => {
      for (const { chat, alias, folder, parent } of groups) {
        const batch: NormalizedBatch = {
          conversations: [
            { external_id: chat, alias_external_ids: [alias], title: chat, kind: 'group' },
          ],
          folders: [{ external_id: folder, grouping_kind: 'folder', name: folder }],
          items: [
            { ...item(parent), conversation_external_id: chat, folder_external_ids: [folder] },
          ],
        };
        accepted.push((await ctx.emit(batch)).accepted);
        // Prime the item lookup before asking again in the later batch.
        known.push(await ctx.isKnownExternalId(parent));
      }

      observeProbe = true;
      for (const { chat, alias, folder, parent } of groups) {
        calls.length = 0;
        known.push(await ctx.isKnownExternalId(parent));
        if (calls.includes('getItem')) lookedUp.item += 1;

        for (const [kind, externalId] of [
          ['chat', chat],
          ['alias', alias],
        ] as const) {
          calls.length = 0;
          accepted.push(
            (
              await ctx.emit({
                items: [
                  {
                    ...item(`${kind}-child-${parent}`),
                    parent_external_id: parent,
                    conversation_external_id: externalId,
                    folder_external_ids: [folder],
                  },
                ],
              })
            ).accepted,
          );
          if (calls.some((method) => /^(find|get|list|resolve).*conversation/i.test(method))) {
            lookedUp[kind] += 1;
          }
          if (kind === 'chat' && calls.includes('listFolders')) lookedUp.folder += 1;
        }
      }
      return { outcome: 'ok', items_emitted: accepted.reduce((sum, count) => sum + count, 0) };
    });
    const queue = createQueue(queueDeps(recorded, [connector]));
    try {
      const report = await queue.requestFreshness({ source }, { force: true });
      expect(report.sources.map(({ outcome }) => outcome)).toEqual(['synced']);
      expect(known).toEqual(groups.flatMap(() => [true, true]));
      expect(accepted).toEqual(groups.flatMap(() => [1, 1, 1]));
      expect(lookedUp).toEqual({
        item: groups.length,
        chat: groups.length,
        alias: groups.length,
        folder: groups.length,
      });
      for (const [index, { parent }] of groups.entries()) {
        const [fromChat, fromAlias] = writes.slice(index * 2, index * 2 + 2);
        expect(fromChat?.parent_item_id).toBe(hashExternalItemId(account.id, parent));
        expect(fromAlias?.parent_item_id).toBe(fromChat?.parent_item_id);
        expect(fromChat?.conversation_id).toBeTruthy();
        expect(fromAlias?.conversation_id).toBe(fromChat?.conversation_id);
        expect(fromChat?.folder_ids).toHaveLength(1);
        expect(fromAlias?.folder_ids).toEqual(fromChat?.folder_ids);
      }
    } finally {
      await queue.stop();
    }
  });
});
