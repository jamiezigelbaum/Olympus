import { expect, test } from '../../../../testkit.ts';
import { createIngestHandler } from '../../src/connectors/ingest.ts';
import type { NormalizedSenderIdentity } from '../../src/contracts/connector.ts';
import type { Store } from '../../src/contracts/store.ts';
import type { UpsertItemInput } from '../../src/contracts/store-types.ts';
import { token } from '../connectors/push-fixture.ts';
import { observeStore } from '../queue/class-store.ts';
import { addAccount, item, limits, part, source, withStore } from '../queue/fixture.ts';

function recordPeopleAccess(store: Store) {
  const reads: { method: string; args: readonly unknown[] }[] = [];
  const writes: UpsertItemInput[] = [];
  const recorded = observeStore(store, (method, args, run) => {
    if (
      method === 'ensureOwnerPerson' ||
      method === 'findPeopleByQuery' ||
      method === 'findIdentity'
    ) {
      reads.push({ method, args });
    }
    if (method === 'upsertItem') writes.push(args[0] as UpsertItemInput);
    return run();
  });
  return { reads, writes, ingest: createIngestHandler({ store: recorded, limits }).ingest };
}

test('self-sent ingest uses ensureOwnerPerson and never looks up the name You', async () => {
  await withStore(async (store) => {
    const account = await addAccount(store);
    const owner = await store.upsertPerson({ display_name: 'Avery Brooks', is_owner: true });
    const { ingest, reads, writes } = recordPeopleAccess(store);
    const reply = await ingest(
      { account_id: account.id, source, part },
      { items: [{ ...item('self-sent'), sender: { is_from_me: true, identities: [] } }] },
      token,
    );
    expect({
      reads,
      accepted: reply.accepted,
      people: writes[0]?.people,
    }).toEqual({
      reads: [{ method: 'ensureOwnerPerson', args: [] }],
      accepted: 1,
      people: [{ person_id: owner.id, role: 'sender' }],
    });
  });
});

test('sender ingest finds an existing identity by key without searching people by text', async () => {
  await withStore(async (store) => {
    const account = await addAccount(store);
    const person = await store.upsertPerson({ display_name: 'Avery Brooks' });
    const key = { source, kind: 'handle' as const, value_norm: 'trail-walker' };
    const identity = await store.upsertIdentity({
      ...key,
      person_id: person.id,
      display_name: 'Avery Brooks',
      name_source: 'contact',
      is_shared: false,
      // Amendment 42: direct Store fixtures use a closed reason code.
      link_reason: 'explicit_link',
    });
    const { ingest, reads, writes } = recordPeopleAccess(store);
    const reply = await ingest(
      { account_id: account.id, source, part },
      {
        items: [
          {
            ...item('known-sender'),
            sender: {
              is_from_me: false,
              identities: [
                {
                  kind: key.kind,
                  value_norm: ` ${key.value_norm} `,
                  display_name: 'Avery Brooks',
                  name_source: 'profile',
                },
              ],
            },
          },
        ],
      },
      token,
    );
    expect({
      reads,
      accepted: reply.accepted,
      identity: writes[0]?.sender_identity_id,
      people: writes[0]?.people,
    }).toEqual({
      reads: [{ method: 'findIdentity', args: [key] }],
      accepted: 1,
      identity: identity.id,
      people: [{ person_id: person.id, role: 'sender' }],
    });
  });
});

for (const order of ['contact first', 'profile first'] as const) {
  test(`ingest keeps the contact name across identities and ignores a raw downgrade (${order})`, async () => {
    await withStore(async (store) => {
      const account = await addAccount(store);
      const { ingest, writes } = recordPeopleAccess(store);
      const email = { kind: 'email' as const, value_norm: 'walker@fixture.invalid' };
      const handle = { kind: 'handle' as const, value_norm: 'trail-walker' };
      const contact = { ...email, display_name: 'Avery Brooks', name_source: 'contact' as const };
      const profile = {
        ...handle,
        display_name: 'Avery on the trail',
        name_source: 'profile' as const,
      };
      const raw = { ...handle, display_name: '@trail-walker', name_source: 'raw' as const };
      let message = 0;
      const send = async (...identities: readonly NormalizedSenderIdentity[]) => {
        const reply = await ingest(
          { account_id: account.id, source, part },
          {
            items: [
              {
                ...item(`message-${++message}`),
                sender: { is_from_me: false, identities },
              },
            ],
          },
          token,
        );
        expect(reply.accepted).toBe(1);
      };

      // Establish two identities on a person. The handle starts with only a raw name.
      await send(
        { ...email, display_name: email.value_norm, name_source: 'raw' },
        {
          ...raw,
          link_reason: 'same person in fixture directory',
        },
      );
      const contactMessage = () => send(contact);
      const profileMessage = () => send(profile);
      if (order === 'contact first') {
        await contactMessage();
        await profileMessage();
      } else {
        await profileMessage();
        await contactMessage();
      }

      const personId = writes[0]?.people?.[0]?.person_id;
      const linked = [
        await store.findIdentity({ ...email, source }),
        await store.findIdentity({ ...handle, source }),
      ];
      const personName = async () =>
        (await store.findPeopleByQuery('Avery', 10)).find(({ id }) => id === personId)
          ?.display_name;
      expect(linked.map((identity) => identity?.person_id)).toEqual([personId, personId]);
      const nameAfterBoth = await personName();
      await send({ ...email, display_name: 'Avery email profile', name_source: 'profile' });
      await send(raw);
      await send({ ...email, display_name: email.value_norm, name_source: 'raw' });
      expect({
        nameAfterBoth,
        person: await personName(),
        handle: (await store.findIdentity({ ...handle, source }))?.display_name,
        email: (await store.findIdentity({ ...email, source }))?.display_name,
      }).toEqual({
        nameAfterBoth: contact.display_name,
        person: contact.display_name,
        handle: profile.display_name,
        email: contact.display_name,
      });
    });
  });
}
