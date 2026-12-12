// Data lifecycle operations: export all (non-Secret), delete source (with media & credential
// release), delete all, and uninstall (M4, Plan §3.3, R43, R50).

import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  createPrivateReadScope,
  type CredentialStore,
  type DeleteSourceDataResult,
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

export interface ExportAllOptions {
  readonly store: Store;
  readonly outDir: string;
  readonly scope?: ReadScope;
  readonly nowMs?: () => number;
}

export interface ExportAllResult {
  readonly out_dir: string;
  readonly manifest_path: string;
  readonly items_path: string;
  readonly accounts: number;
  readonly folders: number;
  readonly conversations: number;
  readonly items: number;
  readonly rules: number;
  readonly secret_excluded: true;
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

export async function exportAllData(options: ExportAllOptions): Promise<ExportAllResult> {
  if (!options.outDir || !isAbsolute(options.outDir))
    throw new Error('exportAllData requires an absolute outDir');
  const scope = options.scope ?? createPrivateReadScope('lifecycle-export');
  const outDir = resolve(options.outDir);
  mkdirSync(outDir, { recursive: true, mode: DIR_MODE });

  const accounts = await options.store.listAccounts();
  const folders = await drainPages(async (cursor) => {
    const p = await options.store.listFolders(scope, { limit: EXPORT_PAGE_LIMIT, cursor });
    return { rows: p.folders, next: p.next_cursor };
  });
  const conversations = await drainPages(async (cursor) => {
    const p = await options.store.listConversations(scope, { limit: EXPORT_PAGE_LIMIT, cursor });
    return { rows: p.conversations, next: p.next_cursor };
  });
  const rules = await drainPages(async (cursor) => {
    const p = await options.store.listOwnerRules(null, { limit: EXPORT_PAGE_LIMIT, cursor });
    return { rows: p.rules, next: p.next_cursor };
  });
  const items = await drainPages(async (cursor) => {
    const p = await options.store.listItems(scope, {
      limit: EXPORT_PAGE_LIMIT,
      cursor,
      sort: 'newest_saved',
    });
    return { rows: p.items, next: p.next_cursor };
  });

  const manifestPath = join(outDir, 'export.json');
  const itemsPath = join(outDir, 'items.jsonl');
  const manifest = {
    format_version: 1,
    exported_at: (options.nowMs ?? Date.now)(),
    secret_excluded: true,
    note: 'Secret items are excluded from all exports.',
    accounts,
    folders,
    conversations,
    rules,
    item_count: items.length,
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: FILE_MODE });
  chmodSync(manifestPath, FILE_MODE);
  writeFileSync(
    itemsPath,
    items.length > 0 ? `${items.map((i) => JSON.stringify(i)).join('\n')}\n` : '',
    {
      mode: FILE_MODE,
    },
  );
  chmodSync(itemsPath, FILE_MODE);

  return {
    out_dir: outDir,
    manifest_path: manifestPath,
    items_path: itemsPath,
    accounts: accounts.length,
    folders: folders.length,
    conversations: conversations.length,
    items: items.length,
    rules: rules.length,
    secret_excluded: true,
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
