// Fixtures for the scoped reads and explicit chunk membership walls.
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { test, withTempDir } from '../../../../testkit.ts';
import { createScriptedSecretScreen } from '../fixtures/secret-screen.ts';
import type { Store, UpsertChunkInput, UpsertItemInput } from '../../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../../src/limits.ts';
import { openStore } from '../../src/store/index.ts';
import {
  createElevatedReadScope,
  createPrivateReadScope,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  type ReadScope,
} from '../../src/types.ts';

export const indexVersion = 'fixture-v1';
export const vector = new Float32Array([1, 0]);
export const low = createPrivateReadScope('l1-private');
export const high = createElevatedReadScope({
  maxLevel: LEVEL_SECURE,
  callerId: 'l1-secure',
  reason: 'Read synthetic fixtures',
});
export const deps = { secretScreen: createScriptedSecretScreen(), limits: DEFAULT_LIMITS };

export function storeTest(name: string, run: (store: Store, dir: string) => Promise<void>) {
  test(name, async () => {
    await withTempDir('l1-stepback-', async (dir) => {
      const store = await openStore(dir, deps);
      try {
        await run(store, dir);
      } finally {
        await store.close();
      }
    });
  });
}

export async function account(store: Store, id = 'fixture') {
  return store.upsertAccount({
    source: 'synthetic',
    external_account_id: id,
    display_name: id,
  });
}

export async function chat(store: Store, accountId: string, id: string) {
  return store.upsertConversation({
    account_id: accountId,
    external_id: id,
    kind: 'group',
    title: id,
  });
}

export async function message(
  store: Store,
  accountId: string,
  id: string,
  fields: Omit<Partial<UpsertItemInput>, 'external_id'> = {},
  level: typeof LEVEL_PRIVATE | typeof LEVEL_SECURE = LEVEL_PRIVATE,
) {
  const opaqueId = createHash('sha256').update(id).digest('hex');
  const input = {
    account_id: accountId,
    source: 'synthetic',
    external_id: `fixture-${opaqueId}`,
    media_kind: 'text',
    body_text: `Synthetic message ${id}`,
    body_hash: `hash-${opaqueId}`,
    extract_status: 'ready',
    ...fields,
  } as const;
  const item = await store.upsertItem(input);
  const verdict = await store.recordJudgeVerdict({
    item_id: item.item_id,
    judged_hash: input.body_hash!,
    level,
    judge_version: 'fixture',
    model: 'synthetic',
  });
  assert.equal(verdict.applied, true);
  assert.equal(verdict.tier, level);
  return { input, item_id: item.item_id, body_hash: input.body_hash! };
}

export type Message = Awaited<ReturnType<typeof message>>;

export function chunk(id: string, text: string, members?: readonly Message[]) {
  return {
    id,
    text,
    text_hash: `chunk-hash-${id}`,
    heading: 'fixtureheadingcanary',
    chunk_index: 0,
    start_char: 0,
    end_char: text.length,
    index_version: indexVersion,
    embedding: new Uint8Array(vector.buffer),
    embedding_dim: vector.length,
    ...(members && {
      last_item_id: members.at(-1)!.item_id,
      members: members.map(({ item_id, body_hash }) => ({ item_id, body_hash })),
    }),
  };
}

export function replace(store: Store, anchor: Message, ...chunks: UpsertChunkInput[]) {
  return store.replaceChunks({
    item_id: anchor.item_id,
    expected_body_hash: anchor.body_hash,
    chunks,
  });
}

export async function stretch(
  store: Store,
  middleLevel: typeof LEVEL_PRIVATE | typeof LEVEL_SECURE = LEVEL_SECURE,
) {
  const owner = await account(store);
  const room = await chat(store, owner.id, 'stretch');
  const first = await message(store, owner.id, 'opening', {
    conversation_id: room.id,
    authored_at: 1_000,
  });
  const middle = await message(
    store,
    owner.id,
    'midstretchcanary',
    {
      conversation_id: room.id,
      authored_at: 2_000,
    },
    middleLevel,
  );
  const last = await message(store, owner.id, 'closing', {
    conversation_id: room.id,
    authored_at: 3_000,
  });
  return { owner, room, first, middle, last, members: [first, middle, last] };
}

export function assertWithheld(
  result: { hits: readonly { chunk_id: string; tier: number; content_withheld: boolean }[] },
  id: string,
  ...canaries: string[]
) {
  assert.deepEqual(
    result.hits.map((hit) => hit.chunk_id),
    [id],
  );
  const hit = result.hits[0]!;
  assert.ok(hit.tier >= LEVEL_SECURE);
  assert.equal(hit.content_withheld, true);
  const bytes = JSON.stringify(result);
  for (const canary of canaries) {
    assert.ok(!bytes.includes(canary), `Withheld search leaked ${canary}: ${bytes}`);
  }
  for (const field of ['text', 'snippet', 'heading']) {
    assert.doesNotMatch(bytes, new RegExp(`"${field}"\\s*:\\s*"`));
  }
}

export async function assertVisible(
  store: Store,
  scope: ReadScope,
  row: Message,
  data: ReturnType<typeof chunk>,
  query: string,
) {
  const fts = await store.searchFts(scope, { query, limit: 10 });
  assert.deepEqual(
    fts.hits.map((hit) => hit.chunk_id),
    [data.id],
  );
  assert.equal(fts.hits[0]?.content_withheld, false);
  assert.ok(fts.hits[0]?.snippet?.includes(query));
  assert.equal(fts.hits[0]?.heading, data.heading);

  await store.setActiveIndexVersion(indexVersion);
  const vectors = await store.searchVectors(scope, {
    vector,
    limit: 10,
  });
  assert.deepEqual(
    vectors.hits.map((hit) => hit.chunk_id),
    [data.id],
  );
  assert.equal(vectors.hits[0]?.content_withheld, false);
  // Confirm the underlying chunk is visible through the same scope.
  const chunks = await store.getChunksForItem(scope, row.item_id, { limit: 20 });
  const hit = chunks.find((entry) => entry.id === vectors.hits[0]?.chunk_id);
  assert.equal(hit?.text, data.text);
  assert.equal(hit?.heading, data.heading);
}
