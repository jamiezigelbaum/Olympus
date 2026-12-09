import { expect, test, withTempDir } from '../../../testkit.ts';
import type { Store } from '../src/contracts/store.ts';
import { IDENTITY_NAME_SOURCE_ORDER, type IdentityNameSource } from '../src/types.ts';
import type { StoreCoreHelpers } from './store.ts';

type NameWrite = {
  display_name: string | null;
  name_source: IdentityNameSource;
};

type IdentityHistory = {
  personId: string;
  writes: NameWrite[];
};

function standing(source: IdentityNameSource): number {
  return IDENTITY_NAME_SOURCE_ORDER.indexOf(source);
}

function nameFromWrites(writes: readonly NameWrite[]): NameWrite | undefined {
  // Start with the latest write so an equally strong older write cannot replace it.
  return writes
    .filter((write) => write.display_name)
    .reverse()
    .sort((a, b) => standing(b.name_source) - standing(a.name_source))[0];
}

function nameWrites(blank: string | null, name: string): NameWrite[] {
  return IDENTITY_NAME_SOURCE_ORDER.flatMap((source) => [
    { display_name: blank, name_source: source },
    { display_name: name, name_source: source },
  ]);
}

function identityKey(value: string) {
  return { kind: 'handle', value_norm: value, source: 'synthetic-source' } as const;
}

function writeIdentity(store: Store, personId: string, value: string, write: NameWrite) {
  return store.upsertIdentity({
    ...identityKey(value),
    ...write,
    person_id: personId,
    link_reason: 'synthetic observation',
  });
}

async function expectNames(
  store: Store,
  people: ReadonlyMap<string, string>,
  histories: ReadonlyMap<string, IdentityHistory>,
): Promise<void> {
  for (const [personId, birthName] of people) {
    const stored = await store.getPersonWithIdentities(personId);
    const identities = [...histories].filter(([, history]) => history.personId === personId);
    expect(stored?.identities).toHaveLength(identities.length);

    let winner: NameWrite | undefined;
    // Histories are inserted in creation order, including identities first made without a name.
    for (const [value, { writes }] of identities) {
      const expected = nameFromWrites(writes);
      const identity = stored?.identities.find((row) => row.value_norm === value);
      expect(identity?.person_id).toBe(personId);
      expect(identity?.name_source).toBe(expected?.name_source ?? 'raw');
      expect(identity?.display_name || null).toBe(expected?.display_name ?? null);

      if (expected && (!winner || standing(expected.name_source) > standing(winner.name_source))) {
        winner = expected;
      }
    }
    expect(stored?.person.display_name).toBe(winner?.display_name ?? birthName);
  }
}

function* permutations<T>(steps: readonly T[]): Generator<readonly T[]> {
  if (steps.length === 0) {
    yield [];
    return;
  }
  for (const [index, step] of steps.entries()) {
    const rest = steps.filter((_, position) => position !== index);
    for (const tail of permutations(rest)) {
      yield [step, ...tail];
    }
  }
}

export function registerStoreA39Conformance({ makeStore, makeOptions }: StoreCoreHelpers): void {
  async function withStore(run: (store: Store) => Promise<void>): Promise<void> {
    await withTempDir('olympus-store-a39-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        await run(store);
      } finally {
        await store.close();
      }
    });
  }

  for (const order of permutations(['left', 'right', 'join'] as const)) {
    test(`A39: names match write history after every step: ${order.join(', ')}`, async () => {
      await withStore(async (store) => {
        const leftWrites = nameWrites('', 'Left name');
        const rightWrites = nameWrites(null, 'Right name');
        for (const [leftIndex, leftWrite] of leftWrites.entries()) {
          for (const [rightIndex, rightWrite] of rightWrites.entries()) {
            const tag = `${leftIndex}-${rightIndex}`;
            const leftName = `Left starter ${tag}`;
            const rightName = `Right starter ${tag}`;
            const left = await store.upsertPerson({ display_name: leftName });
            const right = await store.upsertPerson({ display_name: rightName });
            const people = new Map([
              [left.id, leftName],
              [right.id, rightName],
            ]);
            const histories = new Map<string, IdentityHistory>();

            async function write(side: 'left' | 'right', input: NameWrite): Promise<void> {
              const key = `${tag}-${side}`;
              const history = histories.get(key) ?? {
                personId: side === 'left' && people.has(left.id) ? left.id : right.id,
                writes: [],
              };
              await writeIdentity(store, history.personId, key, input);
              history.writes.push(input);
              histories.set(key, history);
              await expectNames(store, people, histories);
            }

            for (const step of order) {
              if (step === 'left') {
                await write('left', leftWrite);
              } else if (step === 'right') {
                await write('right', rightWrite);
              } else {
                const join = await store.joinPeople(left.id, right.id, 'synthetic match');
                expect(join.status).toBe('joined');
                people.delete(left.id);
                for (const history of histories.values()) {
                  history.personId = right.id;
                }
                // Read the committed name and identities before any other write can fix them.
                await expectNames(store, people, histories);
                expect(await store.getPersonWithIdentities(left.id)).toBeNull();
              }
            }

            await write('left', {
              display_name: 'Left update',
              name_source: rightWrite.name_source,
            });
            await write('right', {
              display_name: 'Right update',
              name_source: leftWrite.name_source,
            });
            for (const source of IDENTITY_NAME_SOURCE_ORDER) {
              await write('left', { display_name: null, name_source: source });
              await write('right', { display_name: '', name_source: source });
            }
          }
        }
      });
    });
  }

  test('A39: the first identity made wins a tie in either order of name writes', async () => {
    await withStore(async (store) => {
      for (const order of permutations(['first', 'second'] as const)) {
        const tag = order.join('-');
        const person = await store.upsertPerson({ display_name: `Starter ${tag}` });
        for (const side of ['first', 'second']) {
          await writeIdentity(store, person.id, `${tag}-${side}`, {
            display_name: null,
            name_source: 'raw',
          });
        }
        for (const side of order) {
          await writeIdentity(store, person.id, `${tag}-${side}`, {
            display_name: `Name from ${side}`,
            name_source: 'profile',
          });
        }
        expect((await store.getPersonWithIdentities(person.id))?.person.display_name).toBe(
          'Name from first',
        );
      }
    });
  });

  test('A39: a nameless contact is held as raw and can take a profile name', async () => {
    await withStore(async (store) => {
      const person = await store.upsertPerson({ display_name: 'Starter name' });
      const key = 'unnamed-contact';
      await writeIdentity(store, person.id, key, { display_name: null, name_source: 'contact' });
      expect((await store.findIdentity(identityKey(key)))?.name_source).toBe('raw');
      expect((await store.getPersonWithIdentities(person.id))?.person.display_name).toBe(
        'Starter name',
      );

      await writeIdentity(store, person.id, key, {
        display_name: 'Profile name',
        name_source: 'profile',
      });
      const named = await store.findIdentity(identityKey(key));
      expect(named?.name_source).toBe('profile');
      expect(named?.display_name).toBe('Profile name');
      expect((await store.getPersonWithIdentities(person.id))?.person.display_name).toBe(
        'Profile name',
      );
    });
  });

  test('A39: upsertPerson changes the owner name and preserves non-owner names', async () => {
    await withStore(async (store) => {
      const owner = await store.upsertPerson({ display_name: 'Owner before', is_owner: true });
      const person = await store.upsertPerson({ display_name: 'Starter name' });

      async function expectPersonNameAfterUpsert(expected: string): Promise<void> {
        const updated = await store.upsertPerson({ id: person.id, display_name: 'Ignored name' });
        expect(updated.display_name).toBe(expected);
        expect((await store.getPersonWithIdentities(person.id))?.person.display_name).toBe(
          expected,
        );
      }

      await expectPersonNameAfterUpsert('Starter name');
      await writeIdentity(store, person.id, 'named-person', {
        display_name: 'Identity name',
        name_source: 'profile',
      });
      await expectPersonNameAfterUpsert('Identity name');

      const updatedOwner = await store.upsertPerson({
        id: owner.id,
        display_name: 'Owner after',
        is_owner: true,
      });
      expect(updatedOwner.display_name).toBe('Owner after');
      expect((await store.getPersonWithIdentities(owner.id))?.person.display_name).toBe(
        'Owner after',
      );
    });
  });
}
