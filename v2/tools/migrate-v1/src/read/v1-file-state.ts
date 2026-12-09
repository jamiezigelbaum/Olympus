// Wall 7: folder sync mode comes from owner/source settings alone; every file's state and
// every reader yield (five reachable rows) is decided by one pure declarative table.

import { LEVEL_SECRET, type ExtractStatus, type Level, type SyncMode } from '@olympus/memory-core';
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

// Derived from v1 src/core/source-ingestion-policy.ts:180-185 (Dropbox /Archive default).
export const V1_SOURCE_DEFAULT_FOLDER_MODES = Object.freeze([
  Object.freeze({
    v1SourceId: 'dropbox.files',
    v1Provider: 'dropbox',
    rawPrefix: '/Archive',
    normPrefix: '/archive',
    syncMode: 'names_only' as SyncMode,
  }),
]);

const MODE_STRICTNESS: Readonly<Record<SyncMode, number>> = { full: 0, names_only: 1, skip: 2 };
const isPrefixMatch = (target: string, pfx: string): boolean =>
  target === pfx || target.startsWith(`${pfx}/`);
const stricter = (a: SyncMode, b: SyncMode): SyncMode =>
  MODE_STRICTNESS[b] > MODE_STRICTNESS[a] ? b : a;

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
  if (!target?.trim()) return null;
  const srcLower = v1SourceId.toLowerCase();
  const provLower = v1Provider.toLowerCase();
  const norm = normalizeScopePath(target);

  let bestExcl: { key: string; syncMode: SyncMode } | null = null;
  for (const rule of settings.ingestionExclusions) {
    if (
      rule.sources.length &&
      !rule.sources.includes(srcLower) &&
      !rule.providers.includes(provLower)
    )
      continue;
    const key = rule.folderIds.includes(norm)
      ? target.trim()
      : (rule.pathPrefixes.find((p) => isPrefixMatch(norm, p.norm))?.raw ?? null);
    if (key && (!bestExcl || MODE_STRICTNESS[rule.syncMode] > MODE_STRICTNESS[bestExcl.syncMode]))
      bestExcl = { key, syncMode: rule.syncMode };
  }
  if (bestExcl) return { ...bestExcl, place: 'ingestion_exclusions' };

  let bestScope: { len: number; key: string; syncMode: SyncMode } | null = null;
  let bestUnchosen: { key: string; syncMode: SyncMode } | null = null;
  for (const sel of settings.fileSourceScopes) {
    if (sel.sourceId !== null && sel.sourceId !== srcLower && sel.provider !== provLower) continue;
    if (!isPrefixMatch(norm, sel.normKey)) continue;
    if (sel.fromUnchosenCopy) {
      if (!bestUnchosen || MODE_STRICTNESS[sel.syncMode] > MODE_STRICTNESS[bestUnchosen.syncMode])
        bestUnchosen = { key: sel.rawKey, syncMode: sel.syncMode };
    } else if (!bestScope || sel.normKey.length > bestScope.len) {
      bestScope = { len: sel.normKey.length, key: sel.rawKey, syncMode: sel.syncMode };
    } else if (sel.normKey.length === bestScope.len) {
      bestScope.syncMode = stricter(bestScope.syncMode, sel.syncMode);
    }
  }
  if (bestScope || bestUnchosen) {
    const win =
      bestUnchosen &&
      (!bestScope || MODE_STRICTNESS[bestUnchosen.syncMode] > MODE_STRICTNESS[bestScope.syncMode])
        ? bestUnchosen
        : bestScope!;
    return { key: win.key, syncMode: win.syncMode, place: 'file_source_scopes' };
  }
  for (const def of V1_SOURCE_DEFAULT_FOLDER_MODES) {
    if (
      (def.v1SourceId === srcLower || def.v1Provider === provLower) &&
      isPrefixMatch(norm, def.normPrefix)
    )
      return { key: def.rawPrefix, syncMode: def.syncMode, place: 'source_default' };
  }
  return null;
}

export const resolveV1FolderMode = (
  settings: V1FolderModeSettings,
  v1SourceId: string,
  v1Provider: string,
  folderKey: string,
): SyncMode | null =>
  resolveV1FolderModeMatch(settings, v1SourceId, v1Provider, folderKey)?.syncMode ?? null;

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
  count: number;
}

const FILE_STATE_SPECS = [
  ['names_only_with_text_and_failure', true, true, true, null, false, 'skipped', false],
  ['names_only_with_text', true, true, false, null, false, 'skipped', false],
  ['names_only_with_failure', true, false, true, null, false, 'skipped', false],
  ['names_only_no_text', true, false, false, null, false, 'skipped', false],
  ['text_and_failed_extract', false, true, true, null, false, 'failed', true],
  ['failed_extract_no_text', false, false, true, null, false, 'failed', true],
  ['ready_with_text', false, true, false, null, true, 'ready', false],
  ['unread_no_text', false, false, false, true, false, 'skipped', false],
  ['empty_no_text', false, false, false, false, false, 'skipped', false],
] as const;

/** Complete, mutually exclusive decision table for every live file item (Wall 7). */
export const V1_FILE_STATE_TABLE: readonly V1FileStateRow[] = Object.freeze(
  FILE_STATE_SPECS.map(
    ([
      id,
      underNamesOnly,
      hasText,
      hasFailedExtract,
      neverRead,
      keepText,
      extractStatus,
      keepError,
    ]) =>
      Object.freeze({
        id,
        underNamesOnly,
        hasText,
        hasFailedExtract,
        neverRead,
        keepText,
        extractStatus,
        keepError,
      }),
  ),
);

export function resolveV1FileState(input: V1FileStateInput): V1FileStateRow {
  const row = V1_FILE_STATE_TABLE.find(
    (r) =>
      r.underNamesOnly === input.underNamesOnly &&
      r.hasText === input.hasText &&
      r.hasFailedExtract === input.hasFailedExtract &&
      (r.neverRead === null || r.neverRead === input.neverRead),
  );
  if (!row) throw new Error('v1_file_state_unreachable: file state table is incomplete');
  return row;
}

export const makeEmptyFileStateCounts = () =>
  Object.fromEntries(V1_FILE_STATE_TABLE.map((r) => [r.id, { count: 0 }])) as Record<
    V1FileStateId,
    V1FileStateCount
  >;

export type V1YieldKind =
  | 'secret_location_only'
  | 'secret_live_store_item'
  | 'secret_deleted_store_item'
  | 'deleted_store_item'
  | 'live_store_item';
export type V1YieldLevelRule = 'secret' | 'resolved';
export type V1FileYieldCountKey = 'secret_location_only' | 'secret_live' | 'deleted' | 'live';

export interface V1YieldRow {
  readonly kind: V1YieldKind;
  readonly hasStoreRow: boolean;
  readonly isSecret: boolean;
  readonly isDeleted: boolean;
  readonly listedIn: 'secret_locations' | 'store';
  readonly yields: 'secret_tombstone' | 'deleted_item' | 'live_item';
  readonly levelRule: V1YieldLevelRule;
  readonly secretTombstone: boolean;
  readonly carryFileStateId: boolean;
  readonly carryText: boolean;
  readonly carryChunks: boolean;
  readonly carryExtractError: boolean;
  readonly carryRejudge: boolean;
  readonly ids: readonly string[];
  readonly count: V1FileYieldCountKey;
}

const FILE_IDS = Object.freeze(['external_id', 'part', 'account_external_id', 'file_state_id']);
const BASE_IDS = Object.freeze(['external_id', 'part', 'account_external_id']);

const YIELD_SPECS = [
  ['secret_location_only', 0, 1, 0, 'secret_tombstone', 0, 0, 'secret_location_only'],
  ['secret_live_store_item', 1, 1, 0, 'secret_tombstone', 1, 0, 'secret_live'],
  ['secret_deleted_store_item', 1, 1, 1, 'secret_tombstone', 0, 0, 'deleted'],
  ['deleted_store_item', 1, 0, 1, 'deleted_item', 0, 0, 'deleted'],
  ['live_store_item', 1, 0, 0, 'live_item', 1, 1, 'live'],
] as const;

/** Sole yield table: one row per reachable input, declaring every yielded field and count bucket. */
export const V1_YIELD_TABLE: readonly V1YieldRow[] = Object.freeze(
  YIELD_SPECS.map(([kind, st, sec, del, yields, fs, content, count]) =>
    Object.freeze({
      kind,
      hasStoreRow: st === 1,
      isSecret: sec === 1,
      isDeleted: del === 1,
      listedIn: st === 1 ? 'store' : 'secret_locations',
      yields,
      levelRule: sec === 1 ? 'secret' : 'resolved',
      secretTombstone: yields === 'secret_tombstone',
      carryFileStateId: fs === 1,
      carryText: content === 1,
      carryChunks: content === 1,
      carryExtractError: content === 1,
      carryRejudge: content === 1,
      ids: fs === 1 ? FILE_IDS : BASE_IDS,
      count,
    }),
  ),
);

export const resolveV1YieldLevel = (rule: V1YieldLevelRule, resolved: Level): Level =>
  rule === 'secret' ? LEVEL_SECRET : resolved;

export function resolveV1YieldRow(i: {
  readonly hasStoreRow: boolean;
  readonly isDeleted: boolean;
  readonly isSecret: boolean;
}): V1YieldRow {
  const row = V1_YIELD_TABLE.find(
    (r) =>
      r.hasStoreRow === i.hasStoreRow && r.isSecret === i.isSecret && r.isDeleted === i.isDeleted,
  );
  if (!row)
    throw new Error(
      `v1_yield_unreachable: hasStoreRow=${String(i.hasStoreRow)} isSecret=${String(i.isSecret)} isDeleted=${String(i.isDeleted)}`,
    );
  return row;
}

export const makeEmptyFileYieldCounts = (): Record<V1FileYieldCountKey, number> => ({
  secret_location_only: 0,
  secret_live: 0,
  deleted: 0,
  live: 0,
});
