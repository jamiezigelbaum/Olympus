import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Store, UpsertItemInput } from '../../src/contracts/store.ts';
import { DEFAULT_LIMITS, type Limits } from '../../src/limits.ts';
import { openDatabase, type SqliteDatabase } from '../../src/store/driver.ts';
import { account, chat, indexVersion, message, vector } from './stepback-fixtures.ts';

export const smallLimits: Limits = {
  ...DEFAULT_LIMITS,
  STORE_PAGE_ROWS: 2,
  TOTAL_MATCHING_CAP: 3,
  LIST_DEFAULT_LIMIT: 2,
  LIST_MAX_LIMIT: 3,
  READ_MAX_ITEMS: 3,
  READ_DEFAULT_WINDOW_MESSAGES: 2,
  READ_MAX_WINDOW_MESSAGES: 3,
  SEARCH_DEFAULT_LIMIT: 2,
  SEARCH_MAX_LIMIT: 3,
  SEARCH_FTS_CANDIDATES: 3,
  SEARCH_VECTOR_CANDIDATES: 3,
  CHAT_STRETCH_MAX_MESSAGES: 3,
};

export function archiveSize(limits: Limits) {
  return (
    1 +
    Math.max(
      limits.STORE_PAGE_ROWS,
      limits.TOTAL_MATCHING_CAP,
      limits.LIST_MAX_LIMIT,
      limits.READ_MAX_ITEMS,
      limits.READ_MAX_WINDOW_MESSAGES,
      limits.SEARCH_FTS_CANDIDATES,
      limits.SEARCH_VECTOR_CANDIDATES,
      limits.CHAT_STRETCH_MAX_MESSAGES,
    )
  );
}

export function fixtureDb(dir: string, limits: Limits, readonly = false) {
  return openDatabase(join(dir, 'olympus.db'), {
    limits: { ...limits, LIST_MAX_LIMIT: DEFAULT_LIMITS.LIST_MAX_LIMIT },
    readonly,
  });
}

export async function makeHub(store: Store, marker = 'syntheticfanoutmarker') {
  const owner = await account(store);
  const room = await chat(store, owner.id, 'hub-chat');
  const folder = await store.upsertFolder({
    account_id: owner.id,
    external_id: 'hub-folder',
    name: 'hub-folder',
  });
  const person = await store.upsertPerson({ display_name: 'Hub person' });
  const input = {
    account_id: owner.id,
    source: owner.source,
    external_id: 'hub-item',
    conversation_id: room.id,
    media_kind: 'text',
    body_text: marker,
    body_hash: 'hub-body',
    extract_status: 'ready',
    original: { kind: 'local', mime_type: 'text/plain' },
  } satisfies UpsertItemInput;
  const { item_id } = await store.upsertItem(input);
  await store.recordJudgeVerdict({
    item_id,
    judged_hash: input.body_hash,
    level: 0,
    judge_version: 'fixture',
    model: 'synthetic',
  });
  const other = await message(store, owner.id, 'other-anchor', { conversation_id: room.id });
  return { owner, room, folder, person, input, item_id, other };
}

export type Hub = Awaited<ReturnType<typeof makeHub>>;

const fixedFanout: Readonly<Record<string, number>> = {
  'child_inheritance.item_id': 1, // One record per child.
  'embed_rechunk_owed.item_id': 1, // One obligation per item.
  'item_judge_verdicts.item_id': 1, // The current verdict only.
  'work_failures.item_id': 4, // One for each stage.
  'work_owed.item_id': 1, // The hub has one screen obligation.
};

const stages = ['extract', 'screen', 'judge', 'embed'];

export function plantFanout(db: SqliteDatabase, hub: Hub, size: number, mediaOnly = false) {
  const { owner, room, folder, person, item_id: id, input, other } = hub;
  const hashes: string[] = [];
  const sql = (statement: string) => db.prepare(statement);
  db.transaction(() => {
    for (let i = 0; i < size; i++) {
      const row = `fanout-${i}`;
      const hash = createHash('sha256').update(row).digest('hex');
      hashes.push(hash);

      sql(`INSERT INTO chunks(id,item_id,chunk_index,end_char,text,text_hash,media_sha256,
        embedding,embedding_dim,index_version,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,1)`).run(
        row,
        id,
        i,
        input.body_text.length,
        input.body_text,
        row,
        hash,
        new Uint8Array(vector.buffer),
        vector.length,
        indexVersion,
      );
      sql('INSERT INTO chunk_members VALUES (?,?)').run(row, id);
      if (mediaOnly) continue;

      const memberChunk = `member-${i}`;
      sql(`INSERT INTO chunks(id,item_id,last_item_id,chunk_index,end_char,text,text_hash,
        index_version,created_at) VALUES (?,?,?,?,?,?,?,?,1)`).run(
        memberChunk,
        other.item_id,
        id,
        i,
        input.body_text.length,
        input.body_text,
        row,
        indexVersion,
      );
      sql('INSERT INTO chunk_members VALUES (?,?),(?,?)').run(
        memberChunk,
        other.item_id,
        memberChunk,
        id,
      );

      sql(`INSERT INTO people(id,display_name,created_at,updated_at) VALUES (?,?,1,1)`).run(
        row,
        row,
      );
      const [a, b] = [row, person.id].sort() as [string, string];
      sql('INSERT INTO people_exclusions VALUES (?,?,1)').run(a, b);
      sql(`INSERT INTO identities(id,person_id,kind,value_norm,
        link_reason,source,created_at,updated_at)
        VALUES (?,?,'handle',?,'fixture',?,1,1)`).run(row, person.id, row, owner.source);
      sql(`INSERT INTO folders(id,account_id,external_id,name,parent_folder_id)
        VALUES (?,?,?,?,?)`).run(row, owner.id, row, row, folder.id);
      sql(`INSERT INTO conversations(id,account_id,external_id,parent_conversation_id,kind,title)
        VALUES (?,?,?,?,'group',?)`).run(row, owner.id, row, room.id, row);
      sql('INSERT INTO conversation_aliases VALUES (?,?,?)').run(owner.id, row, room.id);

      sql(`INSERT INTO items(id,account_id,source,external_id,parent_item_id,conversation_id,
        media_kind,saved_at,updated_at) VALUES (?,?,?,?,?,?,'document',1,1)`).run(
        row,
        owner.id,
        owner.source,
        row,
        id,
        room.id,
      );
      sql(`INSERT INTO items(id,account_id,source,external_id,superseded_by,
        media_kind,status,saved_at,updated_at) VALUES (?,?,?,?,?,'text','superseded',1,1)`).run(
        `old-${row}`,
        owner.id,
        owner.source,
        `old-${row}`,
        id,
      );
      sql('INSERT INTO item_folders(item_id, folder_id, added_at) VALUES (?,?,1),(?,?,1)').run(
        id,
        row,
        row,
        folder.id,
      );
      sql("INSERT INTO item_people VALUES (?,?,'recipient',1),(?,?,'participant',1)").run(
        id,
        row,
        row,
        person.id,
      );
      sql(`INSERT INTO edges(src_id,account_id,dst_external_id,dst_id,created_at)
        VALUES (?,?,?,?,1),(?,?,?,?,1)`).run(
        id,
        owner.id,
        row,
        row,
        row,
        owner.id,
        input.external_id,
        id,
      );
      sql(`INSERT INTO owner_rules(id,target_kind,target_id,rule_kind,tier,
        source_origin,created_at,updated_at)
        VALUES (?,'item',?,'tier',0,'dashboard',1,1)`).run(row, `old-${row}`);
      sql(`INSERT INTO owner_rules(id,target_kind,target_id,rule_kind,value_json,
        source_origin,created_at,updated_at)
        VALUES (?,'person',?,'person_about',?,'dashboard',1,1)`).run(
        `about-${row}`,
        row,
        JSON.stringify({ person_id: person.id }),
      );
    }

    if (!mediaOnly) {
      sql('UPDATE items SET parent_item_id = ?, screened_hash = NULL WHERE id = ?').run(
        other.item_id,
        id,
      );
      sql('INSERT INTO child_inheritance VALUES (?,0,0)').run(id);
      sql('INSERT INTO embed_rechunk_owed(item_id,sort_ts) VALUES (?,1)').run(id);
      for (const stage of stages) {
        sql(
          'INSERT INTO work_failures(item_id,stage,next_attempt_at,last_error) VALUES (?,?,0,?)',
        ).run(id, stage, 'fixture failure');
      }
    }
  })();
  return hashes;
}

const identifier = (value: string) => `"${value.replaceAll('"', '""')}"`;

export function verifyFanout(db: SqliteDatabase, roots: Record<string, string>, size: number) {
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
    .all<{ name: string }>(1_000);
  const checked: string[] = [];
  for (const { name } of tables) {
    const keys = db
      .prepare('SELECT "table", "from", "to" FROM pragma_foreign_key_list(?)')
      .all<{ table: string; from: string; to: string }>(1_000, name);
    for (const key of keys) {
      const root = roots[key.table];
      if (!root) continue;
      assert.equal(key.to, 'id', `${name}.${key.from} changed the target key`);
      const relation = `${name}.${key.from}`;
      const count = db
        .prepare(`SELECT count(*) AS n FROM ${identifier(name)} WHERE ${identifier(key.from)} = ?`)
        .get<{ n: number }>(root)?.n;
      const minimum = fixedFanout[relation] ?? size;
      if (
        relation === 'people_exclusions.person_a_id' ||
        relation === 'people_exclusions.person_b_id'
      ) {
        // Canonical pairs split across the two orientations.
        const combined = db
          .prepare(
            'SELECT count(*) AS n FROM people_exclusions WHERE person_a_id = ? OR person_b_id = ?',
          )
          .get<{ n: number }>(root, root)?.n;
        assert.equal(combined, size, relation);
      } else {
        assert.ok(count !== undefined && count >= minimum, `${relation}: ${count} < ${minimum}`);
      }
      checked.push(relation);
    }
  }
  assert.ok(checked.length > 0, 'foreign-key inventory unexpectedly empty');
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM pragma_foreign_key_check').get<{ n: number }>()?.n,
    0,
  );
}
