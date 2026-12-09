// Wall 7: folder sync mode comes from owner/source settings alone, and every file's state is
// decided by one pure table over its settings match, text, ledger, and copy-keyed extraction row.

import type { ExtractStatus, SyncMode } from '@olympus/memory-core';
import { normalizeScopePath, type V1FolderModeSettings } from './v1-settings.ts';

export type V1FolderModePlaceId = 'ingestion_exclusions' | 'file_source_scopes' | 'source_default';

export interface V1FolderModePlaceSpec {
  readonly id: V1FolderModePlaceId;
  readonly location: string;
}

/** Declarative table of every place that can set a folder's sync mode (no item record enters). */
export const V1_FOLDER_MODE_PLACES: readonly V1FolderModePlaceSpec[] = Object.freeze([
  Object.freeze({ id: 'ingestion_exclusions', location: 'sources/ingestion-exclusions.json' }),
  Object.freeze({ id: 'file_source_scopes', location: 'file-source-scopes.json' }),
  Object.freeze({ id: 'source_default', location: 'source default policy (Dropbox /Archive)' }),
]);

interface SourceDefaultFolderMode {
  readonly v1SourceId: string;
  readonly v1Provider: string;
  readonly rawPrefix: string;
  readonly normPrefix: string;
  readonly syncMode: SyncMode;
}

// Derived from v1 src/core/source-ingestion-policy.ts:180-185 (Dropbox /Archive default).
export const V1_SOURCE_DEFAULT_FOLDER_MODES: readonly SourceDefaultFolderMode[] = Object.freeze([
  Object.freeze({
    v1SourceId: 'dropbox.files',
    v1Provider: 'dropbox',
    rawPrefix: '/Archive',
    normPrefix: '/archive',
    syncMode: 'names_only' as SyncMode,
  }),
]);

const MODE_STRICTNESS: Readonly<Record<SyncMode, number>> = {
  full: 0,
  names_only: 1,
  skip: 2,
};

function isPrefixMatch(normTarget: string, normPrefix: string): boolean {
  return normTarget === normPrefix || normTarget.startsWith(`${normPrefix}/`);
}

function stricterMode(a: SyncMode | null, b: SyncMode): SyncMode {
  if (!a) return b;
  return MODE_STRICTNESS[b] > MODE_STRICTNESS[a] ? b : a;
}

export interface V1FolderModeMatch {
  readonly key: string;
  readonly syncMode: SyncMode;
  readonly place: V1FolderModePlaceId;
}

/** Resolves a folder or path's sync mode strictly from owner and source settings (never items). */
export function resolveV1FolderModeMatch(
  settings: V1FolderModeSettings,
  v1SourceId: string,
  v1Provider: string,
  target: string | null,
): V1FolderModeMatch | null {
  if (!target || !target.trim()) return null;
  const srcLower = v1SourceId.toLowerCase();
  const provLower = v1Provider.toLowerCase();
  const norm = normalizeScopePath(target);

  // 1. Ingestion exclusions (strictest matching rule wins, independent of file order).
  let bestExcl: { key: string; syncMode: SyncMode } | null = null;
  for (const rule of settings.ingestionExclusions) {
    if (
      rule.sources.length > 0 &&
      !rule.sources.includes(srcLower) &&
      !rule.providers.includes(provLower)
    ) {
      continue;
    }
    let matchedKey: string | null = null;
    if (rule.folderIds.includes(norm)) {
      matchedKey = target.trim();
    } else {
      for (const pfx of rule.pathPrefixes) {
        if (isPrefixMatch(norm, pfx.norm)) {
          matchedKey = pfx.raw;
          break;
        }
      }
    }
    if (!matchedKey) continue;
    if (!bestExcl || MODE_STRICTNESS[rule.syncMode] > MODE_STRICTNESS[bestExcl.syncMode]) {
      bestExcl = { key: matchedKey, syncMode: rule.syncMode };
    }
  }
  if (bestExcl) {
    return { key: bestExcl.key, syncMode: bestExcl.syncMode, place: 'ingestion_exclusions' };
  }

  // 2. File source scopes (longest prefix wins within chosen copy; unchosen copies only protect).
  let bestScope: { len: number; key: string; syncMode: SyncMode } | null = null;
  let bestUnchosen: { key: string; syncMode: SyncMode } | null = null;
  for (const sel of settings.fileSourceScopes) {
    if (sel.sourceId !== null && sel.sourceId !== srcLower && sel.provider !== provLower) continue;
    if (!isPrefixMatch(norm, sel.normKey)) continue;
    if (sel.fromUnchosenCopy) {
      if (!bestUnchosen || MODE_STRICTNESS[sel.syncMode] > MODE_STRICTNESS[bestUnchosen.syncMode]) {
        bestUnchosen = { key: sel.rawKey, syncMode: sel.syncMode };
      }
      continue;
    }
    if (!bestScope || sel.normKey.length > bestScope.len) {
      bestScope = { len: sel.normKey.length, key: sel.rawKey, syncMode: sel.syncMode };
    } else if (sel.normKey.length === bestScope.len) {
      bestScope = {
        len: bestScope.len,
        key: bestScope.key,
        syncMode: stricterMode(bestScope.syncMode, sel.syncMode),
      };
    }
  }
  if (bestScope || bestUnchosen) {
    const winner =
      bestUnchosen &&
      (!bestScope || MODE_STRICTNESS[bestUnchosen.syncMode] > MODE_STRICTNESS[bestScope.syncMode])
        ? bestUnchosen
        : bestScope!;
    return { key: winner.key, syncMode: winner.syncMode, place: 'file_source_scopes' };
  }

  // 3. Source default folder policy (e.g. Dropbox /Archive -> names_only).
  for (const def of V1_SOURCE_DEFAULT_FOLDER_MODES) {
    if (def.v1SourceId !== srcLower && def.v1Provider !== provLower) continue;
    if (isPrefixMatch(norm, def.normPrefix)) {
      return { key: def.rawPrefix, syncMode: def.syncMode, place: 'source_default' };
    }
  }

  return null;
}

export function resolveV1FolderMode(
  settings: V1FolderModeSettings,
  v1SourceId: string,
  v1Provider: string,
  folderKey: string,
): SyncMode | null {
  return resolveV1FolderModeMatch(settings, v1SourceId, v1Provider, folderKey)?.syncMode ?? null;
}

export type V1FileStateId =
  | 'names_only_with_text_and_failure'
  | 'names_only_with_text'
  | 'names_only_with_failure'
  | 'names_only_no_text'
  | 'text_and_failed_extract'
  | 'failed_extract_no_text'
  | 'ready_with_text'
  | 'unread_no_text'
  | 'empty_no_text';

export interface V1FileStateInput {
  readonly underNamesOnly: boolean;
  readonly hasText: boolean;
  readonly hasFailedExtract: boolean;
  readonly neverRead: boolean;
}

export interface V1FileStateRow {
  readonly id: V1FileStateId;
  readonly underNamesOnly: boolean;
  readonly hasText: boolean;
  readonly hasFailedExtract: boolean;
  readonly neverRead: boolean | null;
  readonly keepText: boolean;
  readonly extractStatus: ExtractStatus;
  readonly keepError: boolean;
}

export interface V1FileStateCount {
  readonly ids: string[];
  count: number;
}

/** Complete, mutually exclusive decision table for every live non-secret file item (Wall 7). */
export const V1_FILE_STATE_TABLE: readonly V1FileStateRow[] = Object.freeze([
  Object.freeze({
    id: 'names_only_with_text_and_failure',
    underNamesOnly: true,
    hasText: true,
    hasFailedExtract: true,
    neverRead: null,
    keepText: false,
    extractStatus: 'skipped' as ExtractStatus,
    keepError: false,
  }),
  Object.freeze({
    id: 'names_only_with_text',
    underNamesOnly: true,
    hasText: true,
    hasFailedExtract: false,
    neverRead: null,
    keepText: false,
    extractStatus: 'skipped' as ExtractStatus,
    keepError: false,
  }),
  Object.freeze({
    id: 'names_only_with_failure',
    underNamesOnly: true,
    hasText: false,
    hasFailedExtract: true,
    neverRead: null,
    keepText: false,
    extractStatus: 'skipped' as ExtractStatus,
    keepError: false,
  }),
  Object.freeze({
    id: 'names_only_no_text',
    underNamesOnly: true,
    hasText: false,
    hasFailedExtract: false,
    neverRead: null,
    keepText: false,
    extractStatus: 'skipped' as ExtractStatus,
    keepError: false,
  }),
  Object.freeze({
    id: 'text_and_failed_extract',
    underNamesOnly: false,
    hasText: true,
    hasFailedExtract: true,
    neverRead: null,
    keepText: false,
    extractStatus: 'failed' as ExtractStatus,
    keepError: true,
  }),
  Object.freeze({
    id: 'failed_extract_no_text',
    underNamesOnly: false,
    hasText: false,
    hasFailedExtract: true,
    neverRead: null,
    keepText: false,
    extractStatus: 'failed' as ExtractStatus,
    keepError: true,
  }),
  Object.freeze({
    id: 'ready_with_text',
    underNamesOnly: false,
    hasText: true,
    hasFailedExtract: false,
    neverRead: null,
    keepText: true,
    extractStatus: 'ready' as ExtractStatus,
    keepError: false,
  }),
  Object.freeze({
    id: 'unread_no_text',
    underNamesOnly: false,
    hasText: false,
    hasFailedExtract: false,
    neverRead: true,
    keepText: false,
    extractStatus: 'skipped' as ExtractStatus,
    keepError: false,
  }),
  Object.freeze({
    id: 'empty_no_text',
    underNamesOnly: false,
    hasText: false,
    hasFailedExtract: false,
    neverRead: false,
    keepText: false,
    extractStatus: 'skipped' as ExtractStatus,
    keepError: false,
  }),
]);

/** Pure table lookup mapping every file's record tuple to exactly one state row. */
export function resolveV1FileState(input: V1FileStateInput): V1FileStateRow {
  for (const row of V1_FILE_STATE_TABLE) {
    if (
      row.underNamesOnly === input.underNamesOnly &&
      row.hasText === input.hasText &&
      row.hasFailedExtract === input.hasFailedExtract &&
      (row.neverRead === null || row.neverRead === input.neverRead)
    ) {
      return row;
    }
  }
  throw new Error('v1_file_state_unreachable: file state table is incomplete');
}

export function makeEmptyFileStateCounts(): Record<V1FileStateId, V1FileStateCount> {
  const out = {} as Record<V1FileStateId, V1FileStateCount>;
  for (const row of V1_FILE_STATE_TABLE) out[row.id] = { ids: [], count: 0 };
  return out;
}
