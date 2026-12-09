import { isDeepStrictEqual } from 'node:util';
import { expect, test, withTempDir } from '../../../../testkit.ts';
import type { Store } from '../../src/contracts/store.ts';
import { createPrivateReadScope, type ListInput } from '../../src/types.ts';
import { createVerbs } from '../../src/verbs/index.ts';
import { createFakeModelRouter, openTestStore, settlePrivate } from './helpers.ts';

for (const kind of ['folder', 'conversation'] as const) {
  test(`list resolves every ${kind} name through the same resolver`, async () => {
    await withTempDir('olympus-verbs-name-resolution-', async (dir) => {
      const { store, limits } = await openTestStore(dir);
      try {
        const account = await store.upsertAccount({
          source: 'syn-src',
          external_account_id: 'names',
          display_name: 'Synthetic archive',
        });
        const ids: string[] = [];
        for (const [index, title] of [
          'Café Atlas',
          'Café Atlas Annex',
          'Café Atlas Depot',
        ].entries()) {
          const entity =
            kind === 'folder'
              ? await store.upsertFolder({
                  account_id: account.id,
                  external_id: `group-${index}`,
                  name: title,
                })
              : await store.upsertConversation({
                  account_id: account.id,
                  external_id: `group-${index}`,
                  kind: 'group',
                  title,
                });
          ids.push(entity.id);
          const hash = `name-fixture-${index}`;
          const item = await store.upsertItem({
            source: account.source,
            account_id: account.id,
            external_id: `item-${index}`,
            ...(kind === 'folder' ? { folder_ids: [entity.id] } : { conversation_id: entity.id }),
            media_kind: 'text',
            body_text: 'Fixture message',
            body_hash: hash,
            saved_at: index + 1,
            extract_status: 'ready',
          });
          await settlePrivate(store, item.item_id, hash);
        }

        const lookups: { query: string; kinds: Parameters<Store['searchNames']>[3] }[] = [];
        const observedStore: Store = {
          ...store,
          searchNames(scope, query, limit, kinds) {
            lookups.push({ query, kinds });
            return store.searchNames(scope, query, limit, kinds);
          },
        };
        const models = createFakeModelRouter({ enableEmbed: false }).router;
        const verbs = createVerbs({ store: observedStore, limits, models });
        const scope = createPrivateReadScope('name-reader');

        const cases = [
          { query: 'café atlas', matches: [ids[0]], candidates: undefined },
          { query: 'annex', matches: [ids[1]], candidates: undefined },
          { query: 'atlas', matches: [], candidates: [...ids].sort() },
          { query: 'observatory', matches: [], candidates: [] },
        ];
        const observed = [];
        for (const { query } of cases) {
          const direct = await verbs.resolveNames(scope, query, [kind]);
          const resolverLookups = lookups.splice(0);
          expect(resolverLookups).toEqual([{ query, kinds: [kind] }]);
          const input: ListInput =
            kind === 'folder'
              ? { kind: 'folders', folder: query }
              : { kind: 'conversations', conversation_query: query };
          const result = await verbs.list(scope, input);
          if (result.status !== 'done') throw new Error('Expected list to complete');
          const matches =
            kind === 'folder'
              ? result.folders?.map((row) => row.folder_id)
              : result.conversations?.map((row) => row.conversation_id);
          observed.push({
            query,
            matches: matches ?? [],
            candidates: result.candidates?.map((candidate) => candidate.id).sort(),
            usedResolver: isDeepStrictEqual(lookups.splice(0), resolverLookups),
            candidatesAgree:
              result.candidates === undefined ||
              result.candidates.every((candidate) =>
                direct.some((match) => match.id === candidate.id),
              ),
          });
        }
        expect(observed).toEqual(
          cases.map((entry) => ({
            ...entry,
            usedResolver: true,
            candidatesAgree: true,
          })),
        );
      } finally {
        await store.close();
      }
    });
  });
}
