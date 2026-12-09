import { expect, test, withTempDir } from '../../../testkit.ts';
import type { Store, StoreCoverageStats, UpsertItemInput } from '../src/contracts/store.ts';
import {
  createPrivateReadScope,
  type ItemFilter,
  LEVEL_SECRET,
  type ReadScope,
} from '../src/types.ts';
import { SCRIPTED_SECRET_CANARY, type StoreCoreHelpers } from './store.ts';

const FILTER_CLASSES: Record<keyof ItemFilter, 'container' | 'describes_items'> = {
  source: 'container',
  account_id: 'container',
  conversation_id: 'container',
  conversation_query: 'container',
  folder: 'container',
  parent_item_id: 'container',
  person: 'describes_items',
  author: 'describes_items',
  from_me: 'describes_items',
  has_attachment: 'describes_items',
  media_kind: 'describes_items',
  date_field: 'describes_items',
  after: 'describes_items',
  before: 'describes_items',
};

const DATE = Date.UTC(2026, 0, 1);
const EMPTY_COUNTS = {
  pending_extract_count: 0,
  pending_judge_count: 0,
  parked_failure_count: 0,
  unreadable_count: 0,
  partial_extract_count: 0,
};
const CHILD_COUNTS = {
  ...EMPTY_COUNTS,
  pending_extract_count: 1,
  pending_judge_count: 1,
  parked_failure_count: 1,
  unreadable_count: 1,
};
const ROOT_COUNTS = { ...EMPTY_COUNTS, partial_extract_count: 1 };
const BRANCH_COUNTS = { ...CHILD_COUNTS, partial_extract_count: 1 };
const ALL_COUNTS = {
  pending_extract_count: 2,
  pending_judge_count: 2,
  parked_failure_count: 2,
  unreadable_count: 2,
  partial_extract_count: 2,
};

async function seedBranch(
  store: Store,
  first: boolean,
  attempts: number,
  settlePrivate: StoreCoreHelpers['settlePrivateViaJudge'],
) {
  const suffix = first ? 'first' : 'second';
  const source = `synthetic-coverage-${suffix}`;
  const account = await store.upsertAccount({
    source,
    external_account_id: suffix,
    display_name: `Synthetic ${suffix} account`,
    status: 'stale',
  });
  const conversation = await store.upsertConversation({
    account_id: account.id,
    external_id: suffix,
    title: first ? 'Orchard' : 'Library',
    kind: 'group',
  });
  const folder = await store.upsertFolder({
    account_id: account.id,
    external_id: suffix,
    name: first ? 'Records' : 'Receipts',
  });
  const person = await store.upsertPerson({ display_name: `Synthetic ${suffix} author` });
  const identity = await store.upsertIdentity({
    person_id: person.id,
    kind: 'email',
    value_norm: `${suffix}@example.test`,
    link_reason: 'explicit_link',
    source,
  });
  const base = {
    account_id: account.id,
    source,
    conversation_id: conversation.id,
    folder_ids: [folder.id],
    sender_identity_id: identity.id,
    is_from_me: first,
    media_kind: first ? 'document' : 'text',
    authored_at: DATE + (first ? 20 : 10),
    saved_at: DATE + (first ? 40 : 30),
  } satisfies Omit<UpsertItemInput, 'external_id'>;
  const bodyHash = `coverage-${suffix}`;
  const root = await store.upsertItem({
    ...base,
    external_id: 'readable',
    body_text: 'Synthetic readable content',
    body_hash: bodyHash,
    extract_status: 'ready',
    extract_partial: true,
  });
  await settlePrivate(store, root.item_id, bodyHash);

  const other = { ...base, parent_item_id: first ? root.item_id : null };
  const pendingJudge = await store.upsertItem({
    ...other,
    external_id: 'pending-judge',
    body_text: 'Synthetic content awaiting judgment',
    body_hash: `pending-${suffix}`,
    extract_status: 'ready',
  });
  const unreadable = await store.upsertItem({
    ...other,
    external_id: 'unreadable',
    extract_status: 'failed',
    extract_error: 'failed',
  });
  const parked = await store.upsertItem({
    ...other,
    external_id: 'parked',
    extract_status: 'pending',
  });
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await store.recordWorkFailure({
      item_id: parked.item_id,
      stage: 'extract',
      error: 'original_unreadable',
      now_ms: DATE,
    });
  }
  const stale = {
    account_id: account.id,
    source,
    display_name: account.display_name,
    status: account.status,
    last_success_at: account.last_success_at,
  };
  return {
    base,
    stale,
    conversation,
    folder,
    person,
    identity,
    rootId: root.item_id,
    ids: [root.item_id, pendingJudge.item_id, unreadable.item_id, parked.item_id],
  };
}

function expectCoverage(
  actual: StoreCoverageStats,
  counts: typeof EMPTY_COUNTS,
  searched_sources: readonly string[],
  stale_accounts: StoreCoverageStats['stale_accounts'],
): void {
  expect(actual).toEqual({ ...counts, searched_sources, stale_accounts });
}

export function registerStoreA60Conformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions, settlePrivateViaJudge } = helpers;

  test('A60: each filter selects item coverage and reaches stale accounts by field class', async () => {
    await withTempDir('olympus-store-a60-filter-', async (dir) => {
      const options = makeOptions();
      const store = await makeStore(dir, options);
      try {
        const first = await seedBranch(
          store,
          true,
          options.limits.WORK_MAX_ATTEMPTS,
          settlePrivateViaJudge,
        );
        const second = await seedBranch(
          store,
          false,
          options.limits.WORK_MAX_ATTEMPTS,
          settlePrivateViaJudge,
        );
        const scope = createPrivateReadScope('coverage-filter');
        const allSources = [first.base.source, second.base.source];
        const allStale = [first.stale, second.stale];
        const cases: Record<
          keyof ItemFilter,
          {
            readonly filter: ItemFilter;
            readonly counts?: typeof EMPTY_COUNTS;
            readonly source?: string;
          }
        > = {
          source: { filter: { source: first.base.source } },
          account_id: { filter: { account_id: first.stale.account_id } },
          conversation_id: { filter: { conversation_id: first.conversation.id } },
          conversation_query: { filter: { conversation_query: 'orchard' } },
          folder: { filter: { folder: first.folder.name } },
          parent_item_id: { filter: { parent_item_id: first.rootId }, counts: CHILD_COUNTS },
          person: { filter: { person: first.person.id } },
          author: { filter: { author: first.identity.id } },
          from_me: { filter: { from_me: true } },
          has_attachment: { filter: { has_attachment: true }, counts: ROOT_COUNTS },
          media_kind: { filter: { media_kind: first.base.media_kind } },
          // With the default date field, this lower bound would match neither branch.
          date_field: { filter: { date_field: 'saved_at', after: DATE + 35 } },
          after: { filter: { after: DATE + 15 } },
          before: { filter: { before: DATE + 15 }, source: second.base.source },
        };
        expectCoverage(await store.getCoverageStats(scope), ALL_COUNTS, allSources, allStale);
        for (const key of Object.keys(FILTER_CLASSES) as (keyof ItemFilter)[]) {
          const { filter, counts = BRANCH_COUNTS, source = first.base.source } = cases[key];
          const stale = FILTER_CLASSES[key] === 'container' ? [first.stale] : allStale;
          try {
            expectCoverage(await store.getCoverageStats(scope, filter), counts, [source], stale);
          } catch (cause) {
            throw new Error(`Coverage mismatch for ItemFilter.${key}`, { cause });
          }
        }
      } finally {
        await store.close();
      }
    });
  });

  test('A60: id coverage matches filter coverage and ignores missing, deleted and Secret ids', async () => {
    await withTempDir('olympus-store-a60-ids-', async (dir) => {
      const options = makeOptions();
      const store = await makeStore(dir, options);
      try {
        const first = await seedBranch(
          store,
          true,
          options.limits.WORK_MAX_ATTEMPTS,
          settlePrivateViaJudge,
        );
        const second = await seedBranch(
          store,
          false,
          options.limits.WORK_MAX_ATTEMPTS,
          settlePrivateViaJudge,
        );
        const deletedInput = {
          ...second.base,
          external_id: 'deleted',
          media_kind: 'bookmark',
          extract_status: 'failed',
        } as const;
        const deleted = await store.upsertItem(deletedInput);
        await store.upsertItem({ ...deletedInput, status: 'deleted', deleted_at: DATE + 50 });
        const secret = await store.upsertItem({
          ...second.base,
          external_id: 'secret',
          media_kind: 'bookmark',
          body_text: SCRIPTED_SECRET_CANARY,
          body_hash: 'coverage-secret',
          extract_status: 'ready',
        });
        expect(secret.tier).toBe(LEVEL_SECRET);

        const scope = createPrivateReadScope('coverage-ids');
        expectCoverage(
          await store.getCoverageStats(scope, { media_kind: 'bookmark' }),
          EMPTY_COUNTS,
          [],
          [first.stale, second.stale],
        );
        const filtered = await store.getCoverageStats(scope, {
          account_id: first.stale.account_id,
        });
        expectCoverage(filtered, BRANCH_COUNTS, [first.base.source], [first.stale]);
        const ignored = [deleted.item_id, secret.item_id, 'missing-coverage-id'];
        expect(await store.getCoverageStatsForItems(scope, first.ids)).toEqual(filtered);
        expect(await store.getCoverageStatsForItems(scope, [...first.ids, ...ignored])).toEqual(
          filtered,
        );
        expectCoverage(await store.getCoverageStatsForItems(scope, ignored), EMPTY_COUNTS, [], []);
        expectCoverage(
          await store.getCoverageStatsForItems(scope, [...first.ids, ...second.ids]),
          ALL_COUNTS,
          [first.base.source, second.base.source],
          [first.stale, second.stale],
        );
        expectCoverage(await store.getCoverageStatsForItems(scope, []), EMPTY_COUNTS, [], []);
        const forged = { ...scope } as ReadScope;
        await expect(store.getCoverageStatsForItems(forged, first.ids)).rejects.toThrow();
        await expect(store.getCoverageStatsForItems(forged, [])).rejects.toThrow();
      } finally {
        await store.close();
      }
    });
  });
}
