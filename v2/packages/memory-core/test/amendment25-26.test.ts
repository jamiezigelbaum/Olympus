// L0 unit tests for Amendments 25 and 26 contract types, helpers, limits, and exports.
// Runs green under both `bun test` and `node --test`.

import { describe, expect, test } from '../../../testkit.ts';
import type {
  NextPendingWorkOptions,
  QueueDeps,
  Store,
  StoreVectorQuery,
  VerbsDeps,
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
});
