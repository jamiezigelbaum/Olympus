import { strict as assert } from 'node:assert';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { withTempDir } from '../../../../testkit.ts';
import type { SecretScreen } from '../../src/contracts/secret-screen.ts';
import type { Store, UpsertChunkInput, UpsertItemInput } from '../../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../../src/limits.ts';
import { openDatabase, type SqliteDatabase } from '../../src/store/driver.ts';
import { openStore } from '../../src/store/index.ts';
import { LEVEL_SECRET } from '../../src/types.ts';

export const dbName = 'olympus.db';
export const at = Date.UTC(2026, 0, 1);
export const limit = 64;
export const source = 'synthetic';
export const indexVersion = 'fixture-index';
export const vector = new Float32Array([1, 0]);

export async function withEndedItemStore(
  run: (fixture: {
    dir: string;
    store: Store;
    db: SqliteDatabase;
    screenFor: (marker: string) => void;
    screenCalls: () => number;
  }) => Promise<void>,
) {
  await withTempDir('l1-ended-item-', async (dir) => {
    let trigger: string | undefined;
    let calls = 0;
    const secretScreen: SecretScreen = {
      rulesVersion: 'fixture-screen',
      screen(input) {
        calls++;
        const hit = trigger !== undefined && JSON.stringify(input).includes(trigger);
        return {
          secret_detected: hit,
          // Even a screen's masked values must be dropped from an ended row.
          masked_title: hit ? trigger! : input.title,
          masked_metadata: hit ? { masked: trigger } : input.metadata,
          rules_version: 'fixture-screen',
        };
      },
    };
    const limits = { ...DEFAULT_LIMITS, DB_BUSY_TIMEOUT_MS: 1 };
    const store = await openStore(dir, { secretScreen, limits });
    try {
      const db = await openDatabase(join(dir, dbName), { limits: DEFAULT_LIMITS, readonly: true });
      try {
        await run({
          dir,
          store,
          db,
          screenFor: (marker) => {
            trigger = marker;
          },
          screenCalls: () => calls,
        });
      } finally {
        db.close();
      }
    } finally {
      await store.close();
    }
  });
}

export function marker() {
  return `zended${crypto.randomUUID().replaceAll('-', '')}z`;
}

export function payload(token: string): Partial<UpsertItemInput> {
  const body = `Synthetic body ${token}`;
  return {
    title: `Title ${token}`,
    body_text: body,
    body_hash: `hash-${token}`,
    metadata_json: JSON.stringify({ fixture: token, nested: { value: token }, array: [token] }),
    forwarded_from: `Forwarded ${token}`,
    quoted_author: `Quoted ${token}`,
    is_from_me: true,
    canonical_url: `https://example.test/${token}`,
    extract_status: 'ready',
    extract_partial: true,
    extract_model: `extractor-${token}`,
    extract_error: 'unsupported',
    original: {
      kind: 'remote',
      url: `https://example.test/original/${token}`,
      mime_type: `application/x-${token}`,
      filename: `${token}.txt`,
    },
  };
}

export function chunk(token: string, text: string): UpsertChunkInput {
  return {
    id: `chunk-${token}`,
    chunk_index: 0,
    start_char: 0,
    end_char: text.length,
    text,
    heading: `Heading ${token}`,
    text_hash: `chunk-hash-${token}`,
    embedding_model: `embedding-${token}`,
    embedding: new Uint8Array(vector.buffer),
    embedding_dim: vector.length,
    index_version: indexVersion,
  };
}

export async function filesWithMarkers(dir: string, tokens: readonly string[]): Promise<string[]> {
  const files = await readdir(dir, { recursive: true, withFileTypes: true });
  const hits: string[] = [];
  for (const file of files) {
    if (!file.isFile()) continue;
    const path = join(file.parentPath, file.name);
    const bytes = await readFile(path);
    for (const token of tokens) {
      if (bytes.includes(token)) hits.push(`${path.slice(dir.length + 1)} contains ${token}`);
    }
  }
  return hits.sort();
}

export async function assertSettled(store: Store, dir: string, tokens: readonly string[]) {
  assert.deepEqual(await store.settleJournal(), {
    clear_owed_since: null,
    originals_owed: 0,
    media_owed: 0,
  });
  assert.deepEqual(
    await filesWithMarkers(dir, tokens),
    [],
    'settled data folder contains a marker',
  );
}

// The retention oracle comes from rulings-1537 §3.5–6, independent of store code.
const kept = new Set([
  'id',
  'account_id',
  'source',
  'part',
  'external_id',
  'parent_item_id',
  'conversation_id',
  'sender_identity_id',
  'superseded_by',
  'media_kind',
  'message_kind',
  'authored_at',
  'saved_at',
  'saved_at_estimated',
  'updated_at',
  'deleted_at',
  'status',
  'tier',
  'tier_source',
]);

const blank: Readonly<Record<string, unknown>> = {
  title: null,
  is_from_me: 0,
  forwarded_from: null,
  quoted_author: null,
  canonical_url: null,
  body_text: null,
  body_hash: null,
  body_chars: 0,
  tier_model: null,
  judge_version: null,
  judged_hash: null,
  judged_at: null,
  screened_hash: null,
  extract_status: 'pending',
  extract_partial: 0,
  extract_model: null,
  extract_error: null,
  metadata_json: '{}',
  original: null,
};

// FTS entries and vectors follow chunks or names_fts_entries; SQLite FTS shadow tables
// are checked with MATCH and the raw-file scan. The originals debt is transient.
const purge: Readonly<Record<string, (id: string) => [string, ...string[]]>> = {
  chunks: (id) => ['item_id = ? OR last_item_id = ?', id, id],
  chunk_members: (id) => ['item_id = ?', id],
  names_fts_entries: (id) => ["entity_kind = 'item' AND (entity_id = ? OR target_id = ?)", id, id],
  item_judge_verdicts: (id) => ['item_id = ?', id],
  work_failures: (id) => ['item_id = ?', id],
  work_owed: (id) => ['item_id = ?', id],
  embed_rechunk_owed: (id) => ['item_id = ?', id],
  originals_owed: (id) => ['item_id = ?', id],
};

// Relationship bookkeeping and owner decisions survive so references and rules still work.
const retains = new Set([
  'items',
  'item_folders',
  'item_people',
  'edges',
  'child_inheritance',
  'owner_rules',
]);

export function checkItemSchema(db: SqliteDatabase) {
  const columns = db.prepare('PRAGMA table_info(items)').all<{ name: string }>(limit);
  assert.deepEqual(
    columns.map(({ name }) => name).sort(),
    [...kept, ...Object.keys(blank)].sort(),
    'every items column must have an ended-row policy',
  );
  for (const { name } of db
    .prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table'")
    .all<{ name: string }>(limit)) {
    const quoted = '"' + name.replaceAll('"', '""') + '"';
    const refs = db
      .prepare('SELECT "table" FROM pragma_foreign_key_list(?)')
      .all<{ table: string }>(limit, name);
    const fields = db.prepare(`PRAGMA table_info(${quoted})`).all<{ name: string }>(limit);
    const refersToItem =
      refs.some((ref) => ref.table === 'items') ||
      fields.some(
        (field) =>
          /(?:^|_)item_id$/.test(field.name) ||
          (name === 'names_fts_entries' && field.name === 'entity_id') ||
          (name === 'owner_rules' && field.name === 'target_id'),
      );
    if (refersToItem) {
      assert.notEqual(
        Object.hasOwn(purge, name),
        retains.has(name),
        `classify item references in ${name}`,
      );
    }
  }
}

export function itemRow(db: SqliteDatabase, id: string) {
  const row = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
  assert.ok(row, 'the ended row must still exist');
  return row;
}

export function assertEnded(db: SqliteDatabase, id: string, end: 'secret' | 'deleted') {
  const row = itemRow(db, id);
  if (end === 'secret') {
    assert.equal(row.tier, LEVEL_SECRET, 'ended item ceased to be Secret');
  } else {
    assert.equal(row.status, 'deleted', 'item must be marked removed');
  }
  const dirty = Object.keys(row).filter((name) => {
    if (kept.has(name)) return false;
    return !Object.hasOwn(blank, name) || row[name] !== blank[name];
  });
  const retainedDerived = Object.entries(purge).flatMap(([table, predicate]) => {
    const [where, ...args] = predicate(id);
    return db.prepare(`SELECT 1 FROM ${table} WHERE ${where} LIMIT 1`).get(...args) ? [table] : [];
  });
  assert.deepEqual(
    { dirty, retainedDerived },
    { dirty: [], retainedDerived: [] },
    'ended row kept content or derived data',
  );
}
