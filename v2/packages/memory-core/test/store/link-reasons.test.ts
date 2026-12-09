import { strict as assert } from 'node:assert';
import { test } from '../../../../testkit.ts';
import type { UpsertIdentityInput } from '../../src/contracts/store.ts';
import * as types from '../../src/types.ts';
import { assertSettled, limit, marker, source, withEndedItemStore } from './ended-item-fixture.ts';

const baselineCodes = ['self', 'shared_email', 'shared_phone', 'explicit_link'] as const;
// The literal fallback only supports reproducing against the pre-Amendment-42 commit.
const codes = Object.keys(
  types.LINK_REASON_CODES ?? Object.fromEntries(baselineCodes.map((key) => [key, key])),
) as UpsertIdentityInput['link_reason'][];

for (const link_reason of codes) {
  test(`A42 Link reasons: upsertIdentity accepts own key ${link_reason}`, async () => {
    await withEndedItemStore(async ({ store }) => {
      const person = await store.upsertPerson({ display_name: 'Fixture' });
      const key = { kind: 'email', value_norm: 'fixture@example.test', source } as const;
      const identity = await store.upsertIdentity({ ...key, person_id: person.id, link_reason });
      assert.equal(identity.link_reason, link_reason);
      assert.equal((await store.findIdentity(key))?.link_reason, link_reason);
    });
  });
}

for (const reason of ['free text', 'toString', '__proto__']) {
  for (const operation of ['insert', 'update']) {
    test(`A42 Link reasons: upsertIdentity refuses ${reason} on ${operation} without a write`, async () => {
      await withEndedItemStore(async ({ db, dir, store }) => {
        const person = await store.upsertPerson({ display_name: 'Fixture' });
        const key = { kind: 'email', value_norm: 'fixture@example.test', source } as const;
        const input = { ...key, person_id: person.id, link_reason: 'shared_email' } as const;
        if (operation === 'update') await store.upsertIdentity(input);
        const read = () => ({
          identities: db.prepare('SELECT * FROM identities ORDER BY id').all(limit),
          people: db.prepare('SELECT * FROM people ORDER BY id').all(limit),
          nameSearch: db.prepare('SELECT * FROM names_fts_entries ORDER BY rowid').all(limit),
        });
        const before = read();
        const token = marker();
        await assert.rejects(
          () =>
            store.upsertIdentity({
              ...input,
              link_reason: (reason === 'free text'
                ? token
                : reason) as UpsertIdentityInput['link_reason'],
              display_name: token,
            }),
          `upsertIdentity accepted ${reason}`,
        );
        assert.deepEqual(read(), before);
        await assertSettled(store, dir, [token]);
      });
    });
  }
}
