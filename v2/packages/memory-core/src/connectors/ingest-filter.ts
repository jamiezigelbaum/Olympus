// Shared, source-agnostic ingest noise filter and folder sync_mode precedence.
// Used by commitNormalizedBatch and file/mail connectors to drop machine-generated
// OS/cache/lock/package junk before storing rows or spending download bandwidth.

import type { SyncMode } from '../types.ts';

export type JunkFileReason =
  | 'os_junk'
  | 'lock_file'
  | 'temp_file'
  | 'vcs_dir'
  | 'package_dir'
  | 'cache_dir'
  | 'preview_cache';

const OS_JUNK_BASENAMES: ReadonlySet<string> = new Set([
  '.ds_store',
  'thumbs.db',
  'ehthumbs.db',
  'ehthumbs_vista.db',
  'desktop.ini',
  'icon\r',
  '.localized',
  '.dropbox',
  '.dropbox.attr',
  '.com.apple.timemachine.donotpresent',
]);

const VCS_DIRS: ReadonlySet<string> = new Set(['.git', '.svn', '.hg']);

const PACKAGE_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  'bower_components',
  'jspm_packages',
]);

const CACHE_DIRS: ReadonlySet<string> = new Set([
  '.cache',
  '.next',
  '.nuxt',
  '.turbo',
  '.parcel-cache',
  '.vite',
  '.svelte-kit',
  '.angular',
  '.sass-cache',
  '.terraform',
  '.trashes',
  '.trash',
  '.spotlight-v100',
  '.fseventsd',
  '$recycle.bin',
  'system volume information',
]);

const TEMP_EXTS: readonly string[] = [
  '.tmp',
  '.temp',
  '.part',
  '.crdownload',
  '.download',
  '.swp',
  '.swo',
  '.bak',
];

const LOCK_SUFFIXES: readonly string[] = ['.lrcat-lock', '.lrcat-wal', '.lrcat-shm'];

function classifyDirSegment(lower: string): JunkFileReason | null {
  if (VCS_DIRS.has(lower)) return 'vcs_dir';
  if (PACKAGE_DIRS.has(lower)) return 'package_dir';
  if (CACHE_DIRS.has(lower)) return 'cache_dir';
  if (lower.endsWith('.lrdata')) return 'preview_cache';
  return null;
}

/** Classifies a basename alone (used for filenames and email attachments). */
export function classifyJunkFilename(filename: string | null | undefined): JunkFileReason | null {
  if (!filename) return null;
  const trimmed = filename.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (OS_JUNK_BASENAMES.has(lower)) return 'os_junk';
  if (lower.startsWith('._') && lower.length > 2) return 'os_junk';
  if (lower.startsWith('~$') && lower.length > 2) return 'lock_file';
  if (lower.startsWith('.~lock.')) return 'lock_file';
  for (const suffix of LOCK_SUFFIXES) {
    if (lower.endsWith(suffix)) return 'lock_file';
  }
  if (lower.endsWith('.lrprev')) return 'preview_cache';
  for (const ext of TEMP_EXTS) {
    if (lower.endsWith(ext) && lower.length > ext.length) return 'temp_file';
  }
  return null;
}

/**
 * Classifies a file or folder path as unambiguous machine-generated junk.
 * Set `isDirectory: true` when checking a folder path so the trailing segment
 * is evaluated as a directory name (e.g. `/Work/app/node_modules`).
 */
export function classifyJunkFilePath(
  pathOrName: string | null | undefined,
  options?: { readonly isDirectory?: boolean },
): JunkFileReason | null {
  if (!pathOrName) return null;
  const normalized = pathOrName.replace(/\\/g, '/');
  const segments = normalized.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) return null;

  const isDir = options?.isDirectory === true;
  const dirCount = isDir ? segments.length : segments.length - 1;
  for (let i = 0; i < dirCount; i += 1) {
    const reason = classifyDirSegment(segments[i]!.trim().toLowerCase());
    if (reason !== null) return reason;
  }
  if (isDir) return null;
  return classifyJunkFilename(segments[segments.length - 1]!);
}

export function isJunkFilePath(
  pathOrName: string | null | undefined,
  options?: { readonly isDirectory?: boolean },
): boolean {
  return classifyJunkFilePath(pathOrName, options) !== null;
}

/**
 * Resolves the effective sync_mode across one or more folders/labels attached to an item.
 * Precedence is conservative (most restrictive explicit mode wins):
 * `skip` > `names_only` > `full` > `null` (unset / default full).
 */
export function resolveEffectiveSyncMode(
  modes: readonly (SyncMode | null | undefined)[],
): SyncMode | null {
  let seenNamesOnly = false;
  let seenFull = false;
  for (const m of modes) {
    if (m === 'skip') return 'skip';
    if (m === 'names_only') seenNamesOnly = true;
    else if (m === 'full') seenFull = true;
  }
  if (seenNamesOnly) return 'names_only';
  return seenFull ? 'full' : null;
}
