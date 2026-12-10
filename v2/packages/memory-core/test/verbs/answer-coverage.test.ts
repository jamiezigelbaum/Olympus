import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, test, withTempDir } from '../../../../testkit.ts';
import type { Store, UpsertItemInput } from '../../src/contracts/store.ts';
import {
  type AnswerCoverage,
  type AnswerInput,
  type AnswerResult,
  createPrivateReadScope,
  type ItemFilter,
} from '../../src/types.ts';
import { createVerbs } from '../../src/verbs/index.ts';
import { createFakeModelRouter, openTestStore, settlePrivate } from './helpers.ts';
import { done, observeStore } from './observed-store.ts';

const scope = createPrivateReadScope('synthetic-answer-coverage');
const question = 'Cinnabar survey';
const body = 'Cinnabar survey records wind direction.';
const earlier = Date.UTC(2025, 0, 1);
const cutoff = Date.UTC(2025, 0, 2);
const later = Date.UTC(2025, 0, 3);

function answerFilterFields(): readonly string[] {
  // The engine validator takes answer's filter properties from this tool table.
  // Read its declaration as data to keep memory-core's test independent of the engine package.
  const path = new URL('../../../olympus/src/surfaces/tools.ts', import.meta.url);
  const schema = ts.createSourceFile(
    'tools.ts',
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
  );
  const factory = schema.statements.find(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === 'buildItemFilterProperties',
  );
  const returned = factory?.body?.statements.find(ts.isReturnStatement)?.expression;
  if (!returned || !ts.isObjectLiteralExpression(returned) || !returned.properties.length) {
    throw new Error('Could not read the property names used by the answer filter validator');
  }
  return returned.properties.map((property) => {
    if (
      !ts.isPropertyAssignment(property) ||
      (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name))
    ) {
      throw new Error('Expected a named field in the answer filter schema');
    }
    return property.name.text;
  });
}

async function seedItem(store: Store, item: UpsertItemInput, readable: boolean): Promise<string> {
  const hash = `hash-${item.external_id}`;
  const result = await store.upsertItem({
    ...item,
    title: readable ? 'Cinnabar survey' : 'Unreadable station notes',
    body_hash: hash,
    body_text: readable ? body : null,
    extract_status: readable ? 'ready' : 'failed',
    chunks: readable
      ? [
          {
            chunk_index: 0,
            start_char: 0,
            end_char: body.length,
            text: body,
            text_hash: hash,
            index_version: 'fixture',
          },
        ]
      : [],
  });
  await settlePrivate(store, result.item_id, hash);
  return result.item_id;
}

async function seedBranch(store: Store, selected: boolean, field: string) {
  const label = selected ? 'ridge' : 'valley';
  const source = `synthetic-${label}`;
  const displayName = `${label} station`;
  const account = await store.upsertAccount({
    source,
    external_account_id: label,
    display_name: displayName,
    status: 'stale',
  });
  const conversation = await store.upsertConversation({
    account_id: account.id,
    external_id: label,
    title: displayName,
    kind: 'group',
  });
  const folder = await store.upsertFolder({
    account_id: account.id,
    external_id: label,
    name: `${label} files`,
  });
  const person = await store.upsertPerson({ display_name: `${label} surveyor` });
  const base = { source, account_id: account.id, media_kind: 'document' } as const;

  const auxiliary = async (externalId: string, parentId?: string) =>
    store.upsertItem({ ...base, external_id: externalId, parent_item_id: parentId });
  const parent = field === 'parent_item_id' ? await auxiliary('parent') : undefined;

  const item: UpsertItemInput = {
    ...base,
    external_id: 'readable',
    conversation_id: conversation.id,
    folder_ids: [folder.id],
    people: [{ person_id: person.id, role: 'sender' }],
    is_from_me: selected,
    media_kind: selected ? 'document' : 'text',
    parent_item_id: parent?.item_id,
    authored_at: selected ? earlier : later,
    saved_at: selected ? later : earlier,
  };
  const readableId = await seedItem(store, item, true);
  const failedId = await seedItem(store, { ...item, external_id: 'failed' }, false);

  if (field === 'has_attachment' && selected) {
    await auxiliary('child-of-readable', readableId);
    await auxiliary('child-of-failed', failedId);
  }
  return { account, source, conversation, folder, person, parent, readableId, failedId };
}

function withAnswerFixture(
  run: (fixture: {
    store: Store;
    answer: (input: Omit<AnswerInput, 'question'>) => Promise<AnswerResult>;
    callsFor: (method: string) => readonly (readonly unknown[])[];
    evidenceIds: () => readonly string[];
  }) => Promise<void>,
) {
  return withTempDir('olympus-answer-coverage-', async (dir) => {
    const { store, limits } = await openTestStore(dir, { WORK_MAX_ATTEMPTS: 1 });
    try {
      const observed = observeStore(store);
      const models = createFakeModelRouter({ enableEmbed: false });
      const verbs = createVerbs({ store: observed.store, models: models.router, limits });
      await run({
        store,
        answer: async (input) => done(await verbs.answer(scope, { question, ...input })),
        callsFor: (name) =>
          observed.calls.filter(({ method }) => method === name).map(({ args }) => args),
        evidenceIds: () => [...new Set(models.getLastAnswerChunks().map(({ item_id }) => item_id))],
      });
    } finally {
      await store.close();
    }
  });
}

type Branch = Awaited<ReturnType<typeof seedBranch>>;

function filterFixtures(inside: Branch) {
  return {
    source: { source: [inside.source] },
    account_id: { account_id: inside.account.id },
    conversation_id: { conversation_id: inside.conversation.id },
    conversation_query: { conversation_query: inside.conversation.title },
    folder: { folder: inside.folder.name },
    person: { person: inside.person.id },
    author: { author: inside.person.id },
    from_me: { from_me: true },
    parent_item_id: { parent_item_id: inside.parent?.item_id },
    has_attachment: { has_attachment: true },
    media_kind: { media_kind: 'document' },
    // The opposite authored and saved dates make the choice of column observable.
    date_field: { date_field: 'saved_at', after: cutoff },
    after: { after: cutoff },
    before: { before: cutoff },
  } satisfies Record<keyof ItemFilter, ItemFilter>;
}

function coverageSelection(coverage: AnswerCoverage) {
  return {
    searched_sources: coverage.searched_sources,
    stale_accounts: coverage.stale_accounts.map(({ account_id, source, display_name }) => ({
      account_id,
      source,
      display_name,
    })),
    unreadable_count: coverage.unreadable_count,
  };
}

function staleAccount(branch: Branch) {
  return {
    account_id: branch.account.id,
    source: branch.source,
    display_name: branch.account.display_name,
  };
}

const itemDescribingFilters: ReadonlySet<string> = new Set([
  'person',
  'author',
  'from_me',
  'has_attachment',
  'media_kind',
  'date_field',
  'after',
  'before',
] satisfies (keyof ItemFilter)[]);

for (const field of answerFilterFields()) {
  const describesItems = itemDescribingFilters.has(field);
  const expectation = describesItems
    ? 'selects evidence and names both stale accounts'
    : 'scopes evidence and coverage to the same selection';
  test(`answer filter.${field} ${expectation}`, () =>
    withAnswerFixture(async ({ store, answer, callsFor, evidenceIds }) => {
      const ridge = await seedBranch(store, true, field);
      const valley = await seedBranch(store, false, field);
      const fixtures: Readonly<Partial<Record<string, ItemFilter>>> = filterFixtures(ridge);
      const filter = fixtures[field];
      if (!filter) throw new Error(`Missing selective fixture for answer filter.${field}`);

      const selected = field === 'after' ? valley : ridge;
      const storeFilter: ItemFilter =
        field === 'conversation_query'
          ? { conversation_id: selected.conversation.id }
          : field === 'folder'
            ? { folder: selected.folder.id }
            : filter;
      const result = await answer({ filter });
      const filters = callsFor('getCoverageStats').map(([, filter]) => filter);
      expect({
        coverage: coverageSelection(result.coverage),
        evidence: evidenceIds(),
        getCoverageStats: filters,
      }).toEqual({
        coverage: {
          searched_sources: [selected.source],
          stale_accounts: (describesItems ? [ridge, valley] : [selected]).map(staleAccount),
          unreadable_count: 1,
        },
        evidence: [selected.readableId],
        // Require at least one call and check the filter value on every call.
        getCoverageStats: Array.from({ length: Math.max(1, filters.length) }, () => storeFilter),
      });
    }));
}

test('answer item_ids scopes evidence and coverage to the cards read', () =>
  withAnswerFixture(async ({ store, answer, evidenceIds }) => {
    const inside = await seedBranch(store, true, 'item_ids');
    await seedBranch(store, false, 'item_ids');

    const result = await answer({ item_ids: [inside.readableId, inside.failedId] });
    expect({ coverage: coverageSelection(result.coverage), evidence: evidenceIds() }).toEqual({
      coverage: {
        searched_sources: [inside.source],
        stale_accounts: [staleAccount(inside)],
        unreadable_count: 1,
      },
      evidence: [inside.readableId],
    });
  }));

test('answer({ item_ids: [A] }) excludes an unrelated stale account and its failed extract', () =>
  withAnswerFixture(async ({ store, answer, evidenceIds }) => {
    const source = 'synthetic-selected';
    const account = await store.upsertAccount({
      source,
      external_account_id: 'selected',
      display_name: 'Selected station',
    });
    const outside = await store.upsertAccount({
      source: 'synthetic-unrelated',
      external_account_id: 'unrelated',
      display_name: 'Unrelated station',
      status: 'stale',
    });
    const a = await seedItem(
      store,
      { source, account_id: account.id, external_id: 'A', media_kind: 'document' },
      true,
    );
    await seedItem(
      store,
      { source: outside.source, account_id: outside.id, external_id: 'B', media_kind: 'document' },
      false,
    );

    const result = await answer({ item_ids: [a] });
    expect({ coverage: coverageSelection(result.coverage), evidence: evidenceIds() }).toEqual({
      coverage: { searched_sources: [source], stale_accounts: [], unreadable_count: 0 },
      evidence: [a],
    });
  }));

test('answer item_ids uses item-scoped coverage and counts a parked failure', () =>
  withAnswerFixture(async ({ store, answer, callsFor }) => {
    const inside = await seedBranch(store, true, 'item_ids');
    const failure = await store.recordWorkFailure({
      item_id: inside.failedId,
      stage: 'extract',
      error: 'extract_failed',
      now_ms: cutoff,
    });
    expect(failure.parked).toBe(true);

    const itemIds = [inside.readableId, inside.failedId];
    const result = await answer({ item_ids: itemIds });
    const readIds = callsFor('getItems').map(([, ids]) => ids);
    expect(readIds).toEqual([itemIds]);
    expect({
      itemCoverageIds: callsFor('getCoverageStatsForItems').map(([, ids]) => ids),
      filterCoverageCalls: callsFor('getCoverageStats'),
      accountListCalls: callsFor('listAccounts'),
      parkedFailures: result.coverage.parked_failure_count,
    }).toEqual({
      itemCoverageIds: readIds,
      filterCoverageCalls: [],
      accountListCalls: [],
      parkedFailures: 1,
    });
  }));

test('answer conversation_id carries the conversation to the getCoverageStats door', () =>
  withAnswerFixture(async ({ store, answer, callsFor }) => {
    const inside = await seedBranch(store, true, 'conversation_id');
    await seedBranch(store, false, 'conversation_id');

    const selection = { conversation_id: inside.conversation.id };
    await answer(selection);
    const filters = callsFor('getCoverageStats').map(([, filter]) => filter);
    expect(filters.length).toBeGreaterThan(0);
    expect(filters).toEqual(filters.map(() => selection));
  }));
