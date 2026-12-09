// Non-item entity CRUD, derived queue queries (Plan 3.2, R9, P21, Fix 3), changes, and spending.

import { randomUUID } from 'node:crypto';
import type {
  AccountHealthPatch,
  NextPendingWorkOptions,
  PendingWorkItem,
  RecordChangeInput,
  RecordSpendingInput,
  RecordWorkFailureInput,
  UpsertAccountInput,
  UpsertConversationInput,
  UpsertFolderInput,
  UpsertIdentityInput,
  UpsertPersonInput,
} from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import {
  LEVEL_SECRET,
  type Account,
  type AccountStatus,
  type Change,
  type Conversation,
  type Folder,
  type Identity,
  type MediaKind,
  type OwnerRule,
  type OwnerRuleKind,
  type OwnerRuleTargetKind,
  type PeopleExclusion,
  type Person,
  type Spending,
  type WorkFailure,
  type WorkStage,
} from '../types.ts';
import type { SqliteDatabase, SqlParam } from './driver.ts';
import { applyUpsertConversation } from './conversations.ts';
import { escapeLike, placeholders, whereEq } from './filters.ts';
import {
  hasOriginalsTable,
  mapIdentity,
  mapPerson,
  mapWorkFailure,
  parseItemOriginal,
} from './helpers.ts';
import type { VectorOps } from './vectors.ts';

function syncActiveEmbedVersion(
  db: SqliteDatabase,
  target: string | null,
  readonly: boolean,
): boolean {
  const row = db
    .prepare('SELECT index_version FROM embed_active_version WHERE id = 1', 'embed_ver_get')
    .get<{ index_version: string | null }>();
  const current = row?.index_version ?? null;
  if (current === target) return true;
  if (readonly) return false;
  db.transaction(() => {
    db.prepare(
      'UPDATE embed_active_version SET index_version = ? WHERE id = 1',
      'embed_ver_set',
    ).run(target);
    db.prepare("DELETE FROM work_owed WHERE stage = 'embed'", 'embed_owed_clear').run();
    db.prepare(
      `INSERT INTO work_owed(stage, item_id, sort_ts, ready_at, parked)
       SELECT 'embed', i.id, COALESCE(i.authored_at, i.saved_at),
              COALESCE(wf.next_attempt_at, 0), COALESCE(wf.parked, 0)
       FROM items i
       LEFT JOIN work_failures wf ON wf.item_id = i.id AND wf.stage = 'embed'
       WHERE i.status = 'live' AND i.tier != ${LEVEL_SECRET} AND i.extract_status = 'ready'
         AND i.body_hash IS NOT NULL AND i.screened_hash = i.body_hash
         AND (
           NOT EXISTS (
             SELECT 1 FROM chunk_members cm JOIN chunks c ON c.id = cm.chunk_id
             WHERE cm.item_id = i.id AND c.embedding IS NOT NULL
               AND (? IS NULL OR c.index_version = ?)
           )
           OR EXISTS (
             SELECT 1 FROM chunk_members cm JOIN chunks c ON c.id = cm.chunk_id
             WHERE cm.item_id = i.id AND c.embedding IS NULL
               AND (? IS NULL OR c.index_version = ?)
           )
         )`,
      'embed_owed_rebuild',
    ).run(target, target, target, target);
  })();
  return true;
}

function queryReadonlyEmbedFallback(
  db: SqliteDatabase,
  opts: NextPendingWorkOptions,
  limit: number,
  priorityIds?: readonly string[],
): Record<string, unknown>[] {
  const ver = opts.active_index_version ?? null;
  const idFilter = priorityIds ? `AND i.id IN (${placeholders(priorityIds.length)})` : '';
  const idParams: SqlParam[] = priorityIds ? [...priorityIds] : [];
  return db
    .prepare(
      `SELECT i.id, i.account_id, i.source, i.media_kind, i.body_hash, i.authored_at, i.saved_at
       FROM items i
       LEFT JOIN work_failures wf ON wf.item_id = i.id AND wf.stage = 'embed'
       WHERE i.status = 'live' AND i.tier != ${LEVEL_SECRET} AND i.extract_status = 'ready'
         AND i.body_hash IS NOT NULL AND i.screened_hash = i.body_hash ${idFilter}
         AND (
           NOT EXISTS (
             SELECT 1 FROM chunk_members cm JOIN chunks c ON c.id = cm.chunk_id
             WHERE cm.item_id = i.id AND c.embedding IS NOT NULL
               AND (? IS NULL OR c.index_version = ?)
           )
           OR EXISTS (
             SELECT 1 FROM chunk_members cm JOIN chunks c ON c.id = cm.chunk_id
             WHERE cm.item_id = i.id AND c.embedding IS NULL
               AND (? IS NULL OR c.index_version = ?)
           )
         )
         AND (wf.item_id IS NULL OR (wf.parked = 0 AND wf.next_attempt_at <= ?))
       ORDER BY COALESCE(i.authored_at, i.saved_at) DESC, i.id DESC LIMIT ?`,
      priorityIds ? 'queue_embed_ro_prio' : 'queue_embed_ro',
    )
    .all<Record<string, unknown>>(...idParams, ver, ver, ver, ver, opts.now_ms, limit);
}

export function createStoreEntities(
  db: SqliteDatabase,
  limits: Limits,
  afterWrite?: () => void,
  readonly = false,
  onVec?: (ops: VectorOps) => void,
) {
  const written = <T>(res: T): T => {
    afterWrite?.();
    return res;
  };
  return {
    async upsertAccount(i: UpsertAccountInput): Promise<Account> {
      const now = Date.now();
      return written(
        db
          .prepare(
            `INSERT INTO accounts(id, source, part, external_account_id, display_name, status,
               cursor_json, config_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(source, part, external_account_id) DO UPDATE SET
               display_name = excluded.display_name,
               status = COALESCE(?, accounts.status),
               cursor_json = COALESCE(?, accounts.cursor_json),
               config_json = COALESCE(?, accounts.config_json),
               updated_at = excluded.updated_at
             RETURNING *`,
            'acct_upsert',
          )
          .get<Account>(
            i.id ?? randomUUID(),
            i.source,
            i.part ?? 'default',
            i.external_account_id,
            i.display_name,
            i.status ?? 'active',
            i.cursor_json ?? '{}',
            i.config_json ?? '{}',
            now,
            now,
            i.status ?? null,
            i.cursor_json ?? null,
            i.config_json ?? null,
          )!,
      );
    },

    async getAccount(id: string): Promise<Account | null> {
      return db.prepare('SELECT * FROM accounts WHERE id = ?', 'acct_get').get<Account>(id) ?? null;
    },

    async listAccounts(f?: {
      readonly source?: string;
      readonly status?: AccountStatus;
    }): Promise<readonly Account[]> {
      const { where, params } = whereEq([
        ['source', f?.source],
        ['status', f?.status],
      ]);
      return db
        .prepare(`SELECT * FROM accounts ${where} ORDER BY created_at ASC`, 'acct_list')
        .all<Account>(...params);
    },

    async updateAccountHealth(id: string, patch: AccountHealthPatch): Promise<Account> {
      return written(
        db.transaction(() => {
          const cur = db
            .prepare('SELECT * FROM accounts WHERE id = ?', 'acct_get')
            .get<Account>(id);
          if (!cur) throw new Error(`Account not found: ${id}`);
          return db
            .prepare(
              `UPDATE accounts SET status = ?, cursor_json = ?, config_json = ?,
                 last_success_at = ?, last_attempt_at = ?, next_attempt_at = ?,
                 consecutive_failures = ?, last_error = ?, updated_at = ?
               WHERE id = ? RETURNING *`,
              'acct_health',
            )
            .get<Account>(
              patch.status ?? cur.status,
              patch.cursor_json ?? cur.cursor_json,
              patch.config_json ?? cur.config_json,
              patch.last_success_at !== undefined ? patch.last_success_at : cur.last_success_at,
              patch.last_attempt_at !== undefined ? patch.last_attempt_at : cur.last_attempt_at,
              patch.next_attempt_at !== undefined ? patch.next_attempt_at : cur.next_attempt_at,
              patch.consecutive_failures ?? cur.consecutive_failures,
              patch.last_error !== undefined ? patch.last_error : cur.last_error,
              Date.now(),
              id,
            )!;
        })(),
      );
    },

    async upsertConversation(i: UpsertConversationInput): Promise<Conversation> {
      const outcome = applyUpsertConversation(db, i);
      onVec?.(outcome.vectorOps);
      return written(outcome.conversation);
    },

    async upsertFolder(i: UpsertFolderInput): Promise<Folder> {
      return written(
        db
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
            i.grouping_kind ?? 'folder',
            i.name,
            i.parent_folder_id ?? null,
            i.path ?? null,
            i.sync_mode ?? null,
            i.metadata_json ?? '{}',
            i.parent_folder_id !== undefined ? 1 : 0,
            i.path !== undefined ? 1 : 0,
            i.sync_mode !== undefined ? 1 : 0,
            i.metadata_json ?? null,
          )!,
      );
    },

    async upsertPerson(i: UpsertPersonInput): Promise<Person> {
      const now = Date.now();
      return written(
        mapPerson(
          db
            .prepare(
              `INSERT INTO people(id, display_name, is_owner, is_exchanged, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 display_name = excluded.display_name,
                 is_owner = CASE WHEN ? = 1 THEN excluded.is_owner ELSE people.is_owner END,
                 is_exchanged = CASE WHEN ? = 1 THEN excluded.is_exchanged
                   ELSE people.is_exchanged END,
                 updated_at = excluded.updated_at
               RETURNING *`,
              'person_upsert',
            )
            .get<Record<string, unknown>>(
              i.id ?? randomUUID(),
              i.display_name,
              i.is_owner ? 1 : 0,
              i.is_exchanged ? 1 : 0,
              now,
              now,
              i.is_owner !== undefined ? 1 : 0,
              i.is_exchanged !== undefined ? 1 : 0,
            )!,
        ),
      );
    },

    async upsertIdentity(i: UpsertIdentityInput): Promise<Identity> {
      const now = Date.now();
      return written(
        mapIdentity(
          db
            .prepare(
              `INSERT INTO identities(id, person_id, kind, value_norm, display_name, name_source,
                 is_shared, link_reason, source, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(kind, value_norm) DO UPDATE SET
                 person_id = excluded.person_id,
                 display_name = CASE WHEN ? = 1 THEN excluded.display_name
                   ELSE identities.display_name END,
                 name_source = COALESCE(?, identities.name_source),
                 is_shared = CASE WHEN ? = 1 THEN excluded.is_shared ELSE identities.is_shared END,
                 link_reason = excluded.link_reason,
                 source = excluded.source,
                 updated_at = excluded.updated_at
               RETURNING *`,
              'identity_upsert',
            )
            .get<Record<string, unknown>>(
              i.id ?? randomUUID(),
              i.person_id,
              i.kind,
              i.value_norm,
              i.display_name ?? null,
              i.name_source ?? 'raw',
              i.is_shared ? 1 : 0,
              i.link_reason,
              i.source,
              now,
              now,
              i.display_name !== undefined ? 1 : 0,
              i.name_source ?? null,
              i.is_shared !== undefined ? 1 : 0,
            )!,
        ),
      );
    },

    async getPersonWithIdentities(personId: string) {
      const row = db
        .prepare('SELECT * FROM people WHERE id = ?', 'person_get')
        .get<Record<string, unknown>>(personId);
      if (!row) return null;
      const identities = db
        .prepare('SELECT * FROM identities WHERE person_id = ? ORDER BY created_at ASC', 'id_by_p')
        .all<Record<string, unknown>>(personId)
        .map(mapIdentity);
      return { person: mapPerson(row), identities };
    },

    async findPeopleByQuery(query: string): Promise<readonly Person[]> {
      const trimmed = query.trim();
      if (!trimmed) return [];
      const like = `%${escapeLike(trimmed.toLowerCase())}%`;
      return db
        .prepare(
          `SELECT DISTINCT p.* FROM people p LEFT JOIN identities i ON i.person_id = p.id
           WHERE LOWER(p.display_name) LIKE ? ESCAPE '\\'
              OR LOWER(COALESCE(i.display_name, '')) LIKE ? ESCAPE '\\'
              OR LOWER(COALESCE(i.value_norm, '')) LIKE ? ESCAPE '\\'
           ORDER BY p.display_name ASC`,
          'people_query',
        )
        .all<Record<string, unknown>>(like, like, like)
        .map(mapPerson);
    },

    async addPeopleExclusion(personAId: string, personBId: string): Promise<PeopleExclusion> {
      if (personAId === personBId) throw new Error('Cannot exclude a person from themselves');
      const [a, b] = personAId < personBId ? [personAId, personBId] : [personBId, personAId];
      db.prepare(
        'INSERT OR IGNORE INTO people_exclusions(person_a_id, person_b_id, created_at) VALUES (?, ?, ?)',
        'excl_add',
      ).run(a, b, Date.now());
      return written(
        db
          .prepare(
            'SELECT * FROM people_exclusions WHERE person_a_id = ? AND person_b_id = ?',
            'excl_get',
          )
          .get<PeopleExclusion>(a, b)!,
      );
    },

    async listPeopleExclusions(personId: string): Promise<readonly PeopleExclusion[]> {
      return db
        .prepare(
          'SELECT * FROM people_exclusions WHERE person_a_id = ? OR person_b_id = ? ORDER BY created_at ASC',
          'excl_list',
        )
        .all<PeopleExclusion>(personId, personId);
    },

    async listOwnerRules(f?: {
      readonly target_kind?: OwnerRuleTargetKind;
      readonly target_id?: string;
      readonly rule_kind?: OwnerRuleKind;
    }): Promise<readonly OwnerRule[]> {
      const { where, params } = whereEq([
        ['target_kind', f?.target_kind],
        ['target_id', f?.target_id],
        ['rule_kind', f?.rule_kind],
      ]);
      return db
        .prepare(`SELECT * FROM owner_rules ${where} ORDER BY created_at ASC`, 'rule_list')
        .all<OwnerRule>(...params);
    },

    async nextPendingWork(
      stage: WorkStage,
      opts: NextPendingWorkOptions,
    ): Promise<readonly PendingWorkItem[]> {
      const limit = Math.max(1, opts.limit);
      const embedSynced =
        stage === 'embed'
          ? syncActiveEmbedVersion(db, opts.active_index_version ?? null, readonly)
          : true;
      const mapRow = (r: Record<string, unknown>, priority: boolean): PendingWorkItem => {
        const original = stage === 'extract' ? parseItemOriginal(r.original) : null;
        return {
          item_id: String(r.id),
          account_id: String(r.account_id),
          source: String(r.source),
          media_kind: r.media_kind as MediaKind,
          body_hash: r.body_hash === null ? null : String(r.body_hash),
          authored_at: r.authored_at === null ? null : Number(r.authored_at),
          saved_at: Number(r.saved_at),
          priority,
          ...(original !== null ? { original } : {}),
        };
      };
      const origCol = stage === 'extract' && hasOriginalsTable(db) ? ', i.original' : '';
      const out: PendingWorkItem[] = [];
      const seen = new Set<string>();
      if (opts.priority_item_ids?.length) {
        const pids = opts.priority_item_ids;
        const pRows = embedSynced
          ? db
              .prepare(
                `SELECT i.id, i.account_id, i.source, i.media_kind, i.body_hash, i.authored_at, i.saved_at${origCol}
                 FROM work_owed w
                 JOIN items i ON i.id = w.item_id
                 WHERE w.stage = ? AND w.item_id IN (${placeholders(pids.length)})
                   AND w.parked = 0 AND w.ready_at <= ?
                 ORDER BY w.sort_ts DESC, w.item_id DESC LIMIT ?`,
                'queue_priority',
              )
              .all<Record<string, unknown>>(stage, ...pids, opts.now_ms, limit)
          : queryReadonlyEmbedFallback(db, opts, limit, pids);
        for (const r of pRows) {
          const item = mapRow(r, true);
          seen.add(item.item_id);
          out.push(item);
        }
        if (out.length >= limit) return out;
      }
      const fetchLimit = limit + seen.size;
      const rows = embedSynced
        ? db
            .prepare(
              `WITH cand(item_id, sort_ts) AS (
                 SELECT item_id, sort_ts FROM (
                   SELECT item_id, sort_ts FROM work_owed INDEXED BY idx_work_owed_now
                   WHERE stage = ? AND parked = 0 AND ready_at = 0
                   ORDER BY sort_ts DESC, item_id DESC LIMIT ?
                 )
                 UNION ALL
                 SELECT item_id, sort_ts FROM work_owed INDEXED BY idx_work_owed_retry
                 WHERE stage = ? AND parked = 0 AND ready_at > 0 AND ready_at <= ?
               )
               SELECT i.id, i.account_id, i.source, i.media_kind, i.body_hash, i.authored_at, i.saved_at${origCol}
               FROM cand
               JOIN items i ON i.id = cand.item_id
               ORDER BY cand.sort_ts DESC, cand.item_id DESC LIMIT ?`,
              `queue_${stage}`,
            )
            .all<Record<string, unknown>>(stage, fetchLimit, stage, opts.now_ms, fetchLimit)
        : queryReadonlyEmbedFallback(db, opts, fetchLimit);
      for (const r of rows) {
        const id = String(r.id);
        if (!seen.has(id)) {
          seen.add(id);
          out.push(mapRow(r, false));
          if (out.length >= limit) break;
        }
      }
      return out;
    },

    async recordWorkFailure(i: RecordWorkFailureInput): Promise<WorkFailure> {
      return written(
        db.transaction(() => {
          const prev = db
            .prepare('SELECT attempts FROM work_failures WHERE item_id = ? AND stage = ?', 'wf_get')
            .get<{ attempts: number }>(i.item_id, i.stage);
          const attempts = Number(prev?.attempts ?? 0) + 1;
          const parked = attempts >= limits.WORK_MAX_ATTEMPTS ? 1 : 0;
          const backoff = Math.min(
            limits.WORK_RETRY_MAX_MS,
            limits.WORK_RETRY_BASE_MS * 2 ** (attempts - 1),
          );
          const nextAt = i.now_ms + backoff;
          return mapWorkFailure(
            db
              .prepare(
                `INSERT INTO work_failures(item_id, stage, attempts, next_attempt_at, last_error, parked)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT(item_id, stage) DO UPDATE SET
                   attempts = excluded.attempts, next_attempt_at = excluded.next_attempt_at,
                   last_error = excluded.last_error, parked = excluded.parked
                 RETURNING *`,
                'wf_upsert',
              )
              .get<Record<string, unknown>>(i.item_id, i.stage, attempts, nextAt, i.error, parked)!,
          );
        })(),
      );
    },

    async clearWorkFailure(itemId: string, stage: WorkStage): Promise<void> {
      db.prepare('DELETE FROM work_failures WHERE item_id = ? AND stage = ?', 'wf_clear').run(
        itemId,
        stage,
      );
      afterWrite?.();
    },

    async listWorkFailures(f?: {
      readonly stage?: WorkStage;
      readonly parked?: boolean;
      readonly limit?: number;
    }): Promise<readonly WorkFailure[]> {
      const { where, params } = whereEq([
        ['stage', f?.stage],
        ['parked', f?.parked !== undefined ? (f.parked ? 1 : 0) : undefined],
      ]);
      return db
        .prepare(
          `SELECT * FROM work_failures ${where} ORDER BY next_attempt_at ASC LIMIT ?`,
          'wf_list',
        )
        .all<Record<string, unknown>>(...params, Math.max(1, f?.limit ?? limits.LIST_MAX_LIMIT))
        .map(mapWorkFailure);
    },

    async recordChange(i: RecordChangeInput): Promise<Change> {
      return written(
        db
          .prepare(
            `INSERT INTO changes(id, actor, op, target_kind, target_id, before_json, after_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
            'change_ins',
          )
          .get<Change>(
            i.id ?? randomUUID(),
            i.actor,
            i.op,
            i.target_kind,
            i.target_id,
            i.before_json,
            i.after_json,
            Date.now(),
          )!,
      );
    },

    async getChange(id: string): Promise<Change | null> {
      return db.prepare('SELECT * FROM changes WHERE id = ?', 'change_get').get<Change>(id) ?? null;
    },

    async getLatestUndoableChange(): Promise<Change | null> {
      return (
        db
          .prepare(
            'SELECT * FROM changes WHERE undone_at IS NULL ORDER BY created_at DESC LIMIT 1',
            'change_latest',
          )
          .get<Change>() ?? null
      );
    },

    async markChangeUndone(id: string, undoneAt: number): Promise<Change> {
      const row = db
        .prepare('UPDATE changes SET undone_at = ? WHERE id = ? RETURNING *', 'change_undo')
        .get<Change>(undoneAt, id);
      if (!row) throw new Error(`Change not found: ${id}`);
      return written(row);
    },

    async listChanges(limit = limits.LIST_DEFAULT_LIMIT): Promise<readonly Change[]> {
      return db
        .prepare('SELECT * FROM changes ORDER BY created_at DESC LIMIT ?', 'change_list')
        .all<Change>(Math.max(1, limit));
    },

    async recordSpending(i: RecordSpendingInput): Promise<Spending> {
      return written(
        db
          .prepare(
            `INSERT INTO spending(id, bucket, job, model_short_name, day_utc, cost_microusd, units, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
            'spend_ins',
          )
          .get<Spending>(
            i.id ?? randomUUID(),
            i.bucket,
            i.job ?? null,
            i.model_short_name ?? null,
            i.day_utc,
            i.cost_microusd,
            i.units ?? 0,
            Date.now(),
          )!,
      );
    },

    async getDailySpending(bucket: string, dayUtc: string) {
      const row = db
        .prepare(
          'SELECT COALESCE(SUM(cost_microusd), 0) AS m, COALESCE(SUM(units), 0) AS u FROM spending WHERE bucket = ? AND day_utc = ?',
          'spend_day',
        )
        .get<{ m: number; u: number }>(bucket, dayUtc);
      return {
        bucket,
        day_utc: dayUtc,
        total_microusd: Number(row?.m ?? 0),
        total_units: Number(row?.u ?? 0),
      };
    },

    async listSpending(f?: {
      readonly bucket?: string;
      readonly day_utc?: string;
      readonly limit?: number;
    }): Promise<readonly Spending[]> {
      const { where, params } = whereEq([
        ['bucket', f?.bucket],
        ['day_utc', f?.day_utc],
      ]);
      return db
        .prepare(`SELECT * FROM spending ${where} ORDER BY created_at DESC LIMIT ?`, 'spend_list')
        .all<Spending>(...params, Math.max(1, f?.limit ?? limits.LIST_MAX_LIMIT));
    },
  };
}
