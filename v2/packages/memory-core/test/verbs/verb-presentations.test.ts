import { expect, test, withTempDir } from '../../../../testkit.ts';
import { FORWARDED_ORIGIN_UNKNOWN } from '../../src/contracts/connector.ts';
import { LEVEL_SECURE, createElevatedReadScope, createPrivateReadScope } from '../../src/types.ts';
import { createVerbs } from '../../src/verbs/index.ts';
import { createFakeModelRouter, openTestStore } from './helpers.ts';
import { done, makeArchive, observeStore } from './observed-store.ts';

const privateScope = createPrivateReadScope('presentation-private');
const secureScope = createElevatedReadScope({
  maxLevel: LEVEL_SECURE,
  callerId: 'presentation-secure',
  reason: 'Synthetic presentation fixtures',
});

for (const verb of ['list', 'read', 'search'] as const) {
  test(`(e) ${verb} explains omitted text including inherited names-only and identical folder names`, async () => {
    await withTempDir('olympus-verb-reasons-', async (dir) => {
      const { store, limits } = await openTestStore(dir);
      try {
        const archive = await makeArchive(store);
        const parent = await store.upsertFolder({
          account_id: archive.account.id,
          external_id: 'names-root',
          name: 'Root',
          sync_mode: 'names_only',
        });
        const child = await store.upsertFolder({
          account_id: archive.account.id,
          external_id: 'names-child',
          name: 'Shared',
          path: 'Root/Shared',
          parent_folder_id: parent.id,
        });
        const full = await store.upsertFolder({
          account_id: archive.account.id,
          external_id: 'full',
          name: 'Shared',
          path: 'Full/Shared',
          sync_mode: 'full',
        });
        const namesOnly = await archive.add({
          title: 'Basalt inventory',
          item: { folder_ids: [child.id], extract_status: 'skipped' },
        });
        const pending = await archive.add({
          title: 'Basalt pending',
          item: { folder_ids: [full.id], extract_status: 'pending' },
        });
        const secure = await archive.add({ body: 'Basalt Secure entry', tier: LEVEL_SECURE });
        const readable = await archive.add({
          body: 'Basalt readable entry',
          item: { folder_ids: [full.id] },
        });
        const observed = observeStore(store);
        const fake = createFakeModelRouter({ enableEmbed: false });
        const verbs = createVerbs({ store: observed.store, models: fake.router, limits });
        for (const scope of [privateScope, secureScope]) {
          const rows =
            verb === 'list'
              ? (done(await verbs.list(scope, {})).items ?? []).map((row) => ({
                  ...row,
                  text: row.preview,
                }))
              : verb === 'search'
                ? done(await verbs.search(scope, { query: 'basalt' })).hits.map((row) => ({
                    ...row,
                    text: row.snippet,
                  }))
                : done(
                    await verbs.read(scope, {
                      item_ids: [namesOnly.id, pending.id, secure.id, readable.id],
                    }),
                  ).items;
          const byId = new Map(rows.map((row) => [row.item_id, row]));
          expect(byId.get(namesOnly.id)?.text).toBeNull();
          expect(byId.get(namesOnly.id)?.omitted_reason).toBe('names_only');
          expect(byId.get(pending.id)?.text).toBeNull();
          expect(byId.get(pending.id)?.omitted_reason).toBe('pending_extract');
          expect(byId.get(readable.id)?.text).toContain(readable.body);
          expect(byId.get(readable.id)?.omitted_reason).toBeUndefined();
          if (scope === privateScope || verb === 'list') {
            expect(byId.get(secure.id)?.text).toBeNull();
            expect(byId.get(secure.id)?.omitted_reason).toBe('secure_withheld');
          }
        }
      } finally {
        await store.close();
      }
    });
  });
}

for (const verb of ['list', 'search'] as const) {
  test(`MH5: ${verb} renders sender labels in excerpts`, async () => {
    await withTempDir('olympus-verb-senders-', async (dir) => {
      const { store, limits } = await openTestStore(dir);
      try {
        const archive = await makeArchive(store);
        const person = await store.upsertPerson({ display_name: 'Sam Reed' });
        const sender = await store.upsertIdentity({
          person_id: person.id,
          kind: 'handle',
          value_norm: 'sam-reed',
          source: archive.account.source,
          display_name: 'Sam Reed',
          name_source: 'contact',
          link_reason: 'synthetic fixture',
        });
        const fixtures = [
          { item: { is_from_me: true }, label: 'You' },
          {
            item: { sender_identity_id: sender.id, forwarded_from: 'Lee Soto' },
            label: 'Sam Reed (forwarded from Lee Soto)',
          },
          {
            item: { sender_identity_id: sender.id, forwarded_from: FORWARDED_ORIGIN_UNKNOWN },
            label: 'Sam Reed (forwarded)',
          },
          {
            item: { sender_identity_id: sender.id, quoted_author: 'Ada Hill' },
            label: 'Sam Reed [quoting Ada Hill]',
          },
        ];
        const expected = new Map<string, { body: string; label: string }>();
        for (const fixture of fixtures) {
          const row = await archive.add({
            body: `basalt sample ${expected.size}`,
            item: { media_kind: 'text', ...fixture.item },
          });
          expected.set(row.id, { body: row.body!, label: fixture.label });
        }
        const fake = createFakeModelRouter({ enableEmbed: false });
        const verbs = createVerbs({
          store: observeStore(store).store,
          models: fake.router,
          limits,
        });
        const excerpts =
          verb === 'list'
            ? (done(await verbs.list(privateScope, {})).items ?? []).map(
                (row) => [row.item_id, row.preview] as const,
              )
            : done(await verbs.search(privateScope, { query: 'basalt' })).hits.map(
                (row) => [row.item_id, row.snippet] as const,
              );
        expect(excerpts).toHaveLength(fixtures.length);
        for (const [id, excerpt] of excerpts) {
          expect(excerpt).toContain(expected.get(id)!.label);
          expect(excerpt).toContain(expected.get(id)!.body);
        }
      } finally {
        await store.close();
      }
    });
  });
}

test('R19/A2: list, read, search and answer honor a caller-supplied abort signal', async () => {
  await withTempDir('olympus-verbs-abort-signal-', async (dir) => {
    const { store, limits } = await openTestStore(dir);
    try {
      const archive = await makeArchive(store);
      const row = await archive.add({ body: 'Basalt entry' });
      const observed = observeStore(store);
      const fake = createFakeModelRouter({ enableEmbed: false });
      const verbs = createVerbs({ store: observed.store, models: fake.router, limits });
      const cancelled = new AbortController();
      cancelled.abort(new Error('Synthetic caller stopped the verb'));
      const opts = { signal: cancelled.signal };
      const cases = {
        list: () => verbs.list(privateScope, { kind: 'count' }, opts),
        read: () => verbs.read(privateScope, { item_ids: [row.id] }, opts),
        search: () => verbs.search(privateScope, { query: 'basalt' }, opts),
        answer: () => verbs.answer(privateScope, { item_ids: [row.id], question: 'basalt' }, opts),
      };
      for (const invoke of Object.values(cases)) {
        await expect(invoke()).rejects.toThrow('Synthetic caller stopped the verb');
      }
    } finally {
      await store.close();
    }
  });
});
