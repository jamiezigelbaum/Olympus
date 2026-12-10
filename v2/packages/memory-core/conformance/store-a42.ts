import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import type { Store, UpsertItemInput, UpsertItemResult } from '../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  ACCOUNT_ERROR_CODES,
  type AccountErrorCode,
  EXTRACT_ERROR_CODES,
  type ExtractErrorCode,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  WORK_FAILURE_CODES,
  type WorkFailureCode,
  type WorkStage,
  createElevatedReadScope,
} from '../src/types.ts';
import { allOwnerRules } from './owner-rules-pages.ts';
import { SCRIPTED_SECRET_CANARY, type StoreCoreHelpers } from './store.ts';

const SAVED_AT = Date.UTC(2026, 0, 1);
const QUERY = 'synthetic';
const STAGES: readonly WorkStage[] = ['extract', 'screen', 'judge', 'embed'];
const scope = createElevatedReadScope({
  maxLevel: LEVEL_SECURE,
  callerId: 'conformance-a42',
  reason: 'Observe all content available through public store reads',
});

function itemInput(accountId: string): UpsertItemInput {
  return {
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a42-item',
    media_kind: 'text',
    message_kind: 'message',
    title: 'Synthetic edition',
    body_text: 'Synthetic first edition',
    body_hash: 'edition-one',
    saved_at: SAVED_AT,
    extract_status: 'ready',
  };
}

function secretReceipt(itemId: string, tierSource: UpsertItemResult['tier_source']) {
  return {
    item_id: itemId,
    saved_at: SAVED_AT,
    tier: LEVEL_SECRET,
    tier_source: tierSource,
    body_hash: null,
    screened_hash: null,
    secret_detected: false,
    created: false,
    body_changed: false,
    chunks_replaced: false,
    purged_derived: false,
    original: null,
  } satisfies UpsertItemResult;
}

interface Fixture {
  readonly store: Store;
  readonly dir: string;
  readonly input: UpsertItemInput;
  readonly screenCalls: () => number;
}

async function snapshot({ store, dir, input }: Fixture, itemId: string) {
  const accountId = input.account_id;
  const limit = DEFAULT_LIMITS.LIST_DEFAULT_LIMIT;
  const items = await store.listItems(scope, { limit });
  const itemIds = [...new Set([itemId, ...items.items.map((row) => row.id)])];
  const conversations = await store.listConversations(scope, { limit });
  const people = await store.findPeopleByQuery(QUERY, limit);
  const changes = await store.listChanges(limit);
  const rules = await allOwnerRules(store);

  const reads = await Promise.all([
    store.getItem(scope, itemId),
    store.getItems(scope, itemIds),
    store.listFolders(scope, { limit }),
    store.countItems(scope, {}),
    store.getCoverageStats(scope),
    store.getItemAttachments(scope, itemIds),
    store.getReplyEdges(scope, itemIds, limit),
    ...itemIds.map((id) => store.getChunksForItem(scope, id, { limit })),
    ...conversations.conversations.map((row) =>
      store.getConversationWindow(scope, row.conversation_id, limit),
    ),
    store.searchFts(scope, { query: QUERY, limit }),
    store.searchTitles(scope, { query: QUERY, limit }),
    store.countSearchMatches(scope, { query: QUERY }),
    store.searchNames(scope, QUERY, limit),
    store.searchVectors(scope, { vector: new Float32Array([1, 0, 0, 0]), limit }),
    store.getAccount(accountId),
    store.listAccounts(),
    store.findConversation(accountId, 'a42-conversation'),
    store.findIdentity({
      kind: 'email',
      value_norm: 'synthetic@example.test',
      source: input.source,
    }),
    ...people.map((person) => store.getPersonWithIdentities(person.id)),
    ...people.map((person) => store.listPeopleExclusions(person.id)),
    ...rules.map((rule) => store.checkOwnerRuleChange({ kind: 'delete_rule', rule_id: rule.id })),
    store.getActiveIndexVersion(),
    ...STAGES.map((stage) => store.nextPendingWork(stage, { limit, now_ms: SAVED_AT })),
    store.listWorkFailures({ limit }),
    ...changes.map((change) => store.getChange(change.id)),
    store.getLatestUndoableChange(),
    store.listSpending({ limit }),
    store.getDailySpending('synthetic', '2026-01-01'),
  ]);

  // StoreFactory exposes no database handle. Also compare the database and journal bytes,
  // since public reads cannot see an ended row or every internal table.
  const names = (await readdir(dir)).filter((name) => /\.sqlite(?:-wal|-journal)?$/.test(name));
  const files = await Promise.all(
    names.sort().map(async (name) => [name, await readFile(join(dir, name))] as const),
  );
  return { items, conversations, people, changes, rules, reads, files };
}

async function expectNoWrite<T>(
  fixture: Fixture,
  itemId: string,
  write: () => Promise<T>,
): Promise<T> {
  const before = await snapshot(fixture, itemId);
  const result = await write();
  expect(await snapshot(fixture, itemId)).toEqual(before);
  return result;
}

function ownKeys<T extends Record<string, string>>(list: T): Array<keyof T & string> {
  return Object.keys(list) as Array<keyof T & string>;
}

export function registerStoreA42Conformance({
  makeStore,
  makeOptions,
  seedAccount,
  settlePrivateViaJudge,
  makeChunk,
}: StoreCoreHelpers): void {
  async function withStore(run: (fixture: Fixture) => Promise<void>): Promise<void> {
    await withTempDir('olympus-store-a42-', async (dir) => {
      const options = makeOptions();
      const screen = options.secretScreen;
      let calls = 0;
      const store = await makeStore(dir, {
        ...options,
        dbFilename: 'a42.sqlite',
        secretScreen: {
          rulesVersion: screen.rulesVersion,
          screen(input) {
            calls += 1;
            return screen.screen(input);
          },
        },
      });
      try {
        const input = itemInput(await seedAccount(store));
        await run({ store, dir, input, screenCalls: () => calls });
      } finally {
        await store.close();
      }
    });
  }

  for (const tierSource of ['secret_screen', 'owner_rule'] as const) {
    test(`A42: item writes to Secret (${tierSource}) preserve the stored receipt and rows`, async () => {
      await withStore(async (fixture) => {
        const { store, input, screenCalls } = fixture;
        const conversation = await store.upsertConversation({
          account_id: input.account_id,
          external_id: 'a42-conversation',
          kind: 'group',
          title: 'Synthetic conversation',
        });
        const folder = await store.upsertFolder({
          account_id: input.account_id,
          external_id: 'a42-folder',
          grouping_kind: 'folder',
          name: 'Synthetic folder',
        });
        const delivery = {
          ...input,
          conversation_id: conversation.id,
          folder_ids: [folder.id],
          ...(tierSource === 'secret_screen'
            ? { body_text: `Synthetic ${SCRIPTED_SECRET_CANARY}` }
            : {}),
        };
        await store.upsertItem({
          ...input,
          conversation_id: conversation.id,
          external_id: 'a42-bystander',
        });
        const initial = await store.upsertItem(delivery);
        const itemId = initial.item_id;
        if (tierSource === 'secret_screen') {
          expect(initial.tier).toBe(LEVEL_SECRET);
        } else {
          const { rule } = await store.upsertOwnerRule({
            target_kind: 'folder',
            target_id: folder.id,
            rule_kind: 'tier',
            tier: LEVEL_SECRET,
            source_origin: 'dashboard',
          });
          expect(await store.getItem(scope, itemId)).toBeNull();
          expect((await store.deleteOwnerRule(rule.id)).deleted).toBe(true);
        }
        await store.settleJournal();

        const newText = 'Synthetic second edition';
        const newHash = 'edition-two';
        const chunks = [makeChunk(newText, 'chunk-two')];
        const changed = {
          ...delivery,
          saved_at: SAVED_AT + 1,
          title: 'Synthetic changed title',
          body_text: newText,
          body_hash: newHash,
          metadata_json: '{"edition":"synthetic"}',
          folder_ids: [],
          chunks,
        };
        const beforeCalls = screenCalls();
        const expected = secretReceipt(itemId, tierSource);
        const importWrite = () =>
          store.importSettledItem({
            ...changed,
            settled_tier: LEVEL_PRIVATE,
            settled_tier_source: 'judge',
            judged_hash: newHash,
            screened_hash: newHash,
          });
        const itemWrites: readonly (() => Promise<UpsertItemResult>)[] = [
          () => store.upsertItem(delivery),
          () => store.upsertItem(changed),
          () => store.upsertItem({ ...changed, message_kind: 'edit' }),
          () =>
            store.recordExtractResult({
              item_id: itemId,
              extract_status: 'ready',
              body_text: newText,
              body_hash: newHash,
              chunks,
            }),
          () =>
            store.recordExtractResult({
              item_id: itemId,
              extract_status: 'skipped',
              extract_error: 'unsupported',
            }),
          () =>
            store.recordExtractResult({
              item_id: itemId,
              extract_status: 'failed',
              extract_error: 'failed',
            }),
          importWrite,
          () =>
            store.upsertItem({
              ...changed,
              status: 'deleted',
              deleted_at: SAVED_AT + 2,
            }),
          () => store.upsertItem({ ...changed, status: 'live' }),
        ];
        for (const write of itemWrites) {
          // Amendment 58: the import's receipt also says it wrote no rule (lead 23:39Z, rule 13b).
          const want = write === importWrite ? { ...expected, kept_by_rule: null } : expected;
          expect(await expectNoWrite(fixture, itemId, write)).toEqual(want);
        }

        const derivedWrites = [
          () => store.replaceChunks({ item_id: itemId, expected_body_hash: 'edition-one', chunks }),
          () =>
            store.recordJudgeVerdict({
              item_id: itemId,
              judged_hash: 'edition-one',
              level: LEVEL_PRIVATE,
              judge_version: 'a42',
              model: 'synthetic-judge',
            }),
          () => store.rescreenItem(itemId),
        ];
        for (const write of derivedWrites) {
          expect((await expectNoWrite(fixture, itemId, write)).applied).toBe(false);
        }
        expect(screenCalls()).toBe(beforeCalls);
      });
    });
  }

  for (const changeText of [false, true]) {
    const kind = changeText ? 'new' : 'same';
    test(`A42: removal resets a judged item to a first write on redelivery with ${kind} text`, async () => {
      await withStore(async ({ store, input, screenCalls }) => {
        const initial = await store.upsertItem({
          ...input,
          extract_error: 'failed',
          extract_model: 'synthetic-extractor',
          extract_partial: true,
          metadata_json: '{"edition":"first"}',
        });
        await settlePrivateViaJudge(store, initial.item_id, 'edition-one');
        expect(
          (
            await store.replaceChunks({
              item_id: initial.item_id,
              expected_body_hash: 'edition-one',
              chunks: [makeChunk('Synthetic first edition', 'chunk-one')],
            })
          ).applied,
        ).toBe(true);
        await store.recordWorkFailure({
          item_id: initial.item_id,
          stage: 'embed',
          error: 'internal',
          now_ms: SAVED_AT,
        });

        const removed = await store.upsertItem({
          ...input,
          status: 'deleted',
          deleted_at: SAVED_AT + 1,
        });
        expect(removed.tier).toBe(LEVEL_SECURE);
        expect(removed.tier_source).toBe('pending');
        expect(await store.getItem(scope, initial.item_id)).toBeNull();

        const delivery = {
          ...input,
          saved_at: SAVED_AT + 2,
          ...(changeText ? { body_text: 'Synthetic new edition', body_hash: 'edition-two' } : {}),
        };
        await withStore(async ({ store: freshStore, input: freshInput }) => {
          const fresh = await freshStore.upsertItem({
            ...delivery,
            account_id: freshInput.account_id,
          });
          const beforeCalls = screenCalls();
          const redelivered = await store.upsertItem(delivery);

          expect(screenCalls()).toBeGreaterThan(beforeCalls);
          expect(redelivered).toEqual({ ...fresh, item_id: initial.item_id, saved_at: SAVED_AT });
          const freshRow = await freshStore.getItem(scope, fresh.item_id);
          const restoredRow = await store.getItem(scope, initial.item_id);
          if (!freshRow || !restoredRow) fail('Expected both deliveries to produce a live row');
          // updated_at is assigned by each store's clock.
          expect(restoredRow).toEqual({
            ...freshRow,
            id: initial.item_id,
            account_id: input.account_id,
            saved_at: SAVED_AT,
            updated_at: restoredRow.updated_at,
          });
          expect(await store.getChunksForItem(scope, initial.item_id, { limit: 1 })).toEqual([]);
          expect(await store.listWorkFailures()).toEqual([]);
        });
      });
    });
  }

  test('A42: redelivery keeps a removed item’s owner rule and still screens incoming text', async () => {
    await withStore(async ({ store, input }) => {
      const initial = await store.upsertItem(input);
      const { rule } = await store.upsertOwnerRule({
        target_kind: 'item',
        target_id: initial.item_id,
        rule_kind: 'tier',
        tier: LEVEL_PRIVATE,
        source_origin: 'dashboard',
      });
      const remove = () =>
        store.upsertItem({ ...input, status: 'deleted', deleted_at: SAVED_AT + 1 });
      const removed = await remove();
      expect(removed.tier).toBe(LEVEL_SECURE);
      expect(removed.tier_source).toBe('pending');
      expect(
        (await allOwnerRules(store, { target_id: initial.item_id })).map((row) => row.id),
      ).toEqual([rule.id]);
      const restored = await store.upsertItem({ ...input, status: 'live' });
      expect(restored.item_id).toBe(initial.item_id);
      expect(restored.tier).toBe(LEVEL_PRIVATE);
      expect((await store.getItem(scope, initial.item_id))?.body_text).toBe(input.body_text);
      await remove();
      const screened = await store.upsertItem({
        ...input,
        status: 'live',
        body_text: `Synthetic ${SCRIPTED_SECRET_CANARY}`,
        body_hash: 'edition-with-canary',
      });
      expect(screened.tier).toBe(LEVEL_SECRET);
      expect(screened.tier_source).toBe('secret_screen');
    });
  });

  test('A42: error writes reject free text and inherited keys without writes', async () => {
    await withStore(async (fixture) => {
      const { store, input } = fixture;
      const { item_id: itemId } = await store.upsertItem(input);
      await store.settleJournal();
      for (const invalid of ['Synthetic error sentence', 'toString', '__proto__']) {
        const writes = [
          () =>
            store.upsertItem({
              ...input,
              external_id: 'a42-invalid-new-item',
              extract_status: 'failed',
              extract_error: invalid as ExtractErrorCode,
            }),
          () =>
            store.upsertItem({
              ...input,
              title: 'Synthetic refused update',
              extract_status: 'failed',
              extract_error: invalid as ExtractErrorCode,
            }),
          () =>
            store.recordExtractResult({
              item_id: itemId,
              extract_status: 'failed',
              extract_error: invalid as ExtractErrorCode,
            }),
          () =>
            store.recordWorkFailure({
              item_id: itemId,
              stage: 'extract',
              now_ms: SAVED_AT,
              error: invalid as WorkFailureCode,
            }),
          () =>
            store.updateAccountHealth(input.account_id, {
              consecutive_failures: 1,
              last_error: invalid as AccountErrorCode,
            }),
        ];
        for (const write of writes) {
          await expectNoWrite(fixture, itemId, async () => {
            await expect(Promise.resolve().then<unknown>(write)).rejects.toThrow();
          });
        }
      }
    });
  });

  test('A42: each error write persists every own code in its list', async () => {
    await withStore(async ({ store, input }) => {
      const { item_id: itemId } = await store.upsertItem(input);
      for (const code of ownKeys(EXTRACT_ERROR_CODES)) {
        const { item_id: writtenId } = await store.upsertItem({
          ...input,
          external_id: `extract-${code}`,
          extract_status: 'failed',
          extract_error: code,
        });
        expect((await store.getItem(scope, writtenId))?.extract_error).toBe(code);
        await store.recordExtractResult({
          item_id: itemId,
          extract_status: 'failed',
          extract_error: code,
        });
        expect((await store.getItem(scope, itemId))?.extract_error).toBe(code);
      }

      for (const code of ownKeys(WORK_FAILURE_CODES)) {
        const failure = await store.recordWorkFailure({
          item_id: itemId,
          stage: 'extract',
          now_ms: SAVED_AT,
          error: code,
        });
        expect(failure.last_error).toBe(code);
        expect(await store.listWorkFailures()).toEqual([failure]);
        await store.clearWorkFailure(itemId, 'extract');
      }

      for (const code of ownKeys(ACCOUNT_ERROR_CODES)) {
        const updated = await store.updateAccountHealth(input.account_id, { last_error: code });
        expect(updated.last_error).toBe(code);
        expect((await store.getAccount(input.account_id))?.last_error).toBe(code);
      }
    });
  });
}
