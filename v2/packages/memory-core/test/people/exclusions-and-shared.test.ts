// Unit tests for people linking invariants: shared identities never merge, people_exclusions
// prevent transitive merges, name_source order holds, and is_from_me unifies owner.

import { describe, expect, test } from '../../../../testkit.ts';
import { resolveSenderPeople } from '../../src/people/index.ts';
import { source, withStore } from '../queue/fixture.ts';

describe('L11 people exclusions, shared identities, and name_source order', () => {
  test('shared identities never merge two people and exclusions block strong-key linking', async () => {
    await withStore(async (store) => {
      // 1. Shared address (noreply@ / is_shared: true) never merges two people.
      const sharedEmail = {
        kind: 'email' as const,
        value_norm: 'team@fixture.invalid',
        name_source: 'raw' as const,
        is_shared: true,
      };
      const first = await resolveSenderPeople(
        store,
        {
          is_from_me: false,
          identities: [
            { kind: 'handle', value_norm: 'pat-1', display_name: 'Pat A', name_source: 'profile' },
            sharedEmail,
          ],
        },
        source,
        true,
      );
      const second = await resolveSenderPeople(
        store,
        {
          is_from_me: false,
          identities: [
            { kind: 'handle', value_norm: 'pat-2', display_name: 'Pat B', name_source: 'profile' },
            sharedEmail,
          ],
        },
        source,
        true,
      );
      expect(first.personId).not.toBe(second.personId);

      // 2. people_exclusions blocks merging even when a strong key later co-occurs.
      const a = await resolveSenderPeople(
        store,
        {
          is_from_me: false,
          identities: [
            {
              kind: 'handle',
              value_norm: 'morgan-a',
              display_name: 'Morgan',
              name_source: 'profile',
            },
          ],
        },
        source,
        true,
      );
      const b = await resolveSenderPeople(
        store,
        {
          is_from_me: false,
          identities: [
            {
              kind: 'email',
              value_norm: 'morgan@fixture.invalid',
              display_name: 'Morgan',
              name_source: 'contact',
            },
          ],
        },
        source,
        true,
      );
      await store.addPeopleExclusion(a.personId!, b.personId!);
      await resolveSenderPeople(
        store,
        {
          is_from_me: false,
          identities: [
            {
              kind: 'handle',
              value_norm: 'morgan-a',
              display_name: 'Morgan',
              name_source: 'profile',
            },
            {
              kind: 'email',
              value_norm: 'morgan@fixture.invalid',
              display_name: 'Morgan',
              name_source: 'contact',
            },
          ],
        },
        source,
        true,
      );
      const afterA = await store.getPersonWithIdentities(a.personId!);
      const afterB = await store.getPersonWithIdentities(b.personId!);
      expect(afterA?.identities.map((i) => i.value_norm)).toEqual(['morgan-a']);
      expect(afterB?.identities.map((i) => i.value_norm)).toEqual(['morgan@fixture.invalid']);
    });
  });

  test('name_source precedence (contact > profile > raw) holds and is_from_me unifies owner', async () => {
    await withStore(async (store) => {
      const saved = await resolveSenderPeople(
        store,
        {
          is_from_me: false,
          identities: [
            {
              kind: 'email',
              value_norm: 'Riley@Fixture.Invalid',
              display_name: 'Riley Contact',
              name_source: 'contact',
            },
          ],
        },
        source,
        true,
      );
      // A later lower-precedence raw name must not overwrite the saved contact name.
      await resolveSenderPeople(
        store,
        {
          is_from_me: false,
          identities: [
            {
              kind: 'email',
              value_norm: 'riley@fixture.invalid',
              display_name: 'riley_raw',
              name_source: 'raw',
            },
          ],
        },
        source,
        true,
      );
      const full = await store.getPersonWithIdentities(saved.personId!);
      expect(full?.person.display_name).toBe('Riley Contact');
      expect(full?.identities[0]?.display_name).toBe('Riley Contact');
      expect(full?.identities[0]?.name_source).toBe('contact');

      // Owner identities unify under "You" (is_owner: true).
      const owner1 = await resolveSenderPeople(
        store,
        {
          is_from_me: true,
          identities: [{ kind: 'email', value_norm: 'me1@fixture.invalid', name_source: 'raw' }],
        },
        source,
        true,
      );
      const owner2 = await resolveSenderPeople(
        store,
        {
          is_from_me: true,
          identities: [{ kind: 'phone', value_norm: '+1 (555) 010-2000', name_source: 'raw' }],
        },
        source,
        true,
      );
      expect(owner1.personId).toBe(owner2.personId);
      const owner = await store.getPersonWithIdentities(owner1.personId!);
      expect(owner?.person.is_owner).toBe(true);
      expect(owner?.person.display_name).toBe('You');
      expect(owner?.identities.map((i) => i.value_norm).sort()).toEqual([
        '+15550102000',
        'me1@fixture.invalid',
      ]);
    });
  });
});
