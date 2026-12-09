import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  createElevatedReadScope,
  DEFAULT_LIMITS,
  LEVEL_RESERVED_LOCAL,
  type Store,
} from '@olympus/memory-core';
import { openStore } from '@olympus/memory-core/store';
// @ts-ignore L0 Amendment 47 exports these types on the spine.
import type { ImportedItemInspection, ImportedItemKey } from '@olympus/memory-core';
import { createScriptedSecretScreen } from '@olympus/memory-core/conformance/store';
import { allOwnerRules } from '../../../packages/memory-core/conformance/owner-rules-pages.ts';
import { oracle, type paths } from './write-door-fixtures.ts';

export const evidenceScope = createElevatedReadScope({
  maxLevel: LEVEL_RESERVED_LOCAL,
  callerId: 'l14-test',
  reason: 'Inspect the made-up migration fixture at every readable level',
});

export const emptyHolds = { text: false, pieces: false, vectors: false, search_rows: false };

export async function withEvidenceStore<T>(dataDir: string, read: (store: Store) => Promise<T>) {
  const store = await openStore(dataDir, {
    limits: DEFAULT_LIMITS,
    secretScreen: createScriptedSecretScreen(),
    readonly: true,
  });
  try {
    return await read(store);
  } finally {
    await store.close();
  }
}

export async function readItems(store: Store) {
  const items = [];
  let cursor: string | undefined;
  do {
    const page = await store.listItems(evidenceScope, {
      limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
      cursor,
    });
    items.push(...page.items);
    cursor = page.next_cursor ?? undefined;
  } while (cursor !== undefined);
  assert.equal(
    new Set(items.map(({ id }) => id)).size,
    items.length,
    'item evidence has no repeats',
  );
  return items.sort((a, b) => a.id.localeCompare(b.id));
}

export async function readChunks(store: Store, items: Awaited<ReturnType<typeof readItems>>) {
  const limit = DEFAULT_LIMITS.LIST_MAX_LIMIT;
  return (
    await Promise.all(
      items.map(async (item) => {
        const chunks = [];
        let from_char = 0;
        for (;;) {
          const page = await store.getChunksForItem(evidenceScope, item.id, { limit, from_char });
          chunks.push(...page);
          if (page.length < limit) break;
          // The v1 reader emits consecutive, non-overlapping character ranges.
          const next = page.at(-1)!.end_char;
          assert.ok(next > from_char, 'chunk inspection must advance');
          from_char = next;
        }
        return chunks;
      }),
    )
  ).flat();
}

export function inspectDb(dataDir: string) {
  return withEvidenceStore(dataDir, async (store) => {
    const items = await readItems(store);
    return { items, chunks: await readChunks(store, items) };
  });
}

export function inspectionDoor(
  store: Store,
): (keys: readonly ImportedItemKey[]) => Promise<readonly (ImportedItemInspection | null)[]> {
  // @ts-ignore L0 Amendment 47 declares this Store member.
  const inspect: Store['inspectImportedItems'] = store.inspectImportedItems;
  assert.equal(
    typeof inspect,
    'function',
    'L1 must implement Store.inspectImportedItems (Amendment 47)',
  );
  return inspect.bind(store);
}

export async function inspectImportedItems(store: Store, keys: readonly ImportedItemKey[]) {
  const inspect = inspectionDoor(store);
  const items = [];
  const limit = DEFAULT_LIMITS.STORE_PAGE_ROWS;
  for (let offset = 0; offset < keys.length; offset += limit) {
    const page = keys.slice(offset, offset + limit);
    const rows = await inspect(page);
    assert.equal(rows.length, page.length);
    items.push(...rows);
  }
  return items;
}

export async function archiveKeys(store: Store, p: ReturnType<typeof paths>) {
  const accounts = await store.listAccounts();
  const keys = [];
  for (const batch of oracle(p).batches()) {
    const account = accounts.find(
      ({ source, part, external_account_id }) =>
        source === batch.source &&
        part === batch.part &&
        external_account_id === batch.account_external_id,
    );
    for (const item of batch.settlements) {
      keys.push({
        source: batch.source,
        v1Source: batch.v1_source_id,
        part: batch.part,
        external_id: item.external_id,
        account_id: account?.id,
        floor: item.v1_parity.min_expected_level,
        secret: item.secret_tombstone,
        rejudge: item.rejudge_pending,
      });
    }
  }
  return keys;
}

export function snapshotDigest(p: ReturnType<typeof paths>, personIds: ReadonlySet<string>) {
  return withEvidenceStore(p.dataDir, async (store) => {
    const sha = createHash('sha256');
    function hashRows(label: string, rows: Iterable<unknown>) {
      sha.update(label + '\n');
      for (const row of rows) sha.update(JSON.stringify(row) + '\n');
    }

    const items = await readItems(store);
    const keys = (await archiveKeys(store, p)).flatMap(
      ({ account_id, source, part, external_id }) =>
        account_id === undefined ? [] : [{ account_id, source, part, external_id }],
    );
    const imported = (await inspectImportedItems(store, keys))
      .filter((row) => row !== null)
      .sort((a, b) => a.item_id.localeCompare(b.item_id));
    const visible = new Set(items.map(({ id }) => id));
    assert.deepEqual(
      imported.filter((row) => visible.has(row.item_id)).map((row) => row.item_id),
      [...visible].sort((a, b) => a.localeCompare(b)),
    );
    hashRows('states', imported);
    hashRows(
      'items',
      items.map(
        ({
          id,
          source,
          part,
          external_id,
          tier,
          tier_source,
          status,
          title,
          body_text,
          body_hash,
          metadata_json,
          extract_status,
          extract_partial,
          extract_error,
          parent_item_id,
        }) => [
          id,
          source,
          part,
          external_id,
          tier,
          tier_source,
          status,
          title,
          body_text,
          body_hash,
          metadata_json,
          extract_status,
          extract_partial,
          extract_error,
          parent_item_id,
        ],
      ),
    );
    const chunks = await readChunks(store, items);
    // v1-archive src/workers/connector-store/local-index.ts:14293 stores one item_pk.
    assert.ok(chunks.every((chunk) => chunk.last_item_id === null));
    hashRows(
      'chunks',
      chunks.map(({ item_id, last_item_id, chunk_index, text, text_hash, index_version }) => [
        item_id,
        last_item_id,
        chunk_index,
        text,
        text_hash,
        index_version,
      ]),
    );
    hashRows(
      'owner rules',
      (await allOwnerRules(store))
        .map(({ target_kind, target_id, rule_kind, tier, value_json }) =>
          JSON.stringify([target_kind, target_id, rule_kind, tier, value_json]),
        )
        .sort(),
    );

    // The test process records every successful person-creation door, including
    // sender-only people and the owner. Read each resulting row and all its identities
    // by key. A joined-away id legitimately has no remaining row.
    const people = [];
    const identities = [];
    for (const id of [...personIds].sort()) {
      const row = await store.getPersonWithIdentities(id);
      if (!row) continue;
      const { display_name, is_owner, is_exchanged } = row.person;
      people.push([id, display_name, is_owner, is_exchanged]);
      for (const { person_id, kind, value_norm, source } of row.identities) {
        identities.push(JSON.stringify([person_id, kind, value_norm, source]));
      }
    }
    hashRows('people', people);
    hashRows('identities', identities.sort());
    return { items: imported.length, digest: sha.digest('hex') };
  });
}
