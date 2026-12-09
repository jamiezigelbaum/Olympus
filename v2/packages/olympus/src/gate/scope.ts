// Sole ReadScope minter above level 0 (CI rule 3, freeze review D, Amendment 11).

import {
  createElevatedReadScope,
  createPrivateReadScope,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  type ReadScope,
} from '@olympus/memory-core';

export type GateScopeLevel = typeof LEVEL_PRIVATE | typeof LEVEL_SECURE;

export function mintBackgroundScope(): ReadScope {
  return createElevatedReadScope({
    maxLevel: LEVEL_SECURE,
    callerId: 'engine:background',
    reason: 'engine background queue and judge',
  });
}

export function mintCallerScope(
  callerId: string,
  level: GateScopeLevel,
  reason?: string,
): ReadScope {
  if (level === LEVEL_PRIVATE) {
    return createPrivateReadScope(callerId);
  }
  if (level === LEVEL_SECURE) {
    return createElevatedReadScope({
      maxLevel: LEVEL_SECURE,
      callerId,
      reason: reason && reason.trim().length > 0 ? reason : 'authorized secure read',
    });
  }
  throw new Error(`Refused to mint ReadScope for unsupported level: ${String(level)}`);
}
