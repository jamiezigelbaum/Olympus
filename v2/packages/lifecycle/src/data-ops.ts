// Data lifecycle operations: export all (non-Secret), delete source (with media & credential
// release), delete all, and uninstall (M4, Plan §3.3, R43, R50).

import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  createPrivateReadScope,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  type ConversationParticipant,
  type CredentialStore,
  type DeleteSourceDataResult,
  type ItemFilter,
  type ReadScope,
  type Store,
} from '@olympus/memory-core';
import { holdDataFolder } from './data-folder-hold.ts';

const DIR_MODE = 0o700; // number-ok: owner-only POSIX directory permissions
const FILE_MODE = 0o600; // number-ok: owner-only POSIX file permissions
const EXPORT_PAGE_LIMIT = 100; // number-ok: bounded page size within LIST_MAX_LIMIT
const KNOWN_DATA_FILES = [
  'olympus.db',
  'olympus.db-wal',
  'olympus.db-shm',
  'policy.json',
  'limits.yaml',
  'models.yaml',
  'unlock.json',
  'credentials.enc',
  'credentials.key',
  'diagnostics.jsonl',
] as const;
const KNOWN_DATA_SUBDIRS = [
  'tokens',
  'media-cache',
  'accounts',
  'lifecycle-work',
  'extract-work',
] as const;

export type ExportScopeMode = 'non_secret' | 'private_only';

export interface ExportAllOptions {
  readonly store: Store;
  readonly outDir: string;
  readonly scope?: ReadScope;
  readonly filter?: ItemFilter;
  readonly nowMs?: () => number;
}

export interface ExportAllResult {
  readonly out_dir: string;
  readonly manifest_path: string;
  readonly items_path: string;
  readonly items_sha256: string;
  readonly scope_mode: ExportScopeMode;
  readonly accounts: number;
  readonly folders: number;
  readonly conversations: number;
  readonly items: number;
  readonly private_items: number;
  readonly secure_items: number;
  readonly pending_judge_items: number;
  readonly withheld_secure_items: number;
  readonly rules: number;
  readonly secret_excluded: true;
  readonly filter?: ItemFilter;
}

async function drainPages<T>(
  fetchPage: (
    cursor?: string,
  ) => Promise<{ readonly rows: readonly T[]; readonly next?: string | null }>,
): Promise<T[]> {
  const out: T[] = [];
  for (let cursor: string | undefined; ; ) {
    const page = await fetchPage(cursor);
    out.push(...page.rows);
    if (!page.next) break;
    cursor = page.next;
  }
  return out;
}

function hasFilter(filter: ItemFilter | undefined): filter is ItemFilter {
  return Boolean(filter && Object.values(filter).some((v) => v !== undefined));
}

export async function exportAllData(options: ExportAllOptions): Promise<ExportAllResult> {
  if (!options.outDir || !isAbsolute(options.outDir) || options.outDir.includes('\0'))
    throw new Error('exportAllData requires an absolute outDir');
  const scope = options.scope ?? createPrivateReadScope('lifecycle-export');
  const scopeMode: ExportScopeMode = scope.maxLevel >= LEVEL_SECURE ? 'non_secret' : 'private_only';
  const filter = hasFilter(options.filter) ? options.filter : undefined;
  const outDir = resolve(options.outDir);
  mkdirSync(outDir, { recursive: true, mode: DIR_MODE });

  const allAccounts = await options.store.listAccounts();
  const filterSources =
    filter?.source === undefined
      ? null
      : new Set(Array.isArray(filter.source) ? filter.source : [filter.source]);
  const accounts = allAccounts.filter((a) => {
    if (filter?.account_id && a.id !== filter.account_id) return false;
    if (filterSources && !filterSources.has(a.source)) return false;
    return true;
  });
  const folders = await drainPages(async (cursor) => {
    const p = await options.store.listFolders(scope, {
      ...(filter ? { filter } : {}),
      limit: EXPORT_PAGE_LIMIT,
      cursor,
    });
    return { rows: p.folders, next: p.next_cursor };
  });
  const conversations = await drainPages(async (cursor) => {
    const p = await options.store.listConversations(scope, {
      ...(filter ? { filter } : {}),
      limit: EXPORT_PAGE_LIMIT,
      cursor,
    });
    return { rows: p.conversations, next: p.next_cursor };
  });
  let participants: readonly ConversationParticipant[] | undefined;
  let rosterComplete: boolean | undefined;
  if (filter?.conversation_id && options.store.listParticipants) {
    const collected: ConversationParticipant[] = [];
    for (let cursor: string | undefined; ; ) {
      const p = await options.store.listParticipants(scope, {
        filter: { conversation_id: filter.conversation_id },
        limit: EXPORT_PAGE_LIMIT,
        cursor,
      });
      if (rosterComplete === undefined && p.roster_complete !== undefined) {
        rosterComplete = p.roster_complete;
      }
      collected.push(...p.participants);
      if (!p.next_cursor) break;
      cursor = p.next_cursor;
    }
    participants = collected;
  }
  const rules = await drainPages(async (cursor) => {
    const p = await options.store.listOwnerRules(null, { limit: EXPORT_PAGE_LIMIT, cursor });
    return { rows: p.rules, next: p.next_cursor };
  });

  const manifestPath = join(outDir, 'export.json');
  const itemsPath = join(outDir, 'items.jsonl');
  const sort = filter?.conversation_id ? 'oldest_authored' : 'newest_saved';
  const hasher = createHash('sha256');
  let itemCount = 0;
  let privateItems = 0;
  let secureItems = 0;
  let pendingJudgeItems = 0;
  let withheldSecureItems = 0;

  const fd = openSync(itemsPath, 'w', FILE_MODE);
  try {
    for (let cursor: string | undefined; ; ) {
      const page = await options.store.listItems(scope, {
        ...(filter ? { filter } : {}),
        limit: EXPORT_PAGE_LIMIT,
        cursor,
        sort,
      });
      if (page.items.length > 0) {
        let chunk = '';
        for (const item of page.items) {
          itemCount += 1;
          if (item.tier_source === 'pending') pendingJudgeItems += 1;
          else if (item.tier > LEVEL_PRIVATE) secureItems += 1;
          else privateItems += 1;
          if (item.content_withheld) withheldSecureItems += 1;
          chunk += `${JSON.stringify(item)}\n`;
        }
        const buf = Buffer.from(chunk, 'utf8');
        hasher.update(buf);
        writeSync(fd, buf);
      }
      if (!page.next_cursor) break;
      cursor = page.next_cursor;
    }
  } finally {
    closeSync(fd);
  }
  chmodSync(itemsPath, FILE_MODE);
  const itemsSha256 = hasher.digest('hex');

  const manifest = {
    format_version: 2,
    exported_at: (options.nowMs ?? Date.now)(),
    secret_excluded: true,
    scope_mode: scopeMode,
    ...(filter ? { filter } : {}),
    note:
      scopeMode === 'non_secret'
        ? 'Secret items are excluded from all exports. Private, Secure, and pending-judge items are included with tier and tier_source preserved.'
        : 'Secret items are excluded. Secure and pending-judge item bodies are withheld for this caller.',
    items_sha256: itemsSha256,
    item_count: itemCount,
    private_items: privateItems,
    secure_items: secureItems,
    pending_judge_items: pendingJudgeItems,
    withheld_secure_items: withheldSecureItems,
    accounts,
    folders,
    conversations,
    ...(participants !== undefined ? { participants } : {}),
    ...(rosterComplete !== undefined ? { roster_complete: rosterComplete } : {}),
    rules,
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: FILE_MODE });
  chmodSync(manifestPath, FILE_MODE);

  return {
    out_dir: outDir,
    manifest_path: manifestPath,
    items_path: itemsPath,
    items_sha256: itemsSha256,
    scope_mode: scopeMode,
    accounts: accounts.length,
    folders: folders.length,
    conversations: conversations.length,
    items: itemCount,
    private_items: privateItems,
    secure_items: secureItems,
    pending_judge_items: pendingJudgeItems,
    withheld_secure_items: withheldSecureItems,
    rules: rules.length,
    secret_excluded: true,
    ...(filter ? { filter } : {}),
  };
}

export interface DeleteSourceOptions {
  readonly store: Store;
  readonly source: string;
  readonly accountId?: string;
  readonly removeAccounts?: boolean;
  readonly credentialStore?: CredentialStore;
  readonly clearCredentials?: boolean;
}

export interface DeleteSourceOutcome extends DeleteSourceDataResult {
  readonly credentials_cleared: number;
}

export async function deleteSourceData(options: DeleteSourceOptions): Promise<DeleteSourceOutcome> {
  if (!options.store.deleteSourceData) throw new Error('Store does not support deleteSourceData');
  const result = await options.store.deleteSourceData(options.source, {
    accountId: options.accountId,
    removeAccounts: options.removeAccounts,
  });
  let cleared = 0;
  if (
    options.credentialStore &&
    options.clearCredentials !== false &&
    result.account_ids.length > 0
  ) {
    const prefixes = result.account_ids.map((id) => `${id}.`);
    for (const key of await options.credentialStore.listKeys()) {
      if (prefixes.some((p) => key.startsWith(p))) {
        await options.credentialStore.delete(key);
        cleared += 1;
      }
    }
  }
  return { ...result, credentials_cleared: cleared };
}

function removeRegularTreeOnSameDevice(dirPath: string, rootDev: number, removed: string[]): void {
  for (const name of readdirSync(dirPath).sort()) {
    const child = join(dirPath, name);
    const st = lstatSync(child, { throwIfNoEntry: false });
    if (!st || st.dev !== rootDev || st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      removeRegularTreeOnSameDevice(child, rootDev, removed);
      rmdirSync(child);
      removed.push(child);
    } else if (st.isFile()) {
      unlinkSync(child);
      removed.push(child);
    }
  }
}

export interface DeleteAllOptions {
  readonly dataDir: string;
  readonly confirm: boolean;
}
export interface DeleteAllResult {
  readonly data_dir: string;
  readonly removed_count: number;
  readonly removed: readonly string[];
}

export function deleteAllData(options: DeleteAllOptions): DeleteAllResult {
  if (!options.confirm) throw new Error('deleteAllData requires explicit confirm: true');
  if (!options.dataDir || !isAbsolute(options.dataDir))
    throw new Error('deleteAllData requires an absolute dataDir');
  const dataDir = resolve(options.dataDir);
  const rootStat = lstatSync(dataDir, { throwIfNoEntry: false });
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return { data_dir: dataDir, removed_count: 0, removed: [] };
  }
  holdDataFolder(dataDir);
  const removed: string[] = [];
  for (const file of KNOWN_DATA_FILES) {
    const p = join(dataDir, file);
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (st && st.dev === rootStat.dev && st.isFile() && !st.isSymbolicLink()) {
      unlinkSync(p);
      removed.push(p);
    }
  }
  for (const sub of KNOWN_DATA_SUBDIRS) {
    const p = join(dataDir, sub);
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (st && st.dev === rootStat.dev && st.isDirectory() && !st.isSymbolicLink()) {
      removeRegularTreeOnSameDevice(p, rootStat.dev, removed);
      rmdirSync(p);
      removed.push(p);
    }
  }
  return { data_dir: dataDir, removed_count: removed.length, removed };
}

export function defaultServiceFilePath(
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!homeDir || !isAbsolute(homeDir))
    throw new Error('defaultServiceFilePath requires an absolute homeDir');
  return platform === 'darwin'
    ? join(homeDir, 'Library', 'LaunchAgents', 'ai.olympusplugin.engine.plist')
    : join(homeDir, '.config', 'systemd', 'user', 'olympus.service');
}

export interface UninstallOptions {
  readonly dataDir: string;
  readonly deleteData?: boolean;
  readonly confirm?: boolean;
  readonly homeDir?: string;
  readonly serviceFilePath?: string;
  readonly stopService?: () => Promise<void>;
}
export interface UninstallResult {
  readonly service_file_removed: string | null;
  readonly data_deleted: boolean;
  readonly removed_count: number;
}

export async function uninstallOlympus(options: UninstallOptions): Promise<UninstallResult> {
  if (!options.confirm) throw new Error('uninstallOlympus requires explicit confirm: true');
  if (options.stopService) await options.stopService();
  const svcPath =
    options.serviceFilePath ?? (options.homeDir ? defaultServiceFilePath(options.homeDir) : null);
  let serviceRemoved: string | null = null;
  if (svcPath) {
    const st = lstatSync(svcPath, { throwIfNoEntry: false });
    if (st && st.isFile() && !st.isSymbolicLink()) {
      unlinkSync(svcPath);
      serviceRemoved = svcPath;
    }
  }
  let removedCount = serviceRemoved ? 1 : 0;
  let dataDeleted = false;
  if (options.deleteData) {
    removedCount += deleteAllData({ dataDir: options.dataDir, confirm: true }).removed_count;
    dataDeleted = true;
  }
  return {
    service_file_removed: serviceRemoved,
    data_deleted: dataDeleted,
    removed_count: removedCount,
  };
}
