// L0 unit tests for limits, levels, ReadScope, connector registry, and testkit dual-runtime support.
// Runs green under both `bun test` and `node --test` via v2/testkit.ts.

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  runtime,
  test,
  withTempDir,
} from '../../../testkit.ts';
import {
  CONNECTOR_REGISTRY,
  DEFAULT_LIMITS,
  LEVELS,
  LEVEL_PRIVATE,
  LEVEL_RESERVED_LOCAL,
  LEVEL_SECRET,
  LEVEL_SECURE,
  LIMITS_MAX_COUNT,
  OWNER_TAP_TO_RAISE_LIMITS,
  assertLimitsCountWithinCap,
  createPrivateReadScope,
  isLevel,
  levelLabel,
  listRegisteredSourceIds,
  loadLimitsFromDataDir,
  mergeLimitsOverrides,
  parseLimitsYaml,
  requiresOwnerTapToRaise,
} from '../src/index.ts';

describe('L0 memory-core contracts, types, and limits', () => {
  let hookCount = 0;

  beforeEach(() => {
    hookCount += 1;
  });

  afterEach(() => {
    expect(hookCount).toBeGreaterThan(0);
  });

  test('runs under a recognized runtime (bun or node)', () => {
    expect(['bun', 'node']).toContain(runtime);
  });

  test('defines numeric privacy levels 0, 10, 20 (reserved), 30', () => {
    expect(LEVELS.Private).toBe(0);
    expect(LEVELS.Secure).toBe(10);
    expect(LEVELS.ReservedLocal).toBe(20);
    expect(LEVELS.Secret).toBe(30);
    expect(isLevel(LEVEL_PRIVATE)).toBe(true);
    expect(isLevel(LEVEL_SECURE)).toBe(true);
    expect(isLevel(LEVEL_RESERVED_LOCAL)).toBe(true);
    expect(isLevel(LEVEL_SECRET)).toBe(true);
    expect(isLevel(5)).toBe(false);
    expect(levelLabel(LEVEL_PRIVATE)).toBe('Private');
    expect(levelLabel(LEVEL_SECURE)).toBe('Secure');
    expect(levelLabel(LEVEL_SECRET)).toBe('Secret');
  });

  test('createPrivateReadScope creates a frozen level-0 scope', () => {
    const scope = createPrivateReadScope('test-surface');
    expect(scope.maxLevel).toBe(0);
    expect(scope.callerId).toBe('test-surface');
    expect(Object.isFrozen(scope)).toBe(true);
    expect(() => createPrivateReadScope('   ')).toThrow('callerId');
  });

  test('limits table has exactly 63 entries within the 75 cap and flags rows 12, 14, 15', () => {
    const count = assertLimitsCountWithinCap(DEFAULT_LIMITS);
    expect(count).toBe(63);
    expect(count).toBeLessThanOrEqual(LIMITS_MAX_COUNT);

    expect(requiresOwnerTapToRaise('PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN')).toBe(true);
    expect(requiresOwnerTapToRaise('PRIVATE_MODEL_ANSWER_FLOW_CHARS')).toBe(true);
    expect(requiresOwnerTapToRaise('PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS')).toBe(true);
    expect(OWNER_TAP_TO_RAISE_LIMITS.size).toBe(3);
    expect(requiresOwnerTapToRaise('LIST_DEFAULT_LIMIT')).toBe(false);

    // Count check fails above 75
    const tooMany: Record<string, number> = {};
    for (let i = 0; i < LIMITS_MAX_COUNT + 1; i += 1) {
      tooMany[`LIMIT_${i}`] = i;
    }
    expect(() => assertLimitsCountWithinCap(tooMany)).toThrow('exceeds cap');
  });

  test('parseLimitsYaml and loadLimitsFromDataDir merge owner overrides and mark changed keys', async () => {
    const parsed = parseLimitsYaml(
      [
        '# Owner overrides',
        'LIST_DEFAULT_LIMIT: 40',
        'PRIVATE_MODEL_ANSWER_FLOW_CHARS: 2000',
      ].join('\n'),
    );
    expect(parsed.values.LIST_DEFAULT_LIMIT).toBe(40);
    expect(parsed.values.PRIVATE_MODEL_ANSWER_FLOW_CHARS).toBe(2000);
    expect(parsed.values.LIST_MAX_LIMIT).toBe(DEFAULT_LIMITS.LIST_MAX_LIMIT);
    expect(parsed.overriddenNames).toEqual([
      'LIST_DEFAULT_LIMIT',
      'PRIVATE_MODEL_ANSWER_FLOW_CHARS',
    ]);
    const entry = parsed.entries.find((e) => e.name === 'PRIVATE_MODEL_ANSWER_FLOW_CHARS');
    expect(entry?.overridden).toBe(true);
    expect(entry?.requiresOwnerTapToRaise).toBe(true);

    await withTempDir('olympus-limits-', async (dir) => {
      // Missing file returns defaults
      const fromEmpty = await loadLimitsFromDataDir(dir);
      expect(fromEmpty.overriddenNames).toHaveLength(0);
      expect(fromEmpty.values.LIST_DEFAULT_LIMIT).toBe(DEFAULT_LIMITS.LIST_DEFAULT_LIMIT);

      // Present limits.yaml overrides defaults
      await writeFile(join(dir, 'limits.yaml'), 'SEARCH_DEFAULT_LIMIT: 30\n', 'utf8');
      const fromFile = await loadLimitsFromDataDir(dir);
      expect(fromFile.values.SEARCH_DEFAULT_LIMIT).toBe(30);
      expect(fromFile.overriddenNames).toEqual(['SEARCH_DEFAULT_LIMIT']);
    });
  });

  test('limits merge rejects unknown names and invalid types', () => {
    expect(() => mergeLimitsOverrides({ NOT_A_REAL_LIMIT: 5 })).toThrow('Unknown limit name');
    expect(() => mergeLimitsOverrides({ LIST_DEFAULT_LIMIT: 'twenty' })).toThrow('Invalid value');
    expect(() => mergeLimitsOverrides({ LIST_DEFAULT_LIMIT: -1 })).toThrow('Invalid value');
    expect(() => mergeLimitsOverrides({ LIST_DEFAULT_LIMIT: 2.5 })).toThrow('Invalid value');
    expect(() => mergeLimitsOverrides(['bad'])).toThrow('mapping');
  });

  test('connector registry starts empty in L0', () => {
    expect(CONNECTOR_REGISTRY).toHaveLength(0);
    expect(listRegisteredSourceIds()).toHaveLength(0);
  });
});
