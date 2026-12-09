// People reads have a bound, and the owner has one read (L0 Amendment 29).

import { expect, test, withTempDir } from '../../../testkit.ts';
import type { StoreCoreHelpers } from './store.ts';

export function registerStorePeopleBoundsConformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions } = helpers;

  test('A29: findPeopleByQuery returns at most limit people, ordered by display name then id', async () => {
    await withTempDir('olympus-store-a29-people-limit-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const names = ['Rowan Vale', 'Rowan Ash', 'Rowan Birch', 'Rowan Ash', 'Rowan Cedar'];
        for (const display_name of names) await store.upsertPerson({ display_name });
        await store.upsertPerson({ display_name: 'Sable Orr' });

        const all = await store.findPeopleByQuery('Rowan', names.length + 1);
        expect(all).toHaveLength(names.length);
        const order = all.map((p) => [p.display_name, p.id] as const);
        const sorted = [...order].sort((a, b) =>
          a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1,
        );
        expect(order).toEqual(sorted);

        for (let limit = 1; limit <= names.length; limit += 1) {
          const page = await store.findPeopleByQuery('Rowan', limit);
          expect(page.map((p) => p.id)).toEqual(all.slice(0, limit).map((p) => p.id));
        }
      } finally {
        await store.close();
      }
    });
  });

  test('A29: ensureOwnerPerson makes the one owner row once, returns it after, and never by name', async () => {
    await withTempDir('olympus-store-a29-owner-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        // A person named "You" who is not the owner is never taken for the owner.
        const notOwner = await store.upsertPerson({ display_name: 'You' });
        const owner = await store.ensureOwnerPerson();
        expect(owner.is_owner).toBe(true);
        expect(owner.id).not.toBe(notOwner.id);
        expect((await store.ensureOwnerPerson()).id).toBe(owner.id);
        const withIds = await store.getPersonWithIdentities(owner.id);
        expect(withIds?.person.is_owner).toBe(true);
      } finally {
        await store.close();
      }
    });
    await withTempDir('olympus-store-a29-owner-existing-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const made = await store.upsertPerson({ display_name: 'Marlow Quint', is_owner: true });
        const owner = await store.ensureOwnerPerson();
        expect(owner.id).toBe(made.id);
        expect((await store.ensureOwnerPerson()).id).toBe(made.id);

        // A second owner cannot be made by a direct write: refused, and one owner stands.
        await expect(
          store.upsertPerson({ display_name: 'Tamsin Reye', is_owner: true }),
        ).rejects.toThrow();
        expect(await store.findPeopleByQuery('Tamsin', 5)).toHaveLength(0);
        expect((await store.ensureOwnerPerson()).id).toBe(made.id);
      } finally {
        await store.close();
      }
    });
  });
}
