import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test, withTempDir } from '../../../../testkit.ts';
import { accountOriginalPath } from '../../src/account-files.ts';
import type { Store } from '../../src/contracts/store.ts';
import type { UpsertItemInput } from '../../src/contracts/store-types.ts';
import { LEVEL_PRIVATE, LEVEL_SECURE } from '../../src/types.ts';
import { Database, openRecordedStore, type SqliteRead } from './sqlite-recorder.ts';
import { deps, high, message } from './stepback-fixtures.ts';

const pageSize = 2;
const fanout = 17;
const now = 1_800_000_000_000;

type CheckAfter = () => Promise<void>;
type Write = () => Promise<CheckAfter>;
type Seed = (store: Store, dir: string) => Promise<Write>;

async function owner(store: Store, id: string) {
  return store.upsertAccount({
    id,
    source: 'synthetic',
    external_account_id: id,
    display_name: id,
  });
}

function room(store: Store, accountId: string, id: string, aliases?: string[]) {
  return store.upsertConversation({
    id,
    account_id: accountId,
    external_id: id,
    kind: 'group',
    title: id,
    alias_external_ids: aliases,
  });
}

async function messages(store: Store, accountId: string, fields: Partial<UpsertItemInput> = {}) {
  const rows = [];
  for (let i = 0; i < fanout; i++) {
    rows.push(await message(store, accountId, `${accountId}-${i}`, fields));
  }
  return rows;
}

async function assertMoved(store: Store, ids: string[], conversationId: string) {
  const rows = await store.getItems(high, ids);
  assert.equal(rows.length, ids.length);
  assert.deepEqual(
    new Set(rows.map(({ conversation_id }) => conversation_id)),
    new Set([conversationId]),
  );
}

const seeds = {
  'rule preview and raise over a whole account': async (store) => {
    const target = await owner(store, 'raise-target');
    const control = await owner(store, 'raise-control');
    const untouched = await message(store, control.id, 'untouched');
    const targets = await messages(store, target.id);
    const change = {
      kind: 'set_rule',
      rule: {
        id: 'raised-account-rule',
        target_kind: 'account',
        target_id: target.id,
        rule_kind: 'tier',
        tier: LEVEL_SECURE,
        source_origin: 'dashboard',
      },
    } as const;

    return async () => {
      assert.deepEqual(await store.checkOwnerRuleChange(change), { found: true, lowers: false });
      const result = await store.applyOwnerRuleChange(change, {
        tap: 'none',
        actor: 'owner_dashboard',
        op: 'upsert_owner_rule',
        nowMs: now,
      });
      assert.equal(result.status, 'applied');
      assert.equal(result.affected_item_count, fanout);
      return async () => {
        const rows = await store.getItems(
          high,
          targets.map(({ item_id }) => item_id),
        );
        assert.equal(rows.length, fanout);
        assert.ok(rows.every(({ tier }) => tier === LEVEL_SECURE));
        assert.equal((await store.getItem(high, untouched.item_id))?.tier, LEVEL_PRIVATE);
      };
    };
  },
  'chat join': async (store) => {
    const account = await owner(store, 'chat-account');
    const from = await room(store, account.id, 'joined-chat');
    const into = await room(store, account.id, 'surviving-chat');
    const targets = await messages(store, account.id, { conversation_id: from.id });
    await message(store, account.id, 'surviving chat existing item', { conversation_id: into.id });
    return async () => {
      assert.equal((await room(store, account.id, into.id, [from.id])).id, into.id);
      return () =>
        assertMoved(
          store,
          targets.map(({ item_id }) => item_id),
          into.id,
        );
    };
  },
  'parent move through descendants': async (store) => {
    const account = await owner(store, 'parent-account');
    const before = await room(store, account.id, 'parent-old-chat');
    const after = await room(store, account.id, 'parent-new-chat');
    const root = await message(store, account.id, 'root', { conversation_id: before.id });
    const children = await messages(store, account.id, { parent_item_id: root.item_id });
    const grandchildren = [];
    for (const [index, child] of children.entries()) {
      grandchildren.push(
        await message(store, account.id, `grandchild-${index}`, {
          parent_item_id: child.item_id,
        }),
      );
    }
    const ids = [...children, ...grandchildren].map(({ item_id }) => item_id);
    await assertMoved(store, ids, before.id);
    return async () => {
      await store.upsertItem({ ...root.input, conversation_id: after.id });
      return () => assertMoved(store, ids, after.id);
    };
  },
  'journal backlog': async (store, dir) => {
    const account = await owner(store, 'journal-account');
    const items = await messages(store, account.id);
    const paths = items.map(({ item_id }) => accountOriginalPath(dir, account.id, item_id));
    mkdirSync(dirname(paths[0]!), { recursive: true });

    // Public writes settle opportunistically. Seed accumulated debt after open so
    // settleJournal sees a real backlog in one call.
    const db = new Database(join(dir, 'olympus.db'));
    try {
      const insert = db.prepare('INSERT INTO originals_owed VALUES (?, ?, ?)');
      for (const [index, { item_id }] of items.entries()) {
        writeFileSync(paths[index]!, 'synthetic original');
        insert.run(account.id, item_id, now);
      }
    } finally {
      db.close();
    }

    return async () => {
      assert.deepEqual(await store.settleJournal(), {
        clear_owed_since: null,
        originals_owed: 0,
        media_owed: 0,
      });
      return async () => {
        assert.deepEqual(paths.filter(existsSync), [], 'all owed local files were removed');
      };
    };
  },
  'people join with identities, exclusions, and item links': async (store) => {
    const account = await owner(store, 'people-account');
    const from = await store.upsertPerson({ id: 'merge-from', display_name: 'Merge from' });
    const into = await store.upsertPerson({ id: 'merge-into', display_name: 'Merge into' });
    const linkedItems = [];
    for (let i = 0; i < fanout; i++) {
      const other = await store.upsertPerson({ id: `excluded-${i}`, display_name: `Other ${i}` });
      await store.addPeopleExclusion(from.id, other.id);
      if (i % 2 === 0) await store.addPeopleExclusion(into.id, other.id);
      const identity = await store.upsertIdentity({
        id: `merged-identity-${i}`,
        person_id: from.id,
        kind: 'handle',
        value_norm: `merged-identity-${i}`,
        source: 'synthetic',
        link_reason: 'synthetic fixture',
      });
      linkedItems.push(
        await message(store, account.id, `person-link-${i}`, {
          sender_identity_id: identity.id,
          people: [
            { person_id: from.id, role: 'sender' },
            { person_id: into.id, role: 'recipient' },
          ],
        }),
      );
    }

    return async () => {
      assert.equal((await store.joinPeople(from.id, into.id, 'synthetic join')).status, 'joined');
      return async () => {
        assert.equal(await store.getPersonWithIdentities(from.id), null);
        const person = await store.getPersonWithIdentities(into.id);
        assert.equal(person?.identities.length, fanout);
        assert.equal((await store.listPeopleExclusions(into.id)).length, fanout);
        const linked = await store.countItems(high, { author: into.id });
        assert.equal(linked.exact_count, linkedItems.length);
      };
    };
  },
} satisfies Record<string, Seed>;

function assertPageBound(reads: readonly SqliteRead[]) {
  assert.ok(reads.length > 0, 'recorder saw no statements');
  const oversized = reads
    .filter(({ rows }) => rows > pageSize)
    .map(({ sql, rows }) => `${rows} rows > ${pageSize}: ${sql.replace(/\s+/g, ' ').trim()}`);
  assert.deepEqual(oversized, [], oversized.join('\n'));
}

function snapshotAccount(db: InstanceType<typeof Database>) {
  return db
    .prepare(
      'SELECT tier, COUNT(*) AS count FROM items WHERE account_id = ? GROUP BY tier ORDER BY tier',
    )
    .all('raise-target') as { tier: number; count: number }[];
}

describe('Rule 8 store write pages', () => {
  for (const [door, seed] of Object.entries(seeds) as [string, Seed][]) {
    test(door, async () => {
      await withTempDir('l1-write-pages-', async (dir) => {
        let observe: (() => void) | undefined;
        const { store, reads } = await openRecordedStore(dir, {
          ...deps,
          limits: { ...deps.limits, STORE_PAGE_ROWS: pageSize, SLOW_SQL_LOG_MS: 0 },
          onSlowSql: () => observe?.(),
        });
        try {
          const write = await seed(store, dir);
          reads.length = 0;
          let check: CheckAfter;
          if (door === 'rule preview and raise over a whole account') {
            const reader = new Database(join(dir, 'olympus.db'), { readonly: true });
            const seen: ReturnType<typeof snapshotAccount>[] = [];
            const before = [{ tier: LEVEL_PRIVATE, count: fanout }];
            const after = [{ tier: LEVEL_SECURE, count: fanout }];
            try {
              assert.deepEqual(snapshotAccount(reader), before);
              observe = () => seen.push(snapshotAccount(reader));
              check = await write();
              assert.ok(seen.length > 0, 'reader observed the writer between statements');
              for (const rows of seen) {
                assert.equal(rows.length, 1, 'reader saw a partially applied account rule');
                assert.equal(rows[0]?.count, fanout);
                assert.ok(rows[0]?.tier === LEVEL_PRIVATE || rows[0]?.tier === LEVEL_SECURE);
              }
              assert.deepEqual(snapshotAccount(reader), after);
            } finally {
              observe = undefined;
              reader.close();
            }
          } else {
            check = await write();
          }

          const writtenReads = reads.slice();
          await check();
          assertPageBound(writtenReads);
        } finally {
          await store.close();
        }
      });
    });
  }
});

function logicalDump(db: InstanceType<typeof Database>) {
  const schema = db
    .prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all();
  const tables = db
    .prepare(
      "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type != 'shadow' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as { name: string }[];
  const data = tables.map(({ name }) => {
    const quoted = '"' + name.replaceAll('"', '""') + '"';
    const rows = db.prepare(`SELECT * FROM ${quoted}`).all() as Record<string, unknown>[];
    if (name === 'changes') {
      // The public rule-change call mints an opaque UUID. Compare the entire
      // receipt by its deterministic fixture position.
      assert.equal(rows.length, 1);
      assert.match(String(rows[0]?.id), /^[\da-f-]{36}$/i);
      rows[0]!.id = 'fixture-change';
    }
    return [name, rows.map((row) => JSON.stringify(row)).sort()];
  });
  return { schema, data };
}

test('Rule 8 equivalence: default and two-row pages leave the same database', async () => {
  const clock = Date.now;
  Date.now = () => now;
  const dumps = [];
  try {
    for (const size of [deps.limits.STORE_PAGE_ROWS, pageSize]) {
      dumps.push(
        await withTempDir('l1-write-page-dump-', async (dir) => {
          const { store } = await openRecordedStore(dir, {
            ...deps,
            limits: { ...deps.limits, STORE_PAGE_ROWS: size },
          });
          try {
            for (const seed of Object.values(seeds)) {
              const write = await seed(store, dir);
              const check = await write();
              await check();
            }
          } finally {
            await store.close();
          }

          const db = new Database(join(dir, 'olympus.db'), { readonly: true });
          try {
            return logicalDump(db);
          } finally {
            db.close();
          }
        }),
      );
    }
    assert.deepEqual(dumps[1], dumps[0]);
  } finally {
    Date.now = clock;
  }
});
