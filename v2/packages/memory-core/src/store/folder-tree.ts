// Path-aware hierarchical folder tree reader for the Option A drill-down folder picker.
// Handles both parent_folder_id links and v1-migrated path-only folders cleanly,
// computes inherited vs explicit sync_mode, Mixed descendant badges, subtree item counts
// (strictly excluding Secret items), and root Exceptions jump lists.

import type {
  FolderTreeBreadcrumb,
  FolderTreeException,
  FolderTreeLevel,
  FolderTreeLevelInput,
  FolderTreeNode,
} from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import {
  LEVEL_SECRET,
  assertMintedReadScope,
  type GroupingKind,
  type ReadScope,
  type SyncMode,
} from '../types.ts';
import { walkKeysetPages, type SqliteDatabase } from './driver.ts';

const TREE_MAX_FOLDERS = 200_000; // number-ok: bounded per-account folder table scan cap
const TREE_PAGE_SIZE = 5_000; // number-ok: keyset scan page size
const DEFAULT_LEVEL_LIMIT = 200; // number-ok: default direct children per picker page
const MAX_LEVEL_LIMIT = 500; // number-ok: hard cap on direct children returned per picker page
const MAX_EXCEPTIONS = 200; // number-ok: hard cap on root exceptions jump list
const CACHE_TTL_MS = 30_000; // number-ok: 30s cache for per-account folder hierarchy between drill-in clicks
const CACHE_MAX_ACCOUNTS = 16; // number-ok: bounded number of cached account trees per store

interface CachedAccountTree {
  readonly builtAt: number;
  readonly hierarchical: boolean;
  readonly byId: ReadonlyMap<string, TreeInternalNode>;
  readonly roots: readonly TreeInternalNode[];
}

const treeCacheByDb = new WeakMap<SqliteDatabase, Map<string, CachedAccountTree>>();

export function invalidateFolderTreeCache(db: SqliteDatabase, accountId?: string): void {
  const map = treeCacheByDb.get(db);
  if (!map) return;
  if (accountId) map.delete(accountId);
  else map.clear();
}

interface RawFolderRow {
  readonly id: string;
  readonly external_id: string;
  readonly grouping_kind: GroupingKind;
  readonly name: string;
  readonly path: string | null;
  readonly parent_folder_id: string | null;
  readonly sync_mode: SyncMode | null;
}

interface TreeInternalNode {
  readonly id: string;
  readonly external_id: string;
  readonly grouping_kind: GroupingKind;
  readonly rawName: string;
  readonly leafName: string;
  readonly normPath: string | null;
  readonly displayPath: string | null;
  parentId: string | null;
  readonly syncMode: SyncMode | null;
  readonly children: TreeInternalNode[];
  directItems: number;
  subtreeItems: number;
  effectiveMode: SyncMode | null;
  inheritedMode: SyncMode | null;
  inheritedFromName: string | null;
  hasMixedDescendants: boolean;
}

function normalizeFolderPath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  if (!cleaned || cleaned === '/') return null;
  const withLead = cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
  return withLead.length > 1 && withLead.endsWith('/') ? withLead.slice(0, -1) : withLead;
}

function parentPathOf(normPath: string): string | null {
  const idx = normPath.lastIndexOf('/');
  return idx > 0 ? normPath.slice(0, idx) : null;
}

function leafNameOf(name: string, normPath: string | null): string {
  const source = normPath ?? name;
  const cleaned = source.replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  if (idx >= 0 && idx < cleaned.length - 1) return cleaned.slice(idx + 1);
  return name.trim() || source;
}

function sortByLeafName(a: TreeInternalNode, b: TreeInternalNode): number {
  const la = a.leafName.toLowerCase();
  const lb = b.leafName.toLowerCase();
  if (la < lb) return -1;
  if (la > lb) return 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function loadAccountTree(db: SqliteDatabase, accountId: string): CachedAccountTree {
  const now = Date.now();
  let dbCache = treeCacheByDb.get(db);
  if (dbCache) {
    const hit = dbCache.get(accountId);
    if (hit && now - hit.builtAt < CACHE_TTL_MS) {
      return hit;
    }
  }

  // 1. Load all folders for this account (bounded keyset walk).
  const rawRows: RawFolderRow[] = [];
  const stmt = db.prepare(
    `SELECT id, external_id, grouping_kind, name, path, parent_folder_id, sync_mode
       FROM folders
      WHERE account_id = ? AND id > ?
      ORDER BY id ASC
      LIMIT ?`,
    'folder_tree_scan',
  );
  walkKeysetPages<RawFolderRow, string>(
    stmt,
    TREE_PAGE_SIZE,
    '',
    (last) => last.id,
    (cursor, pageLim) => [accountId, cursor, pageLim],
    (rows) => {
      for (const r of rows) {
        if (rawRows.length >= TREE_MAX_FOLDERS) return false;
        rawRows.push(r);
      }
    },
  );

  // Determine whether this account uses path hierarchy (e.g. Dropbox/Drive/Local) vs flat labels (Gmail).
  let hierarchical = false;
  for (const r of rawRows) {
    if (r.parent_folder_id !== null) {
      hierarchical = true;
      break;
    }
    const p = r.path ?? (r.name.startsWith('/') ? r.name : null);
    if (p && p.startsWith('/') && p.length > 1) {
      hierarchical = true;
      break;
    }
  }

  // 2. Build node index (skipping synthetic bare '/' root row if present in hierarchical drives).
  const byId = new Map<string, TreeInternalNode>();
  const byNormPath = new Map<string, TreeInternalNode>();
  for (const r of rawRows) {
    const rawPath = r.path ?? (hierarchical && r.name.startsWith('/') ? r.name : null);
    if (hierarchical && rawPath?.trim() === '/') continue;
    const normPath = hierarchical ? normalizeFolderPath(rawPath) : null;
    const node: TreeInternalNode = {
      id: r.id,
      external_id: r.external_id,
      grouping_kind: r.grouping_kind,
      rawName: r.name,
      leafName: hierarchical ? leafNameOf(r.name, normPath) : r.name,
      normPath,
      displayPath: r.path ?? (normPath ? normPath : null),
      parentId: r.parent_folder_id,
      syncMode: r.sync_mode,
      children: [],
      directItems: 0,
      subtreeItems: 0,
      effectiveMode: null,
      inheritedMode: null,
      inheritedFromName: null,
      hasMixedDescendants: false,
    };
    byId.set(node.id, node);
    if (normPath) {
      const key = normPath.toLowerCase();
      if (!byNormPath.has(key)) byNormPath.set(key, node);
    }
  }

  // 3. Link parents (preferring parent_folder_id if valid; falling back to nearest ancestor path).
  const roots: TreeInternalNode[] = [];
  for (const node of byId.values()) {
    let parent: TreeInternalNode | undefined =
      node.parentId && node.parentId !== node.id ? byId.get(node.parentId) : undefined;
    if (!parent && hierarchical && node.normPath) {
      let cand = parentPathOf(node.normPath);
      while (cand) {
        const hit = byNormPath.get(cand.toLowerCase());
        if (hit && hit.id !== node.id) {
          parent = hit;
          break;
        }
        cand = parentPathOf(cand);
      }
    }
    if (parent) {
      node.parentId = parent.id;
      parent.children.push(node);
    } else {
      node.parentId = null;
      roots.push(node);
    }
  }

  // 4. Load live non-Secret direct item counts per folder for this account (2-way join).
  const countRows = db
    .prepare(
      `SELECT ifd.folder_id, COUNT(*) AS n
         FROM items i
         JOIN item_folders ifd ON ifd.item_id = i.id
        WHERE i.account_id = ? AND i.status = 'live' AND i.tier != ?
        GROUP BY ifd.folder_id
        LIMIT ?`,
      'folder_tree_item_counts',
    )
    .all<{ folder_id: string; n: number }>(
      TREE_MAX_FOLDERS + 1,
      accountId,
      LEVEL_SECRET,
      TREE_MAX_FOLDERS,
    );
  for (const c of countRows) {
    const node = byId.get(c.folder_id);
    if (node) node.directItems = Number(c.n);
  }

  // 5. Propagate effective / inherited sync_mode top-down and roll up subtree counts + Mixed bottom-up.
  const visited = new Set<string>();
  const walk = (
    node: TreeInternalNode,
    ancMode: SyncMode | null,
    ancName: string | null,
  ): { readonly subtreeItems: number; readonly distinctModes: Set<SyncMode> } => {
    if (visited.has(node.id)) return { subtreeItems: 0, distinctModes: new Set() };
    visited.add(node.id);
    node.inheritedMode = ancMode;
    node.inheritedFromName = ancName;
    // Effective mode: explicit overrides inherited (default = 'full' when unset).
    node.effectiveMode = node.syncMode ?? ancMode;
    const nextAncMode = node.syncMode ?? ancMode;
    const nextAncName = node.syncMode !== null ? node.leafName : ancName;

    let subItems = node.directItems;
    const distinctModes = new Set<SyncMode>();
    const selfEff: SyncMode = node.effectiveMode ?? 'full';
    distinctModes.add(selfEff);

    for (const child of node.children) {
      const sub = walk(child, nextAncMode, nextAncName);
      subItems += sub.subtreeItems;
      for (const m of sub.distinctModes) distinctModes.add(m);
    }
    node.subtreeItems = subItems;
    node.hasMixedDescendants = distinctModes.size > 1;
    return { subtreeItems: subItems, distinctModes };
  };

  for (const r of roots) walk(r, null, null);

  const entry: CachedAccountTree = { builtAt: now, hierarchical, byId, roots };
  if (!dbCache) {
    dbCache = new Map();
    treeCacheByDb.set(db, dbCache);
  }
  if (dbCache.size >= CACHE_MAX_ACCOUNTS && !dbCache.has(accountId)) {
    const oldest = dbCache.keys().next().value;
    if (oldest !== undefined) dbCache.delete(oldest);
  }
  dbCache.set(accountId, entry);
  return entry;
}

export function readFolderTreeLevel(
  db: SqliteDatabase,
  limits: Limits,
  scope: ReadScope,
  input: FolderTreeLevelInput,
): FolderTreeLevel {
  assertMintedReadScope(scope);
  return readFolderTreeLevelInternal(db, limits, input);
}

export function readFolderTreeLevelInternal(
  db: SqliteDatabase,
  _limits: Limits,
  input: FolderTreeLevelInput,
): FolderTreeLevel {
  const accountId = input.account_id.trim();
  const targetParentId = input.parent_folder_id?.trim() || null;
  const limit = Math.max(
    1,
    Math.min(Math.trunc(input.limit ?? DEFAULT_LEVEL_LIMIT), MAX_LEVEL_LIMIT),
  );
  const { hierarchical, byId, roots } = loadAccountTree(db, accountId);

  const toPublicNode = (node: TreeInternalNode): FolderTreeNode => {
    // Collapse redundant explicit sync_mode that simply echoes the inherited mode from v1 migration.
    const explicitMode =
      node.syncMode !== null && node.syncMode === node.inheritedMode ? null : node.syncMode;
    return {
      folder_id: node.id,
      external_id: node.external_id,
      grouping_kind: node.grouping_kind,
      name: node.leafName,
      path: node.displayPath,
      parent_folder_id: node.parentId,
      has_children: node.children.length > 0,
      direct_item_count: node.directItems,
      subtree_item_count: node.subtreeItems,
      sync_mode: explicitMode,
      effective_sync_mode: node.effectiveMode,
      inherited_sync_mode: node.inheritedMode,
      inherited_from_name: node.inheritedFromName,
      has_mixed_descendants: node.hasMixedDescendants,
    };
  };

  const currentNode = targetParentId ? (byId.get(targetParentId) ?? null) : null;
  const breadcrumbs: FolderTreeBreadcrumb[] = [];
  if (currentNode) {
    let cur: TreeInternalNode | undefined = currentNode;
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      breadcrumbs.unshift({ folder_id: cur.id, name: cur.leafName, path: cur.displayPath });
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
  }

  const levelNodes = (currentNode ? currentNode.children : roots).slice().sort(sortByLeafName);
  const totalChildren = levelNodes.length;
  const pageNodes = levelNodes.slice(0, limit).map(toPublicNode);

  // Build root-level Exceptions list: only folders whose explicit sync_mode genuinely overrides
  // their parent's effective mode (so redundant v1-copied subfolders do not flood the list).
  const exceptions: FolderTreeException[] = [];
  if (!currentNode) {
    const rawEx: TreeInternalNode[] = [];
    for (const node of byId.values()) {
      if (node.syncMode === null) continue;
      if (node.inheritedMode !== null && node.syncMode === node.inheritedMode) continue;
      // Skip default 'full' on root unless it explicitly overrides something stricter.
      if (node.inheritedMode === null && node.syncMode === 'full') continue;
      rawEx.push(node);
    }
    rawEx.sort((a, b) => {
      const pa = (a.displayPath ?? a.leafName).toLowerCase();
      const pb = (b.displayPath ?? b.leafName).toLowerCase();
      return pa < pb ? -1 : pa > pb ? 1 : 0;
    });
    for (const ex of rawEx.slice(0, MAX_EXCEPTIONS)) {
      exceptions.push({
        folder_id: ex.id,
        name: ex.leafName,
        path: ex.displayPath,
        sync_mode: ex.syncMode!,
        parent_folder_id: ex.parentId,
      });
    }
  }

  return {
    account_id: accountId,
    hierarchical,
    current_folder: currentNode ? toPublicNode(currentNode) : null,
    breadcrumbs,
    folders: pageNodes,
    exceptions,
    total_children: totalChildren,
    has_more: totalChildren > limit,
  };
}
