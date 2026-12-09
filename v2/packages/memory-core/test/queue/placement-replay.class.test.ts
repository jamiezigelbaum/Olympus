import { lstat, mkdir, readFile, readdir, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, test, withTempDir } from '../../../../testkit.ts';
import { accountHelperFolder, accountOriginalPath } from '../../src/account-files.ts';
import { hashExternalItemId } from '../../src/connectors/ingest.ts';
import type { Store } from '../../src/contracts/store.ts';
import type { UpsertItemInput, UpsertItemResult } from '../../src/contracts/store-types.ts';
import { createQueue } from '../../src/queue/index.ts';
import { observeStore } from './class-store.ts';
import {
  addAccount,
  descriptor,
  epoch,
  item,
  openFixtureStore,
  queueDeps,
  scriptedConnector,
  source,
  storedItems,
  withStore,
} from './fixture.ts';

const local = { helper: 'fixture-bridge', handover: 'handover' };
const helpers = { [local.helper]: { program: process.execPath, actions: {} } };

function record(id: string) {
  return {
    ...item(id),
    body_text: id,
    media_kind: 'document' as const,
    attachment_ref: { local_path: `handover/${id}.txt`, mime_type: 'text/plain' },
  };
}

async function setup(
  store: Store,
  dir: string,
  accountId: string,
  seedFiles = true,
  beforeDeclinedPlacement?: (itemId: string) => Promise<void>,
) {
  const helper = accountHelperFolder(dir, accountId);
  const path = (id: string) =>
    accountOriginalPath(dir, accountId, hashExternalItemId(accountId, id));
  const originals = dirname(path('path-probe'));
  if (seedFiles) {
    await mkdir(join(helper, local.handover), { recursive: true });
    for (const id of ['parcel', 'declined']) {
      await writeFile(join(helper, local.handover, `${id}.txt`), id);
    }
  }
  const events: string[] = [];
  const writes: UpsertItemResult[] = [];
  let obstruct = false;
  const recorded = observeStore(store, async (method, args, run) => {
    if (method === 'upsertItem') {
      const input = args[0] as UpsertItemInput;
      const result = await (run() as Promise<UpsertItemResult>);
      events.push(`write:${input.external_id}`);
      writes.push(result);
      if (obstruct && input.external_id === 'parcel') {
        await mkdir(path('parcel'), { recursive: true });
        obstruct = false;
      }
      return result;
    }
    if (method === 'placeOriginal') {
      const { item_id, helper_rel } = args[0] as Parameters<Store['placeOriginal']>[0];
      const row = writes.findLast((write) => write.item_id === item_id);
      if (row?.original !== 'local') throw new Error('Placement preceded its item write');
      if (helper_rel === 'handover/declined.txt') {
        await beforeDeclinedPlacement?.(item_id);
      }
      const result = await run();
      events.push(`place:${helper_rel}:${result}`);
      return result;
    }
    if (method === 'updateAccountHealth') {
      const patch = args[1] as { cursor_json?: string };
      if (patch.cursor_json) events.push(`cursor:${JSON.parse(patch.cursor_json).page}`);
    }
    return run();
  });
  return {
    helper,
    originals,
    path,
    events,
    writes,
    recorded,
    obstructAfterCommit: () => {
      obstruct = true;
    },
  };
}

test('queue places each page-2 original before cursor and retries when a directory blocks placement', async () => {
  let screenDeclined = false;
  await withStore(
    async (store, dir) => {
      const account = await addAccount(store, { page: 0 });
      const fx = await setup(store, dir, account.id, true, async (id) => {
        screenDeclined = true;
        try {
          await store.rescreenItem(id);
        } finally {
          screenDeclined = false;
        }
      });
      const sent: unknown[] = [];
      const connector = scriptedConnector(
        async (ctx) => {
          const { page } = await ctx.getCursor();
          sent.push(page);
          if (page === 0) {
            const { accepted } = await ctx.emit({ items: [item('page-one')], cursor: { page: 1 } });
            return { outcome: 'ok', items_emitted: accepted };
          }
          const { accepted } = await ctx.emit({
            items: [record('parcel'), record('declined')],
            cursor: { page: 2 },
          });
          return { outcome: 'ok', items_emitted: accepted };
        },
        { ...descriptor, local },
      );
      const queue = createQueue({ ...queueDeps(fx.recorded, [connector]), dataDir: dir, helpers });
      const sync = () => queue.requestFreshness({ source }, { force: true });
      const cursor = async () => JSON.parse((await store.getAccount(account.id))!.cursor_json);
      try {
        await sync();
        expect(await cursor()).toEqual({ page: 1 });
        fx.events.length = 0;
        fx.obstructAfterCommit();
        await sync();
        expect(await cursor()).toEqual({ page: 1 });
        expect(await readFile(join(fx.helper, 'handover/parcel.txt'), 'utf8')).toBe('parcel');
        expect(await readdir(fx.originals)).toEqual([hashExternalItemId(account.id, 'parcel')]);
        expect((await lstat(fx.path('parcel'))).isDirectory()).toBe(true);
        expect(fx.events).toContain('place:handover/parcel.txt:failed');

        await rmdir(fx.path('parcel'));
        fx.events.length = 0;
        await sync();
        expect(sent).toEqual([0, 1, 1]);
        expect(fx.events).toEqual([
          'write:parcel',
          'write:declined',
          'place:handover/parcel.txt:placed',
          'place:handover/declined.txt:not_wanted',
          'cursor:2',
        ]);
        expect(await cursor()).toEqual({ page: 2 });
        expect(await readdir(fx.originals)).toEqual([hashExternalItemId(account.id, 'parcel')]);
        expect(await readFile(fx.path('parcel'), 'utf8')).toBe('parcel');
        expect(await readFile(join(fx.helper, 'handover/declined.txt'), 'utf8')).toBe('declined');
        fx.events.length = 0;
        await sync();
        expect(fx.events).toEqual([]);
      } finally {
        await queue.stop();
      }
    },
    (body) => screenDeclined && body === 'declined',
  );
});

test('queue restarts after item commit with no cursor and places the replayed original once', async () => {
  await withTempDir('olympus-placement-restart-', async (dir) => {
    const initial = await openFixtureStore(dir);
    const { account, committed, helper } = await (async () => {
      try {
        const account = await addAccount(initial, { page: 1 });
        const { media_kind, body_text, saved_at } = record('parcel');
        const committed = await initial.upsertItem({
          account_id: account.id,
          source,
          part: descriptor.parts[0]!.partId,
          external_id: 'parcel',
          media_kind,
          body_text,
          saved_at,
          extract_status: 'ready',
          original: { kind: 'local', mime_type: 'text/plain' },
        });
        const helper = accountHelperFolder(dir, account.id);
        await mkdir(join(helper, local.handover), { recursive: true });
        await writeFile(join(helper, 'handover/parcel.txt'), 'parcel');

        // Durable state at the crash boundary: the row exists, cursor and original are pending.
        return { account, committed, helper };
      } finally {
        await initial.close();
      }
    })();
    const restarted = await openFixtureStore(dir);
    try {
      const fx = await setup(restarted, dir, account.id, false);
      const attempts: unknown[] = [];
      const connector = scriptedConnector(
        async (ctx) => {
          attempts.push(await ctx.getCursor());
          const { accepted } = await ctx.emit({ items: [record('parcel')], cursor: { page: 2 } });
          return { outcome: 'ok', items_emitted: accepted };
        },
        { ...descriptor, local },
      );
      const queue = createQueue({ ...queueDeps(fx.recorded, [connector]), dataDir: dir, helpers });
      try {
        await queue.requestFreshness({ source }, { force: true });
        expect(attempts).toEqual([{ page: 1 }]);
        expect(
          fx.writes.map(({ item_id, created, body_changed }) => ({
            item_id,
            created,
            body_changed,
          })),
        ).toEqual([{ item_id: committed.item_id, created: false, body_changed: false }]);
        expect(fx.events).toEqual(['write:parcel', 'place:handover/parcel.txt:placed', 'cursor:2']);
        expect(await readdir(fx.originals)).toEqual([committed.item_id]);
        expect(await readFile(fx.path('parcel'), 'utf8')).toBe('parcel');
        await expect(lstat(join(helper, 'handover/parcel.txt'))).rejects.toThrow('ENOENT');
      } finally {
        await queue.stop();
      }
    } finally {
      await restarted.close();
    }
  });
});

for (const replay of ['adjacent', 'after another page'] as const) {
  test(`ingest replays the same history chunk ${replay} without changing either message`, async () => {
    await withStore(async (store, dir) => {
      const account = await addAccount(store);
      const fx = await setup(store, dir, account.id);
      const files = ['history-1.json', 'history-2.json'];
      const messages = [record('parcel'), { ...item('follow-up'), body_text: 'Parcel received.' }];
      const payload = JSON.stringify({ items: messages });
      for (const file of files) await writeFile(join(fx.helper, local.handover, file), payload);
      const counts: number[] = [];
      const snapshots: Awaited<ReturnType<typeof storedItems>>[] = [];
      const attempted: string[] = [];
      const connector = scriptedConnector(
        async (ctx) => {
          for (const [index, file] of files.entries()) {
            if (index > 0 && replay === 'after another page') {
              // Evict the last-payload shortcut without changing either message.
              await ctx.emit({ items: [] });
            }
            const rel = `handover/${file}`;
            const input = await ctx.local!.read(rel);
            if (input.outcome !== 'ok') return { outcome: input.outcome, items_emitted: 0 };
            attempted.push(file);
            const now = Date.now;
            Date.now = () => epoch + index;
            try {
              const result = await ctx.emit(JSON.parse(new TextDecoder().decode(input.bytes)));
              counts.push(result.accepted);
              snapshots.push(await storedItems(store));
            } finally {
              Date.now = now;
            }
          }
          return {
            outcome: 'ok',
            items_emitted: counts.reduce((total, count) => total + count, 0),
          };
        },
        { ...descriptor, local },
      );
      const queue = createQueue({ ...queueDeps(fx.recorded, [connector]), dataDir: dir, helpers });
      try {
        await queue.requestFreshness({ source }, { force: true });
        expect(attempted).toEqual(files);
        expect(counts).toEqual([2, 0]);
        expect(
          fx.writes.slice(2).every(({ created, body_changed }) => !created && !body_changed),
        ).toBe(true);
        const rows = await storedItems(store);
        expect(rows.map(({ external_id, body_text }) => [external_id, body_text]).sort()).toEqual(
          messages.map(({ external_id, body_text }) => [external_id, body_text]).sort(),
        );
        expect(snapshots).toEqual([rows, rows]);
        expect(await readdir(fx.originals)).toEqual([
          rows.find(({ external_id }) => external_id === 'parcel')!.id,
        ]);
        expect(await readFile(fx.path('parcel'), 'utf8')).toBe('parcel');
      } finally {
        await queue.stop();
      }
    });
  });
}
