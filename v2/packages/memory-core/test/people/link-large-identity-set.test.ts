import { expect, test, withTempDir } from '../../../../testkit.ts';
import { createIngestHandler } from '../../src/connectors/ingest.ts';
import { openStore } from '../../src/store/index.ts';
import { token } from '../connectors/push-fixture.ts';
import { observeStore } from '../queue/class-store.ts';
import { addAccount, item, limits, part, source } from '../queue/fixture.ts';

test('a known strong identity links another identity without expanding the whole person', async () => {
  await withTempDir('olympus-large-person-', async (dir) => {
    const smallLimits = { ...limits, TOTAL_MATCHING_CAP: 2 };
    const store = await openStore(dir, {
      limits: smallLimits,
      secretScreen: {
        rulesVersion: 'fixture-clean',
        screen(input) {
          return {
            secret_detected: false,
            masked_title: input.title,
            masked_metadata: input.metadata,
            rules_version: 'fixture-clean',
          };
        },
      },
    });
    try {
      const account = await addAccount(store);
      const person = await store.upsertPerson({ display_name: 'Avery Brooks' });
      const oldKeys = ['primary', 'trail', 'camp'].map((name) => ({
        source,
        kind: 'email' as const,
        value_norm: `${name}@fixture.invalid`,
      }));
      for (const key of oldKeys) {
        await store.upsertIdentity({
          ...key,
          person_id: person.id,
          name_source: 'contact',
          is_shared: false,
          link_reason: 'fixture directory',
        });
      }
      const expansions: unknown[] = [];
      const observed = observeStore(store, (method, args, run) => {
        if (method === 'getPersonWithIdentities') expansions.push(args[0]);
        return run();
      });
      const newKey = { source, kind: 'email' as const, value_norm: 'new@fixture.invalid' };
      const { ingest } = createIngestHandler({ store: observed, limits: smallLimits });
      const result = await ingest(
        { account_id: account.id, source, part },
        {
          items: [
            {
              ...item('linked-sender'),
              sender: {
                identities: [oldKeys[0]!, newKey].map(({ kind, value_norm }) => ({
                  kind,
                  value_norm,
                  name_source: 'profile',
                })),
                is_from_me: false,
              },
            },
          ],
        },
        token,
      );
      expect({
        accepted: result.accepted,
        errors: result.errors,
        linkedTo: (await store.findIdentity(newKey))?.person_id,
        expansions,
      }).toEqual({
        accepted: 1,
        errors: undefined,
        linkedTo: person.id,
        expansions: [],
      });
    } finally {
      await store.close();
    }
  });
});
