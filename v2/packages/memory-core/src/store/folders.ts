// Folder CRUD, target resolution, sync-mode inheritance, and tree cache invalidation.
// Extracted from entities.ts to keep store modules cohesive.

import { randomUUID } from 'node:crypto';
import type { UpsertFolderInput } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import type { Folder, SyncMode } from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import { placeholders } from './filters.ts';
import { invalidateFolderTreeCache } from './folder-tree.ts';
import { markFolderSyncDirty } from './ingestion.ts';
import { recomputeFolderSubtree } from './rules.ts';

const SYNC_MODE_CHUNK_SIZE = 200; // number-ok: SQLite bound parameter chunk size

export function createStoreFolders(
  db: SqliteDatabase,
  limits: Limits,
  written: <T>(value: T) => T,
  readonly: boolean,
) {
  return {
    async upsertFolder(i: UpsertFolderInput): Promise<Folder> {
      const groupingKind = i.grouping_kind ?? 'folder';
      return written(
        db.transaction(() => {
          const prev = db
            .prepare(
              'SELECT parent_folder_id, sync_mode FROM folders WHERE account_id = ? AND grouping_kind = ? AND external_id = ?',
              'folder_get_prev',
            )
            .get<{ parent_folder_id: string | null; sync_mode: SyncMode | null }>(
              i.account_id,
              groupingKind,
              i.external_id,
            );
          const folder = db
            .prepare(
              `INSERT INTO folders(id, account_id, external_id, grouping_kind, name,
                 parent_folder_id, path, sync_mode, metadata_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(account_id, grouping_kind, external_id) DO UPDATE SET
                 name = excluded.name,
                 parent_folder_id = CASE WHEN ? = 1 THEN excluded.parent_folder_id
                   ELSE folders.parent_folder_id END,
                 path = CASE WHEN ? = 1 THEN excluded.path ELSE folders.path END,
                 sync_mode = CASE WHEN ? = 1 THEN excluded.sync_mode ELSE folders.sync_mode END,
                 metadata_json = COALESCE(?, folders.metadata_json)
               RETURNING *`,
              'folder_upsert',
            )
            .get<Folder>(
              i.id ?? randomUUID(),
              i.account_id,
              i.external_id,
              groupingKind,
              i.name,
              i.parent_folder_id ?? null,
              i.path ?? null,
              i.sync_mode ?? i.default_sync_mode ?? null,
              i.metadata_json ?? '{}',
              i.parent_folder_id !== undefined ? 1 : 0,
              i.path !== undefined ? 1 : 0,
              i.sync_mode !== undefined ? 1 : 0,
              i.metadata_json ?? null,
            )!;
          if (prev && prev.parent_folder_id !== folder.parent_folder_id) {
            recomputeFolderSubtree(db, limits, folder.id, Date.now());
            markFolderSyncDirty(db);
          } else if (prev && prev.sync_mode !== folder.sync_mode) {
            markFolderSyncDirty(db);
          }
          invalidateFolderTreeCache(db, folder.account_id);
          return folder;
        })(),
      );
    },

    async findFolder(accountId: string, externalId: string): Promise<Folder | null> {
      const row = db
        .prepare(
          'SELECT * FROM folders WHERE account_id = ? AND external_id = ? LIMIT 1',
          'folder_find_ext',
        )
        .get<Folder>(accountId, externalId);
      return row ?? null;
    },

    async findFolderByTarget(input: {
      readonly account_id?: string;
      readonly source?: string;
      readonly folder: string;
    }): Promise<Folder | null> {
      const target = input.folder.trim();
      if (!target) return null;
      const byId = db
        .prepare('SELECT * FROM folders WHERE id = ? LIMIT 1', 'folder_find_id')
        .get<Folder>(target);
      if (byId) return byId;
      const acctId = input.account_id?.trim() || null;
      const src = input.source?.trim() || null;
      if (acctId) {
        return (
          db
            .prepare(
              `SELECT * FROM folders
                WHERE account_id = ?
                  AND (external_id = ? OR path = ? OR name = ? OR LOWER(path) = LOWER(?) OR LOWER(external_id) = LOWER(?))
                ORDER BY CASE
                  WHEN external_id = ? THEN 0
                  WHEN path = ? THEN 1
                  WHEN name = ? THEN 2
                  ELSE 3
                END
                LIMIT 1`,
              'folder_find_target_acct',
            )
            .get<Folder>(acctId, target, target, target, target, target, target, target, target) ??
          null
        );
      }
      if (src) {
        return (
          db
            .prepare(
              `SELECT f.* FROM folders f
                 JOIN accounts a ON a.id = f.account_id
                WHERE a.source = ?
                  AND (f.external_id = ? OR f.path = ? OR f.name = ? OR LOWER(f.path) = LOWER(?) OR LOWER(f.external_id) = LOWER(?))
                ORDER BY CASE
                  WHEN f.external_id = ? THEN 0
                  WHEN f.path = ? THEN 1
                  WHEN f.name = ? THEN 2
                  ELSE 3
                END
                LIMIT 1`,
              'folder_find_target_src',
            )
            .get<Folder>(src, target, target, target, target, target, target, target, target) ??
          null
        );
      }
      return (
        db
          .prepare(
            `SELECT * FROM folders
              WHERE external_id = ? OR path = ? OR name = ? OR LOWER(path) = LOWER(?)
              ORDER BY CASE
                WHEN external_id = ? THEN 0
                WHEN path = ? THEN 1
                WHEN name = ? THEN 2
                ELSE 3
              END
              LIMIT 1`,
            'folder_find_target_any',
          )
          .get<Folder>(target, target, target, target, target, target, target) ?? null
      );
    },

    async setFolderSyncMode(folderId: string, syncMode: SyncMode | null): Promise<Folder | null> {
      if (readonly) throw new Error('Store is read-only');
      const id = folderId.trim();
      if (!id) return null;
      const resolveOneEffective = (accountId: string, targetId: string): SyncMode | null => {
        const row = db
          .prepare(
            `WITH RECURSIVE anc(folder_id, parent_folder_id, sync_mode, depth) AS (
               SELECT id, parent_folder_id, sync_mode, 0
                 FROM folders
                WHERE account_id = ? AND id = ?
               UNION ALL
               SELECT p.id, p.parent_folder_id, p.sync_mode, a.depth + 1
                 FROM anc a
                 JOIN folders p ON p.id = a.parent_folder_id
                WHERE a.sync_mode IS NULL AND a.depth < ?
             )
             SELECT sync_mode FROM anc WHERE sync_mode IS NOT NULL LIMIT 1`,
            'folder_resolve_one_effective',
          )
          .get<{ sync_mode: SyncMode }>(accountId, targetId, limits.LIST_MAX_LIMIT);
        return row?.sync_mode ?? null;
      };
      return db.transaction(() => {
        const prev = db
          .prepare('SELECT * FROM folders WHERE id = ?', 'folder_get_before_mode')
          .get<Folder>(id);
        if (!prev) return null;
        const prevEffective = resolveOneEffective(prev.account_id, id);
        const updated = db
          .prepare(
            'UPDATE folders SET sync_mode = ? WHERE id = ? RETURNING *',
            'folder_set_sync_mode',
          )
          .get<Folder>(syncMode, id);
        if (!updated) return null;
        // When changing a folder's sync_mode, clear redundant/less-strict sync_mode on descendants
        // (both via parent_folder_id and via path prefix for v1-migrated folders) so inheritance works.
        if (syncMode !== null) {
          const clearModes: SyncMode[] =
            syncMode === 'skip'
              ? ['full', 'names_only', 'skip']
              : syncMode === 'names_only'
                ? ['full', 'names_only']
                : prev.sync_mode
                  ? [prev.sync_mode, 'full']
                  : ['full'];
          const ph = placeholders(clearModes.length);
          db.prepare(
            `WITH RECURSIVE desc(id) AS (
               SELECT id FROM folders WHERE parent_folder_id = ?
               UNION ALL
               SELECT c.id FROM folders c JOIN desc d ON c.parent_folder_id = d.id
             )
             UPDATE folders
                SET sync_mode = NULL
              WHERE id IN (SELECT id FROM desc)
                AND sync_mode IN (${ph})`,
            'folder_cascade_mode_parent',
          ).run(id, ...clearModes);
          const normPath = prev.path?.trim().replace(/\/+$/, '');
          if (normPath && normPath.startsWith('/') && normPath.length > 1) {
            db.prepare(
              `UPDATE folders
                  SET sync_mode = NULL
                WHERE account_id = ?
                  AND id != ?
                  AND LOWER(path) LIKE LOWER(?) || '/%'
                  AND sync_mode IN (${ph})`,
              'folder_cascade_mode_path',
            ).run(prev.account_id, id, normPath, ...clearModes);
          }
        }
        if (prev.sync_mode !== syncMode) {
          markFolderSyncDirty(db);
        }
        const nextEffective = resolveOneEffective(prev.account_id, id);
        if (prevEffective === 'skip' && nextEffective !== 'skip') {
          // Items inside a skipped folder were dropped at ingest and never persisted.
          // Reset the account cursor to force a full recrawl so the newly promoted subtree is fetched.
          db.prepare(
            `UPDATE accounts SET cursor_json = ?, updated_at = ? WHERE id = ?`,
            'folder_skip_promote_reset_cursor',
          ).run(JSON.stringify({ force_full_crawl: true }), Date.now(), prev.account_id);
        }
        invalidateFolderTreeCache(db, prev.account_id);
        return written(updated);
      })();
    },

    async resolveFolderSyncModes(
      accountId: string,
      folderIds: readonly string[],
    ): Promise<ReadonlyMap<string, SyncMode>> {
      const unique = [...new Set(folderIds.filter((id) => id.length > 0))];
      const out = new Map<string, SyncMode>();
      if (unique.length === 0) return out;
      for (let i = 0; i < unique.length; i += SYNC_MODE_CHUNK_SIZE) {
        const chunk = unique.slice(i, i + SYNC_MODE_CHUNK_SIZE);
        const rows = db
          .prepare(
            `WITH RECURSIVE anc(root_id, folder_id, parent_folder_id, sync_mode, depth) AS (
               SELECT id, id, parent_folder_id, sync_mode, 0
                 FROM folders
                WHERE account_id = ? AND id IN (${placeholders(chunk.length)})
               UNION ALL
               SELECT a.root_id, p.id, p.parent_folder_id, p.sync_mode, a.depth + 1
                 FROM anc a
                 JOIN folders p ON p.id = a.parent_folder_id
                WHERE a.sync_mode IS NULL AND a.depth < ?
             )
             SELECT root_id, sync_mode FROM anc WHERE sync_mode IS NOT NULL`,
            'folder_resolve_sync_modes',
          )
          .all<{ root_id: string; sync_mode: SyncMode }>(
            chunk.length,
            accountId,
            ...chunk,
            limits.LIST_MAX_LIMIT,
          );
        for (const row of rows) out.set(row.root_id, row.sync_mode);
      }
      return out;
    },

    async resolveFolderSyncModesByExternalId(
      accountId: string,
      externalIds: readonly string[],
    ): Promise<ReadonlyMap<string, SyncMode>> {
      const unique = [...new Set(externalIds.filter((id) => id.length > 0))];
      const out = new Map<string, SyncMode>();
      if (unique.length === 0) return out;
      for (let i = 0; i < unique.length; i += SYNC_MODE_CHUNK_SIZE) {
        const chunk = unique.slice(i, i + SYNC_MODE_CHUNK_SIZE);
        const rows = db
          .prepare(
            `WITH RECURSIVE anc(root_ext, folder_id, parent_folder_id, sync_mode, depth) AS (
               SELECT external_id, id, parent_folder_id, sync_mode, 0
                 FROM folders
                WHERE account_id = ? AND external_id IN (${placeholders(chunk.length)})
               UNION ALL
               SELECT a.root_ext, p.id, p.parent_folder_id, p.sync_mode, a.depth + 1
                 FROM anc a
                 JOIN folders p ON p.id = a.parent_folder_id
                WHERE a.sync_mode IS NULL AND a.depth < ?
             )
             SELECT root_ext, sync_mode FROM anc WHERE sync_mode IS NOT NULL`,
            'folder_resolve_sync_modes_ext',
          )
          .all<{ root_ext: string; sync_mode: SyncMode }>(
            chunk.length * 4,
            accountId,
            ...chunk,
            limits.LIST_MAX_LIMIT,
          );
        for (const row of rows) {
          const prev = out.get(row.root_ext);
          if (
            prev === undefined ||
            row.sync_mode === 'skip' ||
            (row.sync_mode === 'names_only' && prev !== 'skip')
          ) {
            out.set(row.root_ext, row.sync_mode);
          }
        }
      }
      return out;
    },
  };
}
