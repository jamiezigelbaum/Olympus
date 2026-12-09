// Pure path builders for per-account directories, item originals (L0 Amendment 18) and the
// media cache (L0 Amendment 32). No file-system access. These functions are the only place the
// layout of an account's folder and of the media cache is written; no lane joins these path
// segments itself.

import { join } from 'node:path';

const SAFE_ID_RE = /^[A-Za-z0-9_-]+$/;
/** A chunk's `media_sha256`: exactly 64 lowercase hex characters (L0 Amendment 32). */
export const MEDIA_SHA256_RE = /^[0-9a-f]{64}$/;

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

/**
 * `<dataDir>/media-cache/<sha256>.jpg` (plan 11.5, L0 Amendment 32). The store fills a chunk's
 * `media_path` from this name and its journal settle removes this file and nothing else.
 */
export function mediaCachePath(dataDir: string, sha256: string): string {
  if (!MEDIA_SHA256_RE.test(sha256)) {
    throw new RangeError('Invalid media_sha256: expected exactly 64 lowercase hex characters');
  }
  return join(dataDir, 'media-cache', `${sha256}.jpg`);
}
