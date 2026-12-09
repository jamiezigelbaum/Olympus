// L0 unit tests for Amendments 25 and 26 contract types, helpers, limits, and exports.
// Runs green under both `bun test` and `node --test`.

import { describe, expect, test } from '../../../testkit.ts';
import {
  LEVEL_PRIVATE,
  STRONG_IDENTITY_KINDS,
  isStrongIdentityKind,
  type IdentityKey,
  type JoinPeopleResult,
  type NextPendingWorkOptions,
  type QueueDeps,
  type ScopedItem,
  type Store,
  type StoreListConversationsResult,
  type StoreListFoldersResult,
  type StoreSearchCount,
  type StoreSearchCountQuery,
  type StoreTitleHit,
  type StoreTitleQuery,
  type StoreTitleResult,
  type StoreVectorHit,
  type StoreVectorQuery,
  type VerbsDeps,
} from '../src/index.ts';
import { STORE_CONTRACT_METHODS } from '../conformance/no-side-doors.ts';

describe('L0 Amendments 25 & 26 contracts', () => {
  test('Amendment 25 (part A): active index version lives on Store and leaves query/verbs types', () => {
    type NoPendingVersion = 'active_index_version' extends keyof NextPendingWorkOptions
      ? never
      : true;
    type NoVectorQueryVersion = 'index_version' extends keyof StoreVectorQuery ? never : true;
    type NoVerbsActiveVersion = 'activeIndexVersion' extends keyof VerbsDeps ? never : true;
    type QueueHasActiveVersion = 'activeIndexVersion' extends keyof QueueDeps ? true : never;
    type GetReturn =
      ReturnType<Store['getActiveIndexVersion']> extends Promise<string | null> ? true : never;
    type SetReturn =
      ReturnType<Store['setActiveIndexVersion']> extends Promise<{
        readonly changed: boolean;
        readonly embed_owed: number;
      }>
        ? true
        : never;

    const checks: readonly [
      NoPendingVersion,
      NoVectorQueryVersion,
      NoVerbsActiveVersion,
      QueueHasActiveVersion,
      GetReturn,
      SetReturn,
    ] = [true, true, true, true, true, true];
    expect(checks.every(Boolean)).toBe(true);
    expect(STORE_CONTRACT_METHODS).toContain('getActiveIndexVersion');
    expect(STORE_CONTRACT_METHODS).toContain('setActiveIndexVersion');
  });

  test('Amendment 25 (part B): STRONG_IDENTITY_KINDS, isStrongIdentityKind, IdentityKey, JoinPeopleResult, findIdentity, joinPeople', () => {
    expect(STRONG_IDENTITY_KINDS).toEqual(['email', 'phone']);
    expect(isStrongIdentityKind('email')).toBe(true);
    expect(isStrongIdentityKind('phone')).toBe(true);
    expect(isStrongIdentityKind('handle')).toBe(false);
    expect(isStrongIdentityKind('provider_id')).toBe(false);
    expect(isStrongIdentityKind('custom_lid')).toBe(false);
    expect(isStrongIdentityKind('')).toBe(false);

    const key: IdentityKey = { kind: 'handle', value_norm: 'walker-1', source: 'synthetic-alpha' };
    const joined: JoinPeopleResult = { status: 'joined', affected_item_count: 2 };
    const same: JoinPeopleResult = { status: 'same' };
    const refused: readonly JoinPeopleResult[] = [
      { status: 'refused', reason: 'excluded' },
      { status: 'refused', reason: 'not_found' },
      { status: 'refused', reason: 'from_is_owner' },
    ];
    const findRef: Store['findIdentity'] | undefined = undefined;
    const joinRef: Store['joinPeople'] | undefined = undefined;

    expect(key.source).toBe('synthetic-alpha');
    expect(joined.status).toBe('joined');
    expect(same.status).toBe('same');
    expect(refused).toHaveLength(3);
    expect(findRef).toBeUndefined();
    expect(joinRef).toBeUndefined();
    expect(STORE_CONTRACT_METHODS).toContain('findIdentity');
    expect(STORE_CONTRACT_METHODS).toContain('joinPeople');
  });

  test('Amendment 26 (store side): searchTitles, countSearchMatches, paged lists, vector hit snippet/offsets, ScopedItem.names_only, no listMatchingItemIds', () => {
    type NoListMatchingIds = 'listMatchingItemIds' extends keyof Store ? never : true;
    type ListConvsPaged =
      ReturnType<Store['listConversations']> extends Promise<StoreListConversationsResult>
        ? true
        : never;
    type ListFoldersPaged =
      ReturnType<Store['listFolders']> extends Promise<StoreListFoldersResult> ? true : never;
    type SearchTitlesOk =
      ReturnType<Store['searchTitles']> extends Promise<StoreTitleResult> ? true : never;
    type CountMatchesOk =
      ReturnType<Store['countSearchMatches']> extends Promise<StoreSearchCount> ? true : never;
    type ScopedNamesOnlyOk = ScopedItem['names_only'] extends boolean ? true : never;

    const checks: readonly [
      NoListMatchingIds,
      ListConvsPaged,
      ListFoldersPaged,
      SearchTitlesOk,
      CountMatchesOk,
      ScopedNamesOnlyOk,
    ] = [true, true, true, true, true, true];
    expect(checks.every(Boolean)).toBe(true);

    const titleQuery: StoreTitleQuery = { query: 'budget', limit: 20 };
    const titleHit: StoreTitleHit = { item_id: 'i1', rank: 1 };
    const titleRes: StoreTitleResult = { hits: [titleHit] };
    const countQuery: StoreSearchCountQuery = { query: 'budget' };
    const countRes: StoreSearchCount = {
      total_matching: 1,
      facets: { by_source: [], by_year: [], by_person: [], by_folder: [] },
    };
    const vecHit: StoreVectorHit = {
      item_id: 'i1',
      chunk_id: 'c1',
      score: 0.9,
      start_char: 0,
      end_char: 10,
      heading: 'Intro',
      tier: LEVEL_PRIVATE,
      content_withheld: false,
      snippet: 'Budget 2026',
    };

    expect(titleQuery.limit).toBe(20);
    expect(titleRes.hits).toHaveLength(1);
    expect(countQuery.query).toBe('budget');
    expect(countRes.total_matching).toBe(1);
    expect(vecHit.snippet).toBe('Budget 2026');
    expect(STORE_CONTRACT_METHODS).not.toContain('listMatchingItemIds');
    expect(STORE_CONTRACT_METHODS).toContain('searchTitles');
    expect(STORE_CONTRACT_METHODS).toContain('countSearchMatches');
  });
});
