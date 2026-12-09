// Runtime test seam: the ONLY file under v2/ that imports a test runner.
// Runs under both `bun test` and `node --test` (Node 26 type stripping).
// Milestone 0 tests 1a/1b decide Bun or Node; the lock deletes one branch here.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

type HookFn = () => void | Promise<void>;
type TestFn = () => void | Promise<void>;
type SuiteFn = () => void;

// `timeoutMs` (Amendment 56): a test's or hook's own limit in milliseconds, handed to the runner;
// absent, the runner's default stands. Audit rule 14: above the default only where the time is the
// work itself (a compile, a child process, a generated matrix), with a comment naming it.
interface RunnerAdapter {
  describe: (name: string, fn: SuiteFn) => void;
  test: (name: string, fn: TestFn, timeoutMs?: number) => void;
  beforeAll: (fn: HookFn, timeoutMs?: number) => void;
  afterAll: (fn: HookFn, timeoutMs?: number) => void;
  beforeEach: (fn: HookFn, timeoutMs?: number) => void;
  afterEach: (fn: HookFn, timeoutMs?: number) => void;
}

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

export const runtime: 'bun' | 'node' = isBun ? 'bun' : 'node';

// Milestone 0 locked Bun to v2/.bun-version (lead 9 Dec 13:13Z): the repository refuses any other
// Bun itself, so no shell's search path decides which one runs the tests.
if (isBun) {
  const pinned = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '.bun-version'),
    'utf8',
  ).trim();
  const running = (globalThis as unknown as { Bun: { version: string } }).Bun.version;
  if (running !== pinned) {
    throw new Error(`v2 tests need Bun ${pinned} (v2/.bun-version); this is Bun ${running}.`);
  }
}

async function loadRunner(): Promise<RunnerAdapter> {
  if (isBun) {
    // Branch A: Bun test runner
    const specifier = 'bun:test';
    const bunTest = (await import(specifier)) as {
      describe: (name: string, fn: SuiteFn) => void;
      test: (name: string, fn: TestFn, timeoutMs?: number) => void;
      beforeAll: (fn: HookFn, timeoutMs?: number) => void;
      afterAll: (fn: HookFn, timeoutMs?: number) => void;
      beforeEach: (fn: HookFn, timeoutMs?: number) => void;
      afterEach: (fn: HookFn, timeoutMs?: number) => void;
    };
    return {
      describe: (name, fn) => bunTest.describe(name, fn),
      test: (name, fn, timeoutMs) => bunTest.test(name, () => fn(), timeoutMs),
      beforeAll: (fn, timeoutMs) => bunTest.beforeAll(() => fn(), timeoutMs),
      afterAll: (fn, timeoutMs) => bunTest.afterAll(() => fn(), timeoutMs),
      beforeEach: (fn, timeoutMs) => bunTest.beforeEach(() => fn(), timeoutMs),
      afterEach: (fn, timeoutMs) => bunTest.afterEach(() => fn(), timeoutMs),
    };
  }

  // Branch B: Node built-in test runner
  const nodeTest = await import('node:test');
  return {
    describe: (name, fn) => {
      void nodeTest.describe(name, fn);
    },
    test: (name, fn) => {
      void nodeTest.test(name, async () => {
        await fn();
      });
    },
    beforeAll: (fn) => {
      nodeTest.before(async () => {
        await fn();
      });
    },
    afterAll: (fn) => {
      nodeTest.after(async () => {
        await fn();
      });
    },
    beforeEach: (fn) => {
      nodeTest.beforeEach(async () => {
        await fn();
      });
    },
    afterEach: (fn) => {
      nodeTest.afterEach(async () => {
        await fn();
      });
    },
  };
}

const runner = await loadRunner();

export const describe = runner.describe;
export const test = runner.test;
export const it = runner.test;
export const beforeAll = runner.beforeAll;
export const afterAll = runner.afterAll;
export const beforeEach = runner.beforeEach;
export const afterEach = runner.afterEach;

function matchesExpectedError(err: unknown, expected?: string | RegExp): boolean {
  if (expected === undefined) return true;
  const message = err instanceof Error ? err.message : String(err);
  if (typeof expected === 'string') return message.includes(expected);
  return expected.test(message);
}

export interface SyncMatchers<T> {
  toBe(expected: T): void;
  toEqual(expected: unknown): void;
  toBeTruthy(): void;
  toBeFalsy(): void;
  toBeDefined(): void;
  toBeUndefined(): void;
  toBeNull(): void;
  toContain(expected: unknown): void;
  toHaveLength(expected: number): void;
  toMatch(pattern: string | RegExp): void;
  toBeGreaterThan(expected: number): void;
  toBeGreaterThanOrEqual(expected: number): void;
  toBeLessThan(expected: number): void;
  toBeLessThanOrEqual(expected: number): void;
  toBeCloseTo(expected: number, precision?: number): void;
  toThrow(expected?: string | RegExp): void;
}

export interface AsyncMatchers<T> {
  toBe(expected: Awaited<T>): Promise<void>;
  toEqual(expected: unknown): Promise<void>;
  toThrow(expected?: string | RegExp): Promise<void>;
}

export interface ExpectChain<T> extends SyncMatchers<T> {
  readonly not: SyncMatchers<T>;
  readonly rejects: Pick<AsyncMatchers<T>, 'toThrow'>;
  readonly resolves: Pick<AsyncMatchers<T>, 'toBe' | 'toEqual'>;
}

function makeMatchers<T>(actual: T, negated: boolean): SyncMatchers<T> {
  const check = (cond: boolean, message: string): void => {
    const ok = negated ? !cond : cond;
    if (!ok) {
      assert.fail(negated ? `Expected NOT: ${message}` : message);
    }
  };

  return {
    toBe(expected: T): void {
      if (!negated) {
        assert.strictEqual(actual, expected);
      } else {
        assert.notStrictEqual(actual, expected);
      }
    },
    toEqual(expected: unknown): void {
      if (!negated) {
        assert.deepStrictEqual(actual, expected);
      } else {
        assert.notDeepStrictEqual(actual, expected);
      }
    },
    toBeTruthy(): void {
      check(Boolean(actual), `Expected ${String(actual)} to be truthy`);
    },
    toBeFalsy(): void {
      check(!actual, `Expected ${String(actual)} to be falsy`);
    },
    toBeDefined(): void {
      check(actual !== undefined, 'Expected value to be defined');
    },
    toBeUndefined(): void {
      check(actual === undefined, `Expected ${String(actual)} to be undefined`);
    },
    toBeNull(): void {
      check(actual === null, `Expected ${String(actual)} to be null`);
    },
    toContain(expected: unknown): void {
      let found = false;
      if (typeof actual === 'string' && typeof expected === 'string') {
        found = actual.includes(expected);
      } else if (Array.isArray(actual)) {
        found = actual.includes(expected);
      } else if (actual instanceof Set) {
        found = actual.has(expected);
      } else {
        assert.fail(`toContain expects string, array, or Set; got ${typeof actual}`);
      }
      check(found, `Expected ${JSON.stringify(actual)} to contain ${JSON.stringify(expected)}`);
    },
    toHaveLength(expected: number): void {
      const length = (actual as { length?: unknown } | null | undefined)?.length;
      check(
        typeof length === 'number' && length === expected,
        `Expected length ${String(length)} to be ${expected}`,
      );
    },
    toMatch(pattern: string | RegExp): void {
      const str = String(actual);
      const matched = typeof pattern === 'string' ? str.includes(pattern) : pattern.test(str);
      check(matched, `Expected ${JSON.stringify(str)} to match ${String(pattern)}`);
    },
    toBeGreaterThan(expected: number): void {
      check(
        typeof actual === 'number' && actual > expected,
        `Expected ${String(actual)} > ${expected}`,
      );
    },
    toBeGreaterThanOrEqual(expected: number): void {
      check(
        typeof actual === 'number' && actual >= expected,
        `Expected ${String(actual)} >= ${expected}`,
      );
    },
    toBeLessThan(expected: number): void {
      check(
        typeof actual === 'number' && actual < expected,
        `Expected ${String(actual)} < ${expected}`,
      );
    },
    toBeLessThanOrEqual(expected: number): void {
      check(
        typeof actual === 'number' && actual <= expected,
        `Expected ${String(actual)} <= ${expected}`,
      );
    },
    toBeCloseTo(expected: number, precision = 2): void {
      const tolerance = Math.pow(10, -precision) / 2;
      check(
        typeof actual === 'number' && Math.abs(actual - expected) < tolerance,
        `Expected ${String(actual)} to be close to ${expected} (precision ${precision})`,
      );
    },
    toThrow(expected?: string | RegExp): void {
      if (typeof actual !== 'function') {
        assert.fail('toThrow expects a function');
      }
      let threw = false;
      let thrown: unknown;
      try {
        (actual as () => unknown)();
      } catch (err) {
        threw = true;
        thrown = err;
      }
      if (negated) {
        if (threw) {
          assert.fail(`Expected function not to throw, but threw ${String(thrown)}`);
        }
        return;
      }
      if (!threw) {
        assert.fail('Expected function to throw, but it did not');
      }
      if (!matchesExpectedError(thrown, expected)) {
        assert.fail(
          `Expected error matching ${String(expected)}, got ${thrown instanceof Error ? thrown.message : String(thrown)}`,
        );
      }
    },
  };
}

export function expect<T>(actual: T): ExpectChain<T> {
  const base = makeMatchers(actual, false);
  const not = makeMatchers(actual, true);
  return {
    ...base,
    not,
    rejects: {
      async toThrow(expected?: string | RegExp): Promise<void> {
        let threw = false;
        let thrown: unknown;
        try {
          await actual;
        } catch (err) {
          threw = true;
          thrown = err;
        }
        if (!threw) {
          assert.fail('Expected promise to reject, but it resolved');
        }
        if (!matchesExpectedError(thrown, expected)) {
          assert.fail(
            `Expected rejection matching ${String(expected)}, got ${thrown instanceof Error ? thrown.message : String(thrown)}`,
          );
        }
      },
    },
    resolves: {
      async toBe(expected: Awaited<T>): Promise<void> {
        const value = await actual;
        assert.strictEqual(value, expected);
      },
      async toEqual(expected: unknown): Promise<void> {
        const value = await actual;
        assert.deepStrictEqual(value, expected);
      },
    },
  };
}

export interface TempDirHandle {
  readonly dir: string;
  cleanup(): Promise<void>;
}

export async function makeTempDir(prefix = 'olympus-test-'): Promise<TempDirHandle> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  return {
    dir,
    async cleanup(): Promise<void> {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export async function withTempDir<T>(
  prefix: string,
  fn: (dir: string) => T | Promise<T>,
): Promise<T> {
  const handle = await makeTempDir(prefix);
  try {
    return await fn(handle.dir);
  } finally {
    await handle.cleanup();
  }
}

export function fail(message: string): never {
  assert.fail(message);
}
