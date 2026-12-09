// Sole ReadScope minter above level 0 (CI rule 3, freeze review D, Amendments 11, 24 & 30).

import {
  createElevatedReadScope,
  createMetadataReadScope,
  createPrivateReadScope,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  type ReadonlySecureUnits,
  type ReadScope,
} from '@olympus/memory-core';

export type GateScopeLevel = typeof LEVEL_PRIVATE | typeof LEVEL_SECURE;

export const mintMetadataScope = (callerId: string): ReadScope => createMetadataReadScope(callerId);

/** Single call site for `createElevatedReadScope` across the entire codebase. */
function mintElevated(
  callerId: string,
  reason: string,
  secureUnits?: ReadonlySecureUnits,
): ReadScope {
  return createElevatedReadScope({
    maxLevel: LEVEL_SECURE,
    callerId,
    reason,
    ...(secureUnits !== undefined ? { secureUnits } : {}),
  });
}

export const mintBackgroundScope = (): ReadScope =>
  mintElevated('engine:background', 'engine background queue and judge');

export function mintCallerScope(
  callerId: string,
  level: GateScopeLevel,
  reason?: string,
  secureUnits?: ReadonlySecureUnits,
): ReadScope {
  if (level === LEVEL_PRIVATE) return createPrivateReadScope(callerId);
  if (level === LEVEL_SECURE) {
    return mintElevated(
      callerId,
      reason && reason.trim().length > 0 ? reason : 'authorized secure read',
      secureUnits,
    );
  }
  throw new Error(`Refused to mint ReadScope for unsupported level: ${String(level)}`);
}
