import { expect, test } from '../../../../testkit.ts';
import { createIngestHandler } from '../../src/connectors/ingest.ts';
import type { NormalizedFolderMembers } from '../../src/contracts/connector.ts';
import type { ApplyFolderMembersInput, UpsertItemInput } from '../../src/contracts/store-types.ts';
import { observeStore } from '../queue/class-store.ts';
import {
  addAccount,
  elevatedScope,
  item,
  limits,
  part,
  source,
  storedItems,
  withStore,
} from '../queue/fixture.ts';
import { token } from './push-fixture.ts';

const folder = {
  external_id: 'trail-notes',
  grouping_kind: 'folder',
  name: 'Trail notes',
} as const;

test('ingest sends each folder page to the store and omits folder_ids when no folders are named', async () => {
  await withStore(async (store) => {
    const account = await addAccount(store);
    const memberships: ApplyFolderMembersInput[] = [];
    const writes: UpsertItemInput[] = [];
    const recorded = observeStore(store, (method, args, run) => {
      if (method === 'applyFolderMembers') memberships.push(args[0] as ApplyFolderMembersInput);
      if (method === 'upsertItem') writes.push(args[0] as UpsertItemInput);
      return run();
    });
    const pages: NormalizedFolderMembers[] = [
      {
        folder_external_id: folder.external_id,
        part,
        item_external_ids: ['first'],
        listing: 'pass',
        last: false,
      },
      {
        folder_external_id: folder.external_id,
        part,
        item_external_ids: ['second'],
        listing: 'pass',
        last: true,
      },
    ];
    const { ingest } = createIngestHandler({ store: recorded, limits });
    const envelope = { account_id: account.id, source, part };
    const seeded = await ingest(
      envelope,
      {
        folders: [folder],
        items: [item('first'), { ...item('second'), folder_external_ids: [] }],
      },
      token,
    );
    expect(seeded.accepted).toBe(2);

    // Membership-only pages differ in their membership payload even though both item lists are empty.
    for (const [index, page] of pages.entries()) {
      const result = await ingest(
        envelope,
        { items: [], folder_members: [page], cursor: { page: index + 1 } },
        token,
      );
      expect(result.rejected).toBe(0);
    }
    const { folders } = await store.listFolders(elevatedScope, {
      filter: { account_id: account.id },
      limit: 10,
    });
    expect(folders).toHaveLength(1);
    const folderFilter = { account_id: account.id, folder: folders[0]!.folder_id };
    const folderItems = async () =>
      (await store.listItems(elevatedScope, { filter: folderFilter, limit: 10 })).items
        .map(({ external_id }) => external_id)
        .sort();
    expect(await folderItems()).toEqual(['first', 'second']);

    const updated = await ingest(
      envelope,
      { items: [{ ...item('first'), body_text: 'A new made-up note.' }] },
      token,
    );
    expect(updated.updated).toBe(1);
    expect(await folderItems()).toEqual(['first', 'second']);
    expect({
      memberships,
      folderIds: writes.map((input) => Object.hasOwn(input, 'folder_ids')),
    }).toEqual({
      memberships: pages.map((page) => ({ account_id: account.id, ...page })),
      folderIds: [false, false, false],
    });
  });
});

test('ingest refuses the entire batch for an oversized folder member page', async () => {
  await withStore(async (store) => {
    const account = await addAccount(store, { page: 1 });
    const writes: string[] = [];
    const recorded = observeStore(store, (method, _args, run) => {
      if (['upsertItem', 'upsertFolder', 'applyFolderMembers'].includes(method))
        writes.push(method);
      return run();
    });
    const { ingest } = createIngestHandler({
      store: recorded,
      limits: { ...limits, PUSH_BATCH_MAX_ITEMS: 2 },
    });
    const result = await ingest(
      { account_id: account.id, source, part },
      {
        folders: [folder],
        items: [item('first')],
        folder_members: [
          {
            folder_external_id: folder.external_id,
            part,
            item_external_ids: ['first', 'second', 'third'],
            listing: 'pass',
            last: true,
          },
        ],
        cursor: { page: 2 },
      },
      token,
    );
    expect({
      accepted: result.accepted,
      refused: result.rejected > 0,
      writes,
      items: await storedItems(store),
      cursor: JSON.parse((await store.getAccount(account.id))!.cursor_json),
    }).toEqual({ accepted: 0, refused: true, writes: [], items: [], cursor: { page: 1 } });
  });
});
