import { expect, test } from '../../../../testkit.ts';
import { createIngestHandler } from '../../src/connectors/ingest.ts';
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
      link_reason: 'fixture handle',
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
