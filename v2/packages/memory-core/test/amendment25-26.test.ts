// L0 unit tests for Amendments 25 and 26 contract types, helpers, limits, and exports.
// Runs green under both `bun test` and `node --test`.

import { describe, expect, test } from '../../../testkit.ts';
import {
  STRONG_IDENTITY_KINDS,
  isStrongIdentityKind,
  type IdentityKey,
  type JoinPeopleResult,
  type NextPendingWorkOptions,
  type QueueDeps,
  type Store,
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
});
