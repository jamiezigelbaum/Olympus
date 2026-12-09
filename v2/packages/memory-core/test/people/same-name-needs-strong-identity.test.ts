import { expect, test } from '../../../../testkit.ts';
import type { NormalizedSenderIdentity } from '../../src/contracts/connector.ts';
import { createQueue } from '../../src/queue/index.ts';
import {
  addAccount,
  item,
  limits,
  queueDeps,
  scriptedConnector,
  source,
  storedItems,
  withStore,
} from '../queue/fixture.ts';

const displayName = 'Jordan Vale';
const email: NormalizedSenderIdentity = {
  kind: 'email',
  value_norm: 'jordan@fixture.invalid',
  name_source: 'contact',
};

for (const sharedEmail of [false, true]) {
  const title = sharedEmail
    ? 'one matching email links two same-name sender identities'
    : 'two sender identities with only a shared name stay two people';

  test(title, async () => {
    await withStore(async (store) => {
      await addAccount(store);
      const handles = ['jordan-north', 'jordan-south'];
      const connector = scriptedConnector(async (ctx) => {
        let emitted = 0;
        for (const handle of handles) {
          const identity: NormalizedSenderIdentity = {
            kind: 'handle',
            value_norm: handle,
            display_name: displayName,
            name_source: 'profile',
          };
          const { accepted } = await ctx.emit({
            items: [
              {
                ...item(handle),
                sender: {
                  is_from_me: false,
                  identities: sharedEmail ? [identity, email] : [identity],
                },
              },
            ],
          });
          emitted += accepted;
        }
        return { outcome: 'ok', items_emitted: emitted };
      });
      const queue = createQueue(queueDeps(store, [connector]));
      try {
        const report = await queue.requestFreshness({ source }, { force: true });
        expect(report.sources[0]?.items_emitted).toBe(2);

        const people = await store.findPeopleByQuery(displayName, limits.LIST_MAX_LIMIT);
        expect(people).toHaveLength(sharedEmail ? 1 : 2);
        const members = await Promise.all(
          people.map(({ id }) => store.getPersonWithIdentities(id)),
        );
        const handlesByPerson = members.map((member) =>
          member?.identities
            .filter(({ kind }) => kind === 'handle')
            .map(({ value_norm }) => value_norm)
            .sort(),
        );
        expect(handlesByPerson.sort()).toEqual(
          sharedEmail ? [handles] : handles.map((handle) => [handle]),
        );
        const rows = await storedItems(store);
        expect(rows).toHaveLength(2);
        for (const row of rows) {
          const person = members.find((member) =>
            member?.identities.some(({ id }) => id === row.sender_identity_id),
          );
          expect(person?.identities.map(({ value_norm }) => value_norm)).toContain(row.external_id);
        }
      } finally {
        await queue.stop();
      }
    });
  });
}
