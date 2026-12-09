// Pure path builders for per-account directories and item originals (L0 Amendment 18).
// No file-system access. These three functions are the only place the layout of an account's
// folder is written; no lane joins these path segments itself.

import { join } from 'node:path';

const SAFE_ID_RE = /^[A-Za-z0-9_-]+$/;

function assertSafeId(label: string, id: string): void {
  if (id.length === 0 || !SAFE_ID_RE.test(id)) {
    throw new RangeError(
      `Invalid ${label}: expected non-empty id holding only letters, digits, "-" and "_"`,
    );
  }
}

/** `<dataDir>/accounts/<accountId>` */
export function accountFolder(dataDir: string, accountId: string): string {
  assertSafeId('accountId', accountId);
  return join(dataDir, 'accounts', accountId);
}

/** `<dataDir>/accounts/<accountId>/helper`: the folder a helper program is given and `ctx.local` reaches. */
export function accountHelperFolder(dataDir: string, accountId: string): string {
  return join(accountFolder(dataDir, accountId), 'helper');
}

/** `<dataDir>/accounts/<accountId>/originals/<itemId>` */
export function accountOriginalPath(dataDir: string, accountId: string, itemId: string): string {
  const base = accountFolder(dataDir, accountId);
  assertSafeId('itemId', itemId);
  return join(base, 'originals', itemId);
}
