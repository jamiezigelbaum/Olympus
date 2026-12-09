// L0 unit tests for Amendment 30 contracts, ReadScope metadata-only minting, and types.
// Runs green under both `bun test` and `node --test`.

import { describe, expect, test } from '../../../testkit.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_RESERVED_LOCAL,
  LEVEL_SECRET,
  LEVEL_SECURE,
  assertMintedReadScope,
  createElevatedReadScope,
  createMetadataReadScope,
  createPrivateReadScope,
  isMintedReadScope,
  type Item,
  type ReadScope,
  type ScopedItem,
  type Store,
  type StoreChunkWindow,
} from '../src/index.ts';

describe('L0 Amendment 30 contracts', () => {
  test('Commit 1 (parts A & B): ScopedItem.body_chars, Item unchanged, and createMetadataReadScope invariants', () => {
    type ScopedHasBodyChars = ScopedItem['body_chars'] extends number ? true : never;
    type ItemNoBodyChars = 'body_chars' extends keyof Item ? never : true;
    type ScopeHasMetadataOnly = ReadScope['metadataOnly'] extends true | undefined ? true : never;
    const checks: readonly [ScopedHasBodyChars, ItemNoBodyChars, ScopeHasMetadataOnly] = [
      true,
      true,
      true,
    ];
    expect(checks.every(Boolean)).toBe(true);

    const meta = createMetadataReadScope('gate-approval-check');
    expect(meta.maxLevel).toBe(LEVEL_PRIVATE);
    expect(meta.callerId).toBe('gate-approval-check');
    expect(meta.metadataOnly).toBe(true);
    expect('secureUnits' in meta).toBe(false);
    expect(meta.secureUnits).toBeUndefined();
    expect(Object.isFrozen(meta)).toBe(true);
    expect(isMintedReadScope(meta)).toBe(true);
    expect(() => assertMintedReadScope(meta)).not.toThrow();

    expect(() => createMetadataReadScope('')).toThrow(/callerId/i);
    expect(() => createMetadataReadScope('   ')).toThrow(/callerId/i);

    const priv = createPrivateReadScope('surface-priv');
    expect('metadataOnly' in priv).toBe(false);
    expect(priv.metadataOnly).toBeUndefined();

    const sec = createElevatedReadScope({
      maxLevel: LEVEL_SECURE,
      callerId: 'gate-sec',
      reason: 'elevated check',
    });
    expect('metadataOnly' in sec).toBe(false);
    expect(sec.metadataOnly).toBeUndefined();

    // Elevated minting refuses metadataOnly with any level or with secureUnits.
    for (const level of [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_RESERVED_LOCAL, LEVEL_SECRET]) {
      expect(() =>
        createElevatedReadScope({
          maxLevel: level as never,
          callerId: 'bad-meta',
          reason: 'cannot combine metadataOnly with elevated minting',
          metadataOnly: true,
        } as never),
      ).toThrow();
    }
    expect(() =>
      createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'bad-meta-units',
        reason: 'cannot combine metadataOnly with secureUnits',
        secureUnits: new Set(['item:1']),
        metadataOnly: true,
      } as never),
    ).toThrow();

    // Hand-made and spread scopes with metadataOnly are rejected as unminted.
    const forgedScopes: readonly ReadScope[] = [
      {
        maxLevel: LEVEL_PRIVATE,
        callerId: 'forged-plain-meta',
        metadataOnly: true,
      } as unknown as ReadScope,
      {
        maxLevel: LEVEL_SECURE,
        callerId: 'forged-sec-meta',
        reason: 'forged',
        metadataOnly: true,
      } as unknown as ReadScope,
      {
        maxLevel: LEVEL_PRIVATE,
        callerId: 'forged-units-meta',
        metadataOnly: true,
        secureUnits: new Set(['item:1']),
      } as unknown as ReadScope,
      { ...meta } as ReadScope,
      { ...priv, metadataOnly: true } as ReadScope,
      { ...sec, metadataOnly: true } as ReadScope,
    ];
    for (const forged of forgedScopes) {
      expect(isMintedReadScope(forged)).toBe(false);
      expect(() => assertMintedReadScope(forged)).toThrow('Unminted');
    }
  });

  test('Commit 2 (part C): StoreChunkWindow, bounded getChunksForItem, and perItem on getReplyEdges', () => {
    const winFull: StoreChunkWindow = { from_char: 100, to_char: 300, limit: 20 };
    const winMin: StoreChunkWindow = { limit: 10 };
    expect(winFull.limit).toBe(20);
    expect(winMin.from_char).toBeUndefined();
    expect(winMin.to_char).toBeUndefined();

    type ChunksParams = Parameters<Store['getChunksForItem']>;
    type ChunksWindowOk = ChunksParams extends [ReadScope, string, StoreChunkWindow] ? true : never;
    type EdgesParams = Parameters<Store['getReplyEdges']>;
    type EdgesPerItemOk = EdgesParams extends [ReadScope, readonly string[], number] ? true : never;
    const checks: readonly [ChunksWindowOk, EdgesPerItemOk] = [true, true];
    expect(checks.every(Boolean)).toBe(true);
  });
});
