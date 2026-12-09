import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import type { Store, UpsertIdentityInput } from '../../src/contracts/store.ts';
import { openDatabase } from '../../src/store/driver.ts';
import { LEVEL_PRIVATE, LEVEL_SECURE, type Level } from '../../src/types.ts';
import { account, deps, high, message, storeTest } from './stepback-fixtures.ts';

const examples = [
  ['email', 'walker@example.test', true],
  ['phone', '+12025550123', true],
  ['handle', 'walker-1', false],
  ['provider_id', 'walker-1', false],
  ['contact_card', 'walker-1', false],
] as const;
const firstSource = 'synthetic-first';
const secondSource = 'synthetic-second';

function identity(
  store: Store,
  fields: Pick<UpsertIdentityInput, 'person_id' | 'kind' | 'value_norm' | 'source'>,
) {
  return store.upsertIdentity({ ...fields, link_reason: 'self' });
}

for (const [kind, value_norm, strong] of examples) {
  storeTest(
    `upsertIdentity keeps ${kind} keys in their namespace without reassigning them`,
    async (store) => {
      const first = await store.upsertPerson({ display_name: 'Walker A' });
      const second = await store.upsertPerson({ display_name: 'Walker B' });
      const key = { kind, value_norm, source: firstSource };
      const original = await identity(store, { ...key, person_id: first.id });
      const onSecondSource = await identity(store, {
        ...key,
        person_id: second.id,
        source: secondSource,
      });
      const onFirstSource = await store.upsertIdentity({
        ...key,
        person_id: second.id,
        display_name: 'Updated display',
        name_source: 'contact',
        is_shared: true,
        link_reason: 'explicit_link',
      });
      const assignment = (row: typeof original) => ({
        id: row.id,
        person: row.person_id,
        source: row.source,
      });
      assert.deepEqual(
        { sameKey: assignment(onFirstSource), otherSource: assignment(onSecondSource) },
        {
          sameKey: assignment(original),
          otherSource: strong
            ? assignment(original)
            : {
                id: onSecondSource.id,
                person: second.id,
                source: secondSource,
              },
        },
      );
      assert.equal(onSecondSource.id === original.id, strong);
      assert.deepEqual(
        (await store.getPersonWithIdentities(first.id))?.identities.map(({ id }) => id),
        [original.id],
      );
      assert.deepEqual(
        (await store.getPersonWithIdentities(second.id))?.identities.map(({ id }) => id),
        strong ? [] : [onSecondSource.id],
      );
      assert.equal(onFirstSource.display_name, 'Updated display');
      assert.equal(onFirstSource.name_source, 'contact');
      assert.equal(onFirstSource.is_shared, true);
      assert.equal(onFirstSource.link_reason, 'explicit_link');
    },
  );
}

storeTest('findIdentity matches only the exact identity key', async (store) => {
  const person = await store.upsertPerson({ display_name: 'Same display name' });
  for (const [kind, value_norm, strong] of examples) {
    const key = { kind, value_norm, source: firstSource };
    const row = await identity(store, { ...key, person_id: person.id });
    assert.equal((await store.findIdentity(key))?.id, row.id);
    assert.equal(
      (await store.findIdentity({ ...key, source: secondSource }))?.id ?? null,
      strong ? row.id : null,
    );
    assert.equal(await store.findIdentity({ ...key, value_norm: person.display_name }), null);
    assert.equal(await store.findIdentity({ ...key, kind: 'different_kind' }), null);
  }
});

async function joinFixture(store: Store, fromTier?: Level, intoTier?: Level) {
  const a = await account(store);
  const from = await store.upsertPerson({ display_name: 'From', is_exchanged: true });
  const into = await store.upsertPerson({ display_name: 'Into' });
  const owner = await store.upsertPerson({ display_name: 'Owner', is_owner: true });
  const onlyFrom = await store.upsertPerson({ display_name: 'Excluded by From' });
  const onlyInto = await store.upsertPerson({ display_name: 'Excluded by Into' });
  await store.addPeopleExclusion(from.id, onlyFrom.id);
  await store.addPeopleExclusion(into.id, onlyInto.id);
  const senders = [];
  for (const p of [from, into, owner]) {
    senders.push(
      await identity(store, {
        person_id: p.id,
        kind: 'handle',
        value_norm: p.display_name,
        source: firstSource,
      }),
    );
  }
  const rows = [];
  for (const [n, sender] of senders.entries()) {
    rows.push(
      await message(store, a.id, `sent-${n}`, {
        sender_identity_id: sender.id,
        people: [{ person_id: sender.person_id, role: 'sender' }],
      }),
    );
  }
  rows.push(
    await message(store, a.id, 'received-by-both', {
      people: [
        { person_id: from.id, role: 'recipient' },
        { person_id: into.id, role: 'recipient' },
      ],
    }),
  );
  for (const [person, tier] of [
    [from, fromTier],
    [into, intoTier],
  ] as const) {
    if (tier === undefined) continue;
    await store.upsertOwnerRule({
      target_kind: 'person',
      target_id: person.id,
      rule_kind: 'tier',
      tier,
      source_origin: 'dashboard',
    });
  }
  for (const rule_kind of ['person_about', 'person_correction'] as const) {
    await store.upsertOwnerRule({
      target_kind: 'item',
      target_id: rows[0]!.item_id,
      rule_kind,
      value_json: JSON.stringify({ person_id: from.id }),
      source_origin: 'dashboard',
    });
  }
  return { from, into, owner, onlyFrom, onlyInto, senders, rows };
}

for (const [fromTier, intoTier] of [
  [LEVEL_SECURE, undefined],
  [LEVEL_SECURE, LEVEL_PRIVATE],
  [LEVEL_PRIVATE, LEVEL_SECURE],
] as const) {
  storeTest(
    `joinPeople moves identities, people, rules and exclusions (levels ${fromTier}, ${intoTier})`,
    async (store) => {
      const { from, into, owner, onlyFrom, onlyInto, senders, rows } = await joinFixture(
        store,
        fromTier,
        intoTier,
      );
      const levels = async () =>
        Promise.all(rows.map(async ({ item_id }) => (await store.getItem(high, item_id))?.tier));
      const before = await levels();
      assert.deepEqual(before, [
        fromTier,
        intoTier ?? LEVEL_PRIVATE,
        LEVEL_PRIVATE,
        Math.max(fromTier, intoTier ?? LEVEL_PRIVATE),
      ]);
      assert.equal((await store.joinPeople(from.id, into.id, 'explicit_link')).status, 'joined');
      assert.equal(await store.getPersonWithIdentities(from.id), null);
      const survivor = await store.getPersonWithIdentities(into.id);
      assert.equal(survivor?.person.is_exchanged, true);
      assert.deepEqual(
        new Set(survivor?.identities.map(({ id }) => id)),
        new Set(senders.slice(0, 2).map(({ id }) => id)),
      );
      const byPerson = async (person: string) =>
        new Set(
          (await store.listItems(high, { filter: { person }, limit: 10 })).items.map(
            ({ id }) => id,
          ),
        );
      assert.deepEqual(await byPerson(from.id), new Set());
      assert.deepEqual(
        await byPerson(into.id),
        new Set([rows[0]!.item_id, rows[1]!.item_id, rows[3]!.item_id]),
      );
      assert.deepEqual(await byPerson(owner.id), new Set([rows[2]!.item_id]));

      const exclusions = await store.listPeopleExclusions(into.id);
      assert.deepEqual(
        new Set(
          exclusions.map(({ person_a_id, person_b_id }) =>
            person_a_id === into.id ? person_b_id : person_a_id,
          ),
        ),
        new Set([onlyFrom.id, onlyInto.id]),
      );
      const joinedTier = Math.max(fromTier, intoTier ?? LEVEL_PRIVATE);
      assert.deepEqual(
        (await store.listOwnerRules({ target_kind: 'person', target_id: from.id }, { limit: 10 }))
          .rules,
        [],
      );
      const { rules } = await store.listOwnerRules(
        { target_kind: 'person', target_id: into.id },
        { limit: 10 },
      );
      assert.deepEqual(
        rules.map(({ tier }) => tier),
        [joinedTier],
      );
      const { rules: embeddedPeople } = await store.listOwnerRules(
        {
          target_kind: 'item',
          target_id: rows[0]!.item_id,
        },
        { limit: 10 },
      );
      assert.equal(embeddedPeople.length, 2);
      for (const { value_json } of embeddedPeople) {
        assert.deepEqual(JSON.parse(value_json), { person_id: into.id });
      }
      assert.deepEqual(await levels(), [joinedTier, joinedTier, LEVEL_PRIVATE, joinedTier]);
    },
  );
}

storeTest(
  'joinPeople refuses an excluded pair or the owner without changing either person',
  async (store) => {
    const { from, into, owner, onlyFrom } = await joinFixture(store, LEVEL_SECURE);
    const snapshot = () =>
      Promise.all([from, into, owner, onlyFrom].map(({ id }) => store.getPersonWithIdentities(id)));
    const before = await snapshot();
    assert.deepEqual(await store.joinPeople(from.id, onlyFrom.id, 'explicit_link'), {
      status: 'refused',
      reason: 'excluded',
    });
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(await store.joinPeople(owner.id, into.id, 'explicit_link'), {
      status: 'refused',
      reason: 'from_is_owner',
    });
    assert.deepEqual(await snapshot(), before);
  },
);

storeTest(
  'joinPeople rolls back its changes when removing the merged person fails',
  async (store, dir) => {
    const { from, into, rows } = await joinFixture(store, LEVEL_SECURE);
    const snapshot = () =>
      Promise.all([
        store.getPersonWithIdentities(from.id),
        store.getPersonWithIdentities(into.id),
        store.listPeopleExclusions(from.id),
        store.listPeopleExclusions(into.id),
        store.listOwnerRules(null, { limit: 100 }),
        store.listItems(high, { filter: { person: from.id }, limit: 10 }),
        store.listItems(high, { filter: { person: into.id }, limit: 10 }),
        store.getItem(high, rows[1]!.item_id),
      ]);
    const before = await snapshot();
    const db = await openDatabase(join(dir, 'olympus.db'), deps);
    try {
      // Only the fault is injected through SQL. The join and all observations use Store.
      db.exec(`CREATE TRIGGER abort_test_person_removal BEFORE DELETE ON people
      BEGIN SELECT RAISE(ABORT, 'synthetic join abort'); END`);
      await assert.rejects(
        async () => store.joinPeople(from.id, into.id, 'explicit_link'),
        /synthetic join abort/,
      );
      assert.deepEqual(await snapshot(), before);
    } finally {
      db.close();
    }
  },
);
