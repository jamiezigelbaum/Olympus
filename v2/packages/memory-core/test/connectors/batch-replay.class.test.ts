import { createHash } from 'node:crypto';
import { expect, test } from '../../../../testkit.ts';
import { createIngestHandler } from '../../src/connectors/ingest.ts';
import type { NormalizedBatch } from '../../src/contracts/connector.ts';
import type { Store } from '../../src/contracts/store.ts';
import { observeStore } from '../queue/class-store.ts';
import {
  addAccount,
  elevatedScope,
  item,
  limits,
  part,
  source,
  withStore,
} from '../queue/fixture.ts';
import { batchPairs, observeBatchPair } from './batch-pair-fixture.ts';
import { token } from './push-fixture.ts';

const payloadMethods = new Set<keyof Store>([
  'upsertConversation',
  'upsertFolder',
  'upsertPerson',
  'upsertIdentity',
  'upsertItem',
]);

function makeBatch(seed: number): NormalizedBatch {
  const root = `root-${seed}`;
  const edit = `edit-${seed}`;
  const removed = `removed-${seed}`;
  return {
    conversations: [{ external_id: 'conversation', kind: 'group', title: 'Camp chat' }],
    folders: [{ external_id: 'folder', grouping_kind: 'folder', name: 'Camp notes' }],
    items: [
      { ...item(`child-${seed}`), parent_external_id: root },
      { ...item(root), conversation_external_id: 'conversation', folder_external_ids: ['folder'] },
      { ...item(edit), message_kind: 'edit', reply_to_external_ids: [root] },
      { ...item(`reaction-${seed}`), message_kind: 'reaction', reply_to_external_ids: [edit] },
      item(removed),
      { ...item(root), message_kind: 'edit', body_text: `Revised field note ${seed}` },
      { ...item(removed), status: 'deleted', body_text: null },
    ],
    cursor: { page: seed },
  };
}

async function replay(batch: NormalizedBatch, failure?: { at: number; afterCommit: boolean }) {
  return withStore(async (store) => {
    const account = await addAccount(store);
    const committed: string[] = [];
    let writes = 0;
    const interrupted = 'simulated interruption';
    const recorded = observeStore(store, async (method, args, run) => {
      const isCursor =
        method === 'updateAccountHealth' && Object.hasOwn(args[1] as object, 'cursor_json');
      if (!payloadMethods.has(method) && !isCursor) {
        return run();
      }
      writes += 1;
      const cut = writes === failure?.at;
      if (cut && !failure.afterCommit) {
        throw new Error(interrupted);
      }
      const result = await run();
      committed.push(isCursor ? 'cursor' : method);
      if (cut && failure.afterCommit) {
        throw new Error(interrupted);
      }
      return result;
    });
    const { ingest } = createIngestHandler({ store: recorded, limits });
    const send = () => ingest({ account_id: account.id, source, part }, batch, token);
    if (failure) {
      await expect(send()).rejects.toThrow(interrupted);
      const beforeReplay = JSON.parse((await store.getAccount(account.id))!.cursor_json);
      expect(beforeReplay).toEqual(committed.includes('cursor') ? batch.cursor : {});
    }
    expect((await send()).rejected).toBe(0);
    const conversation = (
      await store.listConversations(elevatedScope, {
        filter: { account_id: account.id },
        limit: 10,
      })
    ).conversations[0];
    const folder = (
      await store.listFolders(elevatedScope, { filter: { account_id: account.id }, limit: 10 })
    ).folders[0];
    const rows = [];
    const labelsById = new Map<string, string>();
    for (const external_id of new Set(batch.items.map((row) => row.external_id))) {
      const id = createHash('sha256')
        .update(account.id)
        .update('\0')
        .update(external_id)
        .digest('hex');
      labelsById.set(id, external_id);
    }
    for (const [id, external_id] of labelsById) {
      const row = await store.getItem(elevatedScope, id);
      rows.push({
        external_id,
        row: row && {
          status: row.status,
          body: row.body_text,
          kind: row.message_kind,
          parent: row.parent_item_id ? labelsById.get(row.parent_item_id) : null,
          inConversation: Boolean(
            conversation && row.conversation_id === conversation.conversation_id,
          ),
        },
      });
    }
    const edges = await store.getReplyEdges(
      elevatedScope,
      [...labelsById.keys()],
      limits.READ_MAX_ITEMS,
    );
    return {
      committed,
      snapshot: {
        rows,
        edges: edges
          .map((edge) => `${labelsById.get(edge.src_id)} -> ${labelsById.get(edge.dst_id)}`)
          .sort(),
        conversation: conversation?.title,
        folder: folder?.name,
        cursor: JSON.parse((await store.getAccount(account.id))!.cursor_json),
      },
    };
  });
}

test('(f) replay after an interruption at any write converges and advances the cursor once', async () => {
  const failures: string[] = [];
  for (const seed of [1, 2]) {
    const batch = makeBatch(seed);
    const control = await replay(batch);
    expect(control.committed.at(-1)).toBe('cursor');
    expect(
      control.snapshot.rows.find((row) => row.external_id === `removed-${seed}`)?.row,
    ).toBeNull();
    expect(control.snapshot.rows.find((row) => row.external_id === `root-${seed}`)?.row?.body).toBe(
      `Revised field note ${seed}`,
    );
    expect(control.snapshot.edges).toContain(`reaction-${seed} -> edit-${seed}`);
    expect(control.snapshot.cursor).toEqual(batch.cursor);
    for (let at = 1; at <= control.committed.length; at += 1) {
      for (const afterCommit of [false, true]) {
        const result = await replay(batch, { at, afterCommit });
        const cursorWrites = result.committed.filter((write) => write === 'cursor').length;
        if (cursorWrites !== 1 || result.committed.at(-1) !== 'cursor') {
          failures.push(
            `page ${seed}, write ${at}, ${afterCommit ? 'after' : 'before'} commit: ${cursorWrites} cursor writes`,
          );
        }
        expect(result.snapshot).toEqual(control.snapshot);
      }
    }
  }
  expect(failures).toEqual([]);
});

test('(f) pushed batches preserve the item union and count each newly stored item once', async () => {
  const failures: string[] = [];
  for (const { label, batches } of batchPairs()) {
    await withStore(async (store) => {
      const { id } = await addAccount(store);
      const { ingest } = createIngestHandler({ store, limits });
      const { differences } = await observeBatchPair(store, batches, (batch) =>
        ingest({ account_id: id, source, part }, batch, token),
      );
      failures.push(...differences.map((difference) => `${label}, ${difference}`));
    });
  }
  expect(failures).toEqual([]);
});
