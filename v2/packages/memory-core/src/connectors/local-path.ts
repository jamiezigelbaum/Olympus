// Pure relative-path checks for ConnectorLocal and local attachment hand-over (L0 Amendment 17).
// No file-system access; every implementation and test calls these functions.

/**
 * Checks a `ConnectorLocal` relative path (`/`-separated segments).
 * Returns `null` when valid, or a short reason when invalid.
 *
 * - Empty string `""` is the helper's folder itself and is valid for `list` only (`forList === true`).
 * - Leading `/`, `.` or `..` segments, empty segments (including trailing `/` or `//`),
 *   backslashes (`\`), and NUL (`\0`) are always refused.
 */
export function checkLocalRelPath(rel: string, forList: boolean): string | null {
  if (rel.includes('\0')) {
    return 'local path must not contain NUL';
  }
  if (rel.includes('\\')) {
    return 'local path must not contain backslash';
  }
  if (rel.length === 0) {
    return forList ? null : 'empty local path is valid for list only';
  }
  if (rel.startsWith('/')) {
    return 'local path must be relative (leading /)';
  }
  const segments = rel.split('/');
  for (const segment of segments) {
    if (segment.length === 0) {
      return 'local path must not contain an empty segment';
    }
    if (segment === '.') {
      return 'local path must not contain "." segment';
    }
    if (segment === '..') {
      return 'local path must not contain ".." segment';
    }
  }
  return null;
}

/**
 * True when both `rel` and `dir` pass `checkLocalRelPath(..., false)` and `rel`'s segments begin
 * with all of `dir`'s segments and go at least one segment deeper.
 * Compares path segments, never string prefixes (`spoolx/a` is not inside `spool`).
 */
export function localRelInside(rel: string, dir: string): boolean {
  if (checkLocalRelPath(rel, false) !== null) {
    return false;
  }
  if (checkLocalRelPath(dir, false) !== null) {
    return false;
  }
  const relSegments = rel.split('/');
  const dirSegments = dir.split('/');
  if (relSegments.length <= dirSegments.length) {
    return false;
  }
  for (let i = 0; i < dirSegments.length; i += 1) {
    if (relSegments[i] !== dirSegments[i]) {
      return false;
    }
  }
  return true;
}
