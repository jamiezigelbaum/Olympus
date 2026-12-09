import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { test } from '../../../../testkit.ts';
import type { Store, UpsertItemInput } from '../../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../../src/limits.ts';
import { openDatabase } from '../../src/store/driver.ts';
import { hashItemId } from '../../src/store/helpers.ts';
import {
  createMetadataReadScope,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type ExtractErrorCode,
} from '../../src/types.ts';
import {
  assertEnded,
  assertSettled,
  at,
  chunk,
  dbName,
  filesWithMarkers,
  itemRow,
  marker,
  payload,
  source,
  withEndedItemStore,
} from './ended-item-fixture.ts';

async function inputFor(store: Store, token: string): Promise<UpsertItemInput> {
  const account = await store.upsertAccount({
    source,
    external_account_id: 'removal',
    display_name: 'Fixture',
  });
  return {
    ...payload(token),
    account_id: account.id,
    source,
    external_id: 'removed-item',
    media_kind: 'text',
    saved_at: at,
  };
}

const startingLevels = [
  { tier: LEVEL_SECURE, tierSource: 'pending' },
  { tier: LEVEL_PRIVATE, tierSource: 'judge' },
  { tier: LEVEL_SECURE, tierSource: 'judge' },
  { tier: LEVEL_PRIVATE, tierSource: 'manual' },
  { tier: LEVEL_SECURE, tierSource: 'manual' },
  { tier: LEVEL_PRIVATE, tierSource: 'owner_rule' },
  { tier: LEVEL_SECURE, tierSource: 'owner_rule' },
  { tier: LEVEL_SECRET, tierSource: 'manual' },
  { tier: LEVEL_SECRET, tierSource: 'owner_rule' },
  { tier: LEVEL_SECRET, tierSource: 'secret_screen' },
] as const;

async function setRule(
  store: Store,
  input: UpsertItemInput,
  tier: (typeof startingLevels)[number]['tier'],
  id?: string,
) {
  return store.upsertOwnerRule({
    tier,
    target_kind: id ? 'item' : 'account',
    target_id: id ?? input.account_id,
    rule_kind: 'tier',
    source_origin: 'dashboard',
  });
}

for (const { tier, tierSource } of startingLevels) {
  for (const delivery of ['same text', 'new text', 'no text'] as const) {
    test(`A42 Removal: ${tier}/${tierSource}, then ${delivery}`, async () => {
      await withEndedItemStore(async ({ store, db, dir, screenFor, screenCalls }) => {
        const prior = marker();
        const incoming = delivery === 'same text' ? prior : marker();
        const input = await inputFor(store, prior);
        if (tierSource === 'secret_screen') screenFor(prior);
        if (tierSource === 'owner_rule') await setRule(store, input, tier);
        const first =
          tierSource === 'manual'
            ? await store.importSettledItem({
                ...input,
                settled_tier: tier,
                settled_tier_source: 'manual',
              })
            : await store.upsertItem(input);
        const id = first.item_id;
        if (tierSource === 'judge') {
          const verdict = await store.recordJudgeVerdict({
            item_id: id,
            judged_hash: input.body_hash!,
            level: tier,
            judge_version: `judge-${prior}`,
            model: `model-${prior}`,
          });
          assert.equal(verdict.applied, true);
        }
        const before = itemRow(db, id);
        assert.equal(before.tier, tier);
        assert.equal(before.tier_source, tierSource);
        if (tier !== LEVEL_SECRET) {
          const chunks = await store.replaceChunks({
            item_id: id,
            expected_body_hash: input.body_hash!,
            chunks: [chunk(prior, input.body_text!)],
          });
          assert.equal(chunks.applied, true);
          await store.recordWorkFailure({
            item_id: id,
            stage: 'embed',
            error: 'internal',
            now_ms: at,
          });
        }

        const removal = await store.upsertItem({ ...input, status: 'deleted', deleted_at: at + 1 });
        const newFields =
          delivery === 'same text'
            ? input
            : {
                ...input,
                ...payload(incoming),
                ...(delivery === 'no text'
                  ? {
                      body_text: undefined,
                      body_hash: undefined,
                      extract_status: 'pending' as const,
                    }
                  : {}),
              };
        const redelivery = {
          ...newFields,
          saved_at: at + 2,
          status: 'live',
        } satisfies UpsertItemInput;

        if (tier === LEVEL_SECRET) {
          assert.equal(removal.tier, LEVEL_SECRET);
          assert.deepEqual(itemRow(db, id), before, 'removing a Secret item must write nothing');
          assert.equal((await store.upsertItem(redelivery)).tier, LEVEL_SECRET);
          assert.deepEqual(
            itemRow(db, id),
            before,
            'redelivering a Secret item must write nothing',
          );
          await assertSettled(store, dir, [prior, incoming]);
          return;
        }

        // Run redelivery before checking the removal receipt so both states are observed on the baseline.
        const removedRow = itemRow(db, id);
        let purgeError: unknown;
        try {
          assertEnded(db, id, 'deleted');
          await assertSettled(store, dir, [prior]);
        } catch (error) {
          purgeError = error;
        }
        const calls = screenCalls();
        const restored = await store.upsertItem(redelivery);
        await withEndedItemStore(async ({ store: fresh, db: freshDb }) => {
          const freshInput = await inputFor(fresh, prior);
          if (tierSource === 'owner_rule') await setRule(fresh, freshInput, tier);
          if (tierSource === 'manual') {
            await fresh.upsertOwnerRule({
              target_kind: 'item',
              target_id: hashItemId(freshInput.account_id, freshInput.external_id),
              rule_kind: 'tier',
              tier,
              source_origin: 'migrator',
            });
          }
          const expected = await fresh.upsertItem({
            ...redelivery,
            account_id: freshInput.account_id,
          });
          const freshRow = itemRow(freshDb, expected.item_id);
          const actual = itemRow(db, id);
          assert.equal(
            restored.tier,
            expected.tier,
            `${delivery}: redelivery must classify as a first write`,
          );
          assert.deepEqual(restored, { ...expected, item_id: id, saved_at: at });
          assert.deepEqual(actual, {
            ...freshRow,
            id,
            account_id: input.account_id,
            saved_at: at,
            updated_at: actual.updated_at,
          });
        });
        assert.ok(screenCalls() > calls, 'redelivery must run the screen');
        assert.equal(removal.tier, LEVEL_SECURE, 'removal must reset to Secure');
        assert.equal(removedRow.tier_source, 'pending', 'removal must reset to pending');
        if (purgeError !== undefined) throw purgeError;
      });
    });
  }
}

test('A42 Removal: the item rule survives removal and governs redelivery', async () => {
  await withEndedItemStore(async ({ db, store }) => {
    const input = await inputFor(store, marker());
    const { item_id: id } = await store.upsertItem(input);
    await setRule(store, input, LEVEL_PRIVATE, id);
    const removed = await store.upsertItem({ ...input, status: 'deleted', deleted_at: at + 1 });
    const restored = await store.upsertItem({ ...input, status: 'live', saved_at: at + 2 });
    assert.equal(
      removed.tier,
      LEVEL_SECURE,
      'the rule does not turn a removed row into a judged row',
    );
    assert.equal(restored.tier, LEVEL_PRIVATE);
    assert.equal(itemRow(db, id).tier_source, 'manual');
    assert.equal(itemRow(db, id).body_text, input.body_text);
  });
});

for (const end of ['Secret promotion', 'removed status', 'physical delete'] as const) {
  test(`A42 Journal debt is recorded by the database after ${end}`, async () => {
    await withEndedItemStore(async ({ db, dir, store }) => {
      const token = marker();
      const input = await inputFor(store, token);
      const { item_id: id } = await store.upsertItem(input);
      const path = join(dir, dbName);
      const sql = await openDatabase(path, { limits: DEFAULT_LIMITS });
      try {
        // Put the fixture in the main file, then hold a reader on the pre-end snapshot.
        sql.pragma('wal_checkpoint(TRUNCATE)');
        assert.ok(
          (await filesWithMarkers(dir, [token])).some((hit) => hit.startsWith(dbName + ' ')),
        );
        db.exec('BEGIN');
        assert.equal(itemRow(db, id).body_text, input.body_text);
        try {
          if (end === 'Secret promotion') {
            await setRule(store, input, LEVEL_SECRET, id);
          } else if (end === 'removed status') {
            await store.upsertItem({ ...input, status: 'deleted', deleted_at: at + 1 });
          } else {
            // Store has no physical-delete method. Exercise the database trigger through
            // the account's FK cascade in this temporary database initialized by openStore.
            sql.prepare('DELETE FROM accounts WHERE id = ?').run(input.account_id);
            assert.equal(sql.prepare('SELECT id FROM items WHERE id = ?').get(id), undefined);
          }
          const debt = sql.prepare('SELECT clear_owed_since FROM journal_state WHERE id = 1').get();
          assert.equal(typeof debt?.clear_owed_since, 'number', `${end} must record journal debt`);
          assert.equal((await store.settleJournal()).clear_owed_since, debt?.clear_owed_since);
        } finally {
          db.exec('ROLLBACK');
        }
        await assertSettled(store, dir, [token]);
      } finally {
        sql.close();
      }
    });
  });
}

for (const door of ['recordExtractResult', 'upsertItem'] as const) {
  test(`A42 Audit 278: ${door} keeps the Secure extractor body out of extract_error`, async () => {
    await withEndedItemStore(async ({ db, dir, store }) => {
      const input = {
        ...(await inputFor(store, marker())),
        extract_status: 'failed',
        extract_error: null,
      } as const;
      const { item_id: id } = await store.upsertItem(input);
      const token = marker();
      const before = itemRow(db, id);
      const extractorFields = {
        extract_status: 'failed',
        body_text: token,
        extract_error: token as ExtractErrorCode,
      } as const;
      let refused = false;
      try {
        if (door === 'recordExtractResult') {
          await store.recordExtractResult({ item_id: id, ...extractorFields });
        } else {
          await store.upsertItem({ ...input, ...extractorFields });
        }
      } catch {
        refused = true;
      }
      const row = itemRow(db, id);
      assert.notEqual(row.extract_error, token, 'extract_error stored the extractor body');
      const metadata = await store.getItem(createMetadataReadScope('fixture'), id);
      assert.ok(
        !JSON.stringify(metadata).includes(token),
        'metadata scope returned the extractor body',
      );
      assert.ok(refused, 'the store accepted free-form extractor error text');
      assert.deepEqual(row, before, 'a refused extractor error wrote to the item');
      await assertSettled(store, dir, [token]);
    });
  });
}
