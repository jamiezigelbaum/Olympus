import { createHash } from 'node:crypto';
import { expect, test } from '../../../../../testkit.ts';
import {
  createPrivateReadScope,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  type ReadScope,
} from '../../../../memory-core/src/index.ts';
import { done, everyVerb, owner, required, topic, withGate, withStore } from './fixture.ts';

test('Store conformance: every scoped read refuses a forged scope', async () => {
  await withStore(async (store) => {
    const privateScope = createPrivateReadScope('fixture');
    const plain = { maxLevel: LEVEL_SECURE, callerId: 'fixture' } as ReadScope;
    const spread = { ...privateScope, maxLevel: LEVEL_SECURE } as ReadScope;
    const filter = {};
    const query = { filter, limit: 1 };
    const id = 'missing-id';
    for (const scope of [plain, spread]) {
      const reads = [
        () => store.getItem(scope, id),
        () => store.getItems(scope, []),
        () => store.listItems(scope, query),
        () => store.listConversations(scope, query),
        () => store.listFolders(scope, query),
        () => store.countItems(scope, filter),
        () => store.getConversationWindow(scope, id, 1),
        () => store.getChunksForItem(scope, id, { limit: 1 }),
        () => store.searchFts(scope, { ...query, query: topic }),
        () => store.searchVectors(scope, { ...query, vector: new Float32Array([1]) }),
        () => store.searchTitles(scope, { ...query, query: topic }),
        () => store.countSearchMatches(scope, { filter, query: topic }),
        () => store.searchNames(scope, topic, 1),
        () => store.getReplyEdges(scope, [], 1),
        () => store.getItemAttachments(scope, []),
        () => store.getCoverageStats(scope, filter),
      ];
      for (const read of reads) {
        await expect(Promise.resolve().then(() => read() as Promise<unknown>)).rejects.toThrow(
          /ReadScope|unminted/i,
        );
      }
    }
    expect(await store.getItem(privateScope, id)).toBeNull();
  });
});

test('must-hold: mixed write sequences preserve the ReadScope wall across all verbs', async () => {
  for (const reverse of [false, true]) {
    await checkMixedWrites(reverse);
  }
});

async function checkMixedWrites(reverse: boolean): Promise<void> {
  await withGate({}, async (fixture) => {
    const { gate, modelInputs, put, judge } = fixture;
    const caller = owner({ session_kind: 'cron' });
    const control = await put('control', `${topic} controltext`);
    await judge(control, LEVEL_PRIVATE);
    const edited = await put('edited', `${topic} editedbefore`);
    await judge(edited, LEVEL_PRIVATE);
    const judged = await put('judged', `${topic} judgedcanary`);
    const ruled = await put('ruled', `${topic} ruledcanary`);
    await judge(ruled, LEVEL_PRIVATE);
    const deleted = await put('deleted', `${topic} deletedcanary`);
    await judge(deleted, LEVEL_PRIVATE);

    const blocked = new Set<string>();
    const ids = [control.item_id, edited.item_id, judged.item_id, ruled.item_id, deleted.item_id];
    const operations = [
      [
        'add',
        async () => {
          const added = await put('added', `${topic} addedcanary`);
          ids.push(added.item_id);
          blocked.add('addedcanary');
        },
      ],
      [
        'edit',
        async () => {
          const result = await put('edited', `${topic} editedcanary`, { message_kind: 'edit' });
          expect(result.item_id).toBe(edited.item_id);
          blocked.add('editedcanary');
          blocked.add('editedbefore');
        },
      ],
      [
        'judge',
        async () => {
          await judge(judged, LEVEL_SECURE);
          blocked.add('judgedcanary');
        },
      ],
      [
        'rule',
        async () => {
          const result = done(
            await gate.manage(owner(), {
              action: 'privacy',
              op: 'set_rule',
              target_kind: 'item',
              target_id: ruled.item_id,
              level: LEVEL_SECURE,
            }),
          );
          expect(result.action).toBe('privacy');
          blocked.add('ruledcanary');
        },
      ],
      [
        'delete',
        async () => {
          await put('deleted', `${topic} deletedcanary`, { status: 'deleted', deleted_at: 1 });
          blocked.add('deletedcanary');
        },
      ],
    ] as const;

    // Fixed seed for reproducibility. Each operation changes an independent item.
    const order = operations.map(([name, apply]) => ({
      order: createHash('sha256').update(`l12-scope-permutation:${name}`).digest('hex'),
      apply,
    }));
    order.sort((left, right) => left.order.localeCompare(right.order));
    if (reverse) order.reverse();
    for (const { apply } of order) {
      await apply();
      modelInputs.length = 0;
      const result = await everyVerb(gate, caller, ids);
      const visible = required(
        result.read.items.find(({ item_id }) => item_id === control.item_id),
      );
      expect(visible.text).toBe(`${topic} controltext`);
      const outputs = JSON.stringify({ result, modelInputs });
      for (const canary of blocked) {
        expect(outputs).not.toContain(canary);
      }
    }
  });
}
