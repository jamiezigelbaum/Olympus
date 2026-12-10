import { expect } from '../../../testkit.ts';
import type { LimitName } from '../src/limits.ts';

export async function expectLimitRefusal(
  call: () => Promise<unknown>,
  allowedLimitNames: readonly LimitName[],
  sqlLog: string[],
  label: string,
): Promise<void> {
  sqlLog.length = 0;
  let threw = false;
  let thrown: unknown;
  try {
    await call();
  } catch (err) {
    threw = true;
    thrown = err;
  }
  if (!threw) {
    throw new Error(`Expected RangeError for ${label}, but call resolved`);
  }
  if (!(thrown instanceof RangeError)) {
    throw new Error(
      `Expected RangeError for ${label}, got ${thrown instanceof Error ? thrown.constructor.name : typeof thrown}: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
    );
  }
  const matched = allowedLimitNames.some((name) => thrown.message.includes(name));
  if (!matched) {
    throw new Error(
      `Expected RangeError message for ${label} to name one of [${allowedLimitNames.join(', ')}], got: ${thrown.message}`,
    );
  }
  expect(sqlLog).toEqual([]);
}
