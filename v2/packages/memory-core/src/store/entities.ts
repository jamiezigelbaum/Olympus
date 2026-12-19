// Non-item entity CRUD, derived queue queries (Plan 3.2, R9, P21, Fix 3), changes, and spending.

import { randomUUID } from 'node:crypto';
import type {
  AccountHealthPatch,
  IdentityKey,
  JoinPeopleResult,
  NextPendingWorkOptions,
  PendingJudgeScope,
  PendingWorkItem,
  RecordSpendingInput,
  RecordWorkFailureInput,
  UpsertAccountInput,
  UpsertConversationInput,
  UpsertConversationParticipantsInput,
  UpsertIdentityInput,
  UpsertPersonInput,
} from '../contracts/store.ts';
import { JUDGE_SHORT_ITEM_MAX_CHARS } from '../contracts/store-types.ts';
import type { Limits } from '../limits.ts';
import {
  ACCOUNT_ERROR_CODES,
  LEVEL_SECRET,
  WORK_FAILURE_CODES,
  type Account,
  type AccountStatus,
  type Conversation,
  type Identity,
  type LinkReasonCode,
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
import { walkKeysetPages, type SqliteDatabase } from './driver.ts';
import {
  applyUpsertConversation,
  applyUpsertConversationParticipants,
  resolveConversationByExternalId,
} from './conversations.ts';
import { placeholders, whereEq } from './filters.ts';
import { createStoreFolders } from './folders.ts';
import {
  assertClosedCode,
  assertWithinLimit,
  decodeCursor,
  encodeCursor,
  mapIdentity,
  mapPerson,
  mapWorkFailure,
  parseItemOriginal,
} from './helpers.ts';
import { applyJoinPeople, applyUpsertIdentity, findIdentityByKey } from './people.ts';

function readActiveIndexVersion(db: SqliteDatabase): string | null {
  const row = db
    .prepare('SELECT index_version FROM embed_active_version WHERE id = 1', 'embed_ver_get')
    .get<{ index_version: string | null }>();
  return row?.index_version ?? null;
}

function setActiveEmbedVersion(
  db: SqliteDatabase,
  version: string,
  readonly: boolean,
): { readonly changed: boolean; readonly embed_owed: number } {
  if (readonly) {
    throw new Error('Cannot set active index version on a read-only store');
  }
  if (readActiveIndexVersion(db) === version) {
    return { changed: false, embed_owed: 0 };
  }
  return db.transaction(() => {
    if (readActiveIndexVersion(db) === version) {
      return { changed: false, embed_owed: 0 };
    }
    db.prepare(
      'UPDATE embed_active_version SET index_version = ? WHERE id = 1',
      'embed_ver_set',
    ).run(version);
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
               AND c.index_version = ?
           )
           OR EXISTS (
             SELECT 1 FROM chunk_members cm JOIN chunks c ON c.id = cm.chunk_id
             WHERE cm.item_id = i.id AND c.embedding IS NULL
               AND c.index_version = ?
           )
         )`,
      'embed_owed_rebuild',
    ).run(version, version);
    const totalRow = db
      .prepare(
        `SELECT (
           (SELECT COUNT(*) FROM work_owed WHERE stage = 'embed')
           + (SELECT COUNT(*) FROM embed_rechunk_owed r
              WHERE NOT EXISTS (
                SELECT 1 FROM work_owed w
                WHERE w.stage = 'embed' AND w.item_id = r.item_id
              ))
         ) AS cnt`,
        'embed_owed_count',
      )
      .get<{ cnt: number }>();
    return { changed: true, embed_owed: Number(totalRow?.cnt ?? 0) };
  })();
}

export function createStoreEntities(
  db: SqliteDatabase,
  limits: Limits,
  afterWrite?: () => void,
  readonly = false,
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
      const prefix = where ? `${where} AND` : 'WHERE';
      const stmt = db.prepare(
        `SELECT * FROM accounts ${prefix} (? = 1 OR created_at > ? OR (created_at = ? AND id > ?))
         ORDER BY created_at ASC, id ASC LIMIT ?`,
        'acct_list',
      );
      const out: Account[] = [];
      walkKeysetPages<Account, readonly [number, number, string]>(
        stmt,
        limits.STORE_PAGE_ROWS,
        [1, 0, ''],
        (last) => [0, last.created_at, last.id],
        ([first, ts, id], lim) => [...params, first, ts, ts, id, lim],
        (rows) => {
          out.push(...rows);
        },
      );
      return out;
    },

    async updateAccountHealth(id: string, patch: AccountHealthPatch): Promise<Account> {
      if (patch.last_error !== undefined && patch.last_error !== null) {
        assertClosedCode(patch.last_error, ACCOUNT_ERROR_CODES, 'account last_error');
      }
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

    async renameAccount(id: string, displayName: string): Promise<Account | null> {
      const trimmed = displayName.trim();
      if (!trimmed) throw new Error('Account display_name must be non-empty');
      const row = db
        .prepare(
          'UPDATE accounts SET display_name = ?, updated_at = ? WHERE id = ? RETURNING *',
          'acct_rename',
        )
        .get<Account>(trimmed, Date.now(), id);
      return row ? written(row) : null;
    },

    async upsertConversation(i: UpsertConversationInput): Promise<Conversation> {
      return written(applyUpsertConversation(db, limits, i));
    },

    async upsertConversationParticipants(i: UpsertConversationParticipantsInput): Promise<void> {
      applyUpsertConversationParticipants(db, i);
      afterWrite?.();
    },

    async findConversation(accountId: string, externalId: string): Promise<Conversation | null> {
      return resolveConversationByExternalId(db, accountId, externalId)?.conversation ?? null;
    },

    ...createStoreFolders(db, limits, written, readonly),

    async upsertPerson(i: UpsertPersonInput): Promise<Person> {
      const now = Date.now();
      return written(
        mapPerson(
          db
            .prepare(
              `INSERT INTO people(id, display_name, is_owner, is_exchanged, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 display_name = CASE WHEN people.is_owner = 1 OR (? = 1 AND excluded.is_owner = 1)
                   THEN excluded.display_name ELSE people.display_name END,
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
              i.is_owner !== undefined ? 1 : 0,
              i.is_exchanged !== undefined ? 1 : 0,
            )!,
        ),
      );
    },

    async renamePerson(personId: string, displayName: string): Promise<Person | null> {
      const trimmed = displayName.trim();
      if (!trimmed) throw new Error('Person display_name must be non-empty');
      const row = db
        .prepare(
          'UPDATE people SET display_name = ?, updated_at = ? WHERE id = ? RETURNING *',
          'person_rename',
        )
        .get<Record<string, unknown>>(trimmed, Date.now(), personId);
      return row ? written(mapPerson(row)) : null;
    },

    async upsertIdentity(i: UpsertIdentityInput): Promise<Identity> {
      return written(applyUpsertIdentity(db, i));
    },

    async findIdentity(key: IdentityKey): Promise<Identity | null> {
      return findIdentityByKey(db, key);
    },

    async joinPeople(
      fromPersonId: string,
      intoPersonId: string,
      reason: LinkReasonCode,
    ): Promise<JoinPeopleResult> {
      const result = applyJoinPeople(db, limits, fromPersonId, intoPersonId, reason);
      if (result.status === 'joined') {
        afterWrite?.();
      }
      return result;
    },

    async getPersonWithIdentities(personId: string) {
      const row = db
        .prepare('SELECT * FROM people WHERE id = ?', 'person_get')
        .get<Record<string, unknown>>(personId);
      if (!row) return null;
      const capPlusOne = limits.TOTAL_MATCHING_CAP + 1;
      const rows = db
        .prepare(
          'SELECT * FROM identities WHERE person_id = ? ORDER BY created_at ASC LIMIT ?',
          'id_by_p',
        )
        .all<Record<string, unknown>>(capPlusOne, personId, capPlusOne);
      assertWithinLimit(rows.length, 'TOTAL_MATCHING_CAP', limits);
      return { person: mapPerson(row), identities: rows.map(mapIdentity) };
    },

    async ensureOwnerPerson(): Promise<Person> {
      const existing = db
        .prepare('SELECT * FROM people WHERE is_owner = 1 LIMIT 1', 'person_get_owner')
        .get<Record<string, unknown>>();
      if (existing) return mapPerson(existing);
      if (readonly) {
        throw new Error('Cannot create owner person on a read-only store');
      }
      const row = db.transaction(() => {
        const inside = db
          .prepare('SELECT * FROM people WHERE is_owner = 1 LIMIT 1', 'person_get_owner')
          .get<Record<string, unknown>>();
        if (inside) return inside;
        const now = Date.now();
        return db
          .prepare(
            `INSERT INTO people(id, display_name, is_owner, is_exchanged, created_at, updated_at)
             VALUES (?, 'You', 1, 1, ?, ?) RETURNING *`,
            'person_insert_owner',
          )
          .get<Record<string, unknown>>(randomUUID(), now, now)!;
      })();
      return written(mapPerson(row));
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
      const capPlusOne = limits.TOTAL_MATCHING_CAP + 1;
      const rows = db
        .prepare(
          'SELECT * FROM people_exclusions WHERE person_a_id = ? OR person_b_id = ? ORDER BY created_at ASC LIMIT ?',
          'excl_list',
        )
        .all<PeopleExclusion>(capPlusOne, personId, personId, capPlusOne);
      assertWithinLimit(rows.length, 'TOTAL_MATCHING_CAP', limits);
      return rows;
    },

    async listOwnerRules(
      f: {
        readonly target_kind?: OwnerRuleTargetKind;
        readonly target_id?: string;
        readonly rule_kind?: OwnerRuleKind;
        readonly exclude_source_origin?: string;
      } | null,
      page: { readonly limit: number; readonly cursor?: string },
    ): Promise<{ readonly rules: readonly OwnerRule[]; readonly next_cursor: string | null }> {
      assertWithinLimit(page.limit, 'STORE_PAGE_ROWS', limits);
      const lim = Math.max(1, Math.floor(page.limit));
      const afterId = page.cursor ? decodeCursor<{ i: string }>(page.cursor).i : null;
      const { where, params } = whereEq([
        ['target_kind', f?.target_kind],
        ['target_id', f?.target_id],
        ['rule_kind', f?.rule_kind],
      ]);
      const conds: string[] = [];
      if (where) conds.push(where.slice('WHERE '.length));
      if (f?.exclude_source_origin) {
        conds.push('source_origin != ?');
        params.push(f.exclude_source_origin);
      }
      if (afterId !== null) {
        conds.push('id > ?');
        params.push(afterId);
      }
      const clause = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
      const rows = db
        .prepare(`SELECT * FROM owner_rules ${clause} ORDER BY id ASC LIMIT ?`, 'rule_list_page')
        .all<OwnerRule>(lim + 1, ...params, lim + 1);
      const hasMore = rows.length > lim;
      const rules = hasMore ? rows.slice(0, lim) : rows;
      const next_cursor =
        hasMore && rules.length > 0 ? encodeCursor({ i: rules[rules.length - 1]!.id }) : null;
      return { rules, next_cursor };
    },

    async getActiveIndexVersion(): Promise<string | null> {
      return readActiveIndexVersion(db);
    },

    async setActiveIndexVersion(
      version: string,
    ): Promise<{ readonly changed: boolean; readonly embed_owed: number }> {
      const res = setActiveEmbedVersion(db, version, readonly);
      if (res.changed) afterWrite?.();
      return res;
    },

    async nextPendingWork(
      stage: WorkStage,
      opts: NextPendingWorkOptions,
    ): Promise<readonly PendingWorkItem[]> {
      if (stage === 'embed' && readActiveIndexVersion(db) === null) return [];
      const limit = Math.max(1, opts.limit);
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
      const cols = `i.id, i.account_id, i.source, i.media_kind, i.body_hash, i.authored_at, i.saved_at${stage === 'extract' ? ', i.original' : ''}`;
      const extractLane = stage === 'extract' ? opts.extract_lane : undefined;
      const extractLanePred =
        extractLane === 'fast'
          ? "AND i.media_kind NOT IN ('image', 'audio')"
          : extractLane === 'media'
            ? "AND i.media_kind IN ('image', 'audio')"
            : '';
      const out: PendingWorkItem[] = [];
      const seen = new Set<string>();
      if (opts.priority_item_ids?.length) {
        const pids = opts.priority_item_ids;
        const ph = placeholders(pids.length);
        const pRows =
          stage === 'embed'
            ? db
                .prepare(
                  `WITH owed(item_id, sort_ts) AS (
                     SELECT item_id, sort_ts FROM work_owed
                     WHERE stage = 'embed' AND item_id IN (${ph}) AND parked = 0 AND ready_at <= ?
                     UNION
                     SELECT item_id, sort_ts FROM embed_rechunk_owed
                     WHERE item_id IN (${ph}) AND parked = 0 AND ready_at <= ?
                   )
                   SELECT ${cols} FROM owed JOIN items i ON i.id = owed.item_id
                   ORDER BY owed.sort_ts DESC, owed.item_id DESC LIMIT ?`,
                  'queue_priority_embed',
                )
                .all<Record<string, unknown>>(
                  limit,
                  ...pids,
                  opts.now_ms,
                  ...pids,
                  opts.now_ms,
                  limit,
                )
            : db
                .prepare(
                  `SELECT ${cols} FROM work_owed w JOIN items i ON i.id = w.item_id
                   WHERE w.stage = ? AND w.item_id IN (${ph}) AND w.parked = 0 AND w.ready_at <= ?
                     ${extractLanePred}
                   ORDER BY w.sort_ts DESC, w.item_id DESC LIMIT ?`,
                  extractLane ? `queue_priority_${extractLane}` : 'queue_priority',
                )
                .all<Record<string, unknown>>(limit, stage, ...pids, opts.now_ms, limit);
        for (const r of pRows) {
          const item = mapRow(r, true);
          seen.add(item.item_id);
          out.push(item);
        }
        if (out.length >= limit) return out;
      }
      const fetchLimit = limit + seen.size;
      const sourceFilter = opts.source?.trim();
      const convFilter = opts.conversation_id?.trim();
      const accountFilter = opts.account_id?.trim();
      const judgeLane = stage === 'judge' ? opts.lane : undefined;
      const hasJudgeScope =
        stage === 'judge' && Boolean(convFilter || accountFilter || sourceFilter);
      let rows: Record<string, unknown>[];
      if (hasJudgeScope) {
        const laneClause =
          judgeLane === 'short'
            ? `AND (i.body_chars > ${JUDGE_SHORT_ITEM_MAX_CHARS}) = 0`
            : judgeLane === 'long'
              ? `AND (i.body_chars > ${JUDGE_SHORT_ITEM_MAX_CHARS}) = 1`
              : '';
        const baseJudgePred =
          `i.status = 'live' AND i.tier != ${LEVEL_SECRET} AND i.extract_status = 'ready' ` +
          "AND i.tier_source = 'pending' AND i.screened_hash = i.body_hash";
        const extraClauses: string[] = [];
        const params: (string | number)[] = [];
        let indexHint: string;
        let stmtTag: string;
        if (convFilter) {
          indexHint = 'idx_items_judge_conv_lane';
          stmtTag = 'queue_judge_by_conv';
          extraClauses.push('i.conversation_id = ?', 'i.conversation_id IS NOT NULL');
          params.push(convFilter);
          if (accountFilter) {
            extraClauses.push('i.account_id = ?');
            params.push(accountFilter);
          }
          if (sourceFilter) {
            extraClauses.push('i.source = ?');
            params.push(sourceFilter);
          }
        } else if (accountFilter) {
          indexHint = 'idx_items_judge_account_lane';
          stmtTag = 'queue_judge_by_account';
          extraClauses.push('i.account_id = ?');
          params.push(accountFilter);
          if (sourceFilter) {
            extraClauses.push('i.source = ?');
            params.push(sourceFilter);
          }
        } else {
          indexHint = 'idx_items_judge_source_lane';
          stmtTag = 'queue_judge_by_source';
          extraClauses.push('i.source = ?');
          params.push(sourceFilter!);
        }
        const laneTag = judgeLane ? `_${judgeLane}` : '';
        rows = db
          .prepare(
            `SELECT ${cols}
               FROM items i INDEXED BY ${indexHint}
               JOIN work_owed w ON w.stage = 'judge' AND w.item_id = i.id
              WHERE ${extraClauses.join(' AND ')}
                AND ${baseJudgePred}
                ${laneClause}
                AND w.parked = 0 AND w.ready_at <= ?
              ORDER BY COALESCE(i.authored_at, i.saved_at) DESC, i.id DESC
              LIMIT ?`,
            `${stmtTag}${laneTag}`,
          )
          .all<Record<string, unknown>>(fetchLimit, ...params, opts.now_ms, fetchLimit);
      } else if (stage === 'embed' && sourceFilter) {
        const hasAnyEmbed =
          Boolean(
            db
              .prepare(
                `SELECT 1 AS hit FROM work_owed INDEXED BY idx_work_owed_now
                  WHERE stage = 'embed' AND parked = 0 AND ready_at = 0 LIMIT 1`,
                'queue_embed_has_now',
              )
              .get(),
          ) ||
          Boolean(
            db
              .prepare(
                `SELECT 1 AS hit FROM work_owed INDEXED BY idx_work_owed_retry
                  WHERE stage = 'embed' AND parked = 0 AND ready_at > 0 AND ready_at <= ? LIMIT 1`,
                'queue_embed_has_retry',
              )
              .get(opts.now_ms),
          );
        if (!hasAnyEmbed) {
          rows = [];
        } else {
          // When the live embed queue is small (< STORE_PAGE_ROWS), drive from `work_owed`
          // instead of scanning a 700k-row per-source index on `items` just to discover 0 hits.
          const isLargeEmbedBacklog = Boolean(
            db
              .prepare(
                `SELECT 1 AS hit FROM work_owed INDEXED BY idx_work_owed_now
                  WHERE stage = 'embed' AND parked = 0 AND ready_at = 0
                  LIMIT 1 OFFSET ?`,
                'queue_embed_large_check',
              )
              .get(limits.STORE_PAGE_ROWS),
          );
          rows = isLargeEmbedBacklog
            ? db
                .prepare(
                  `SELECT ${cols}
                     FROM items i INDEXED BY idx_items_source_authored_dated
                     JOIN work_owed w ON w.stage = 'embed' AND w.item_id = i.id
                    WHERE i.source = ? AND i.status = 'live' AND i.tier != ${LEVEL_SECRET}
                      AND w.parked = 0 AND w.ready_at <= ?
                    ORDER BY (i.authored_at IS NULL) ASC, COALESCE(i.authored_at, i.saved_at) DESC, i.id DESC
                    LIMIT ?`,
                  'queue_embed_by_source',
                )
                .all<Record<string, unknown>>(fetchLimit, sourceFilter, opts.now_ms, fetchLimit)
            : db
                .prepare(
                  `WITH cand(item_id) AS (
                     SELECT item_id FROM work_owed INDEXED BY idx_work_owed_now
                     WHERE stage = 'embed' AND parked = 0 AND ready_at = 0
                     UNION ALL
                     SELECT item_id FROM work_owed INDEXED BY idx_work_owed_retry
                     WHERE stage = 'embed' AND parked = 0 AND ready_at > 0 AND ready_at <= ?
                   )
                   SELECT ${cols}
                     FROM cand
                     JOIN items i ON i.id = cand.item_id
                    WHERE i.source = ? AND i.status = 'live' AND i.tier != ${LEVEL_SECRET}
                    ORDER BY (i.authored_at IS NULL) ASC, COALESCE(i.authored_at, i.saved_at) DESC, i.id DESC
                    LIMIT ?`,
                  'queue_embed_by_source_small',
                )
                .all<Record<string, unknown>>(fetchLimit, opts.now_ms, sourceFilter, fetchLimit);
        }
      } else if (stage === 'embed') {
        rows = db
          .prepare(
            `WITH cand(item_id, sort_ts) AS (
               SELECT item_id, sort_ts FROM (
                 SELECT item_id, sort_ts FROM work_owed INDEXED BY idx_work_owed_now
                 WHERE stage = 'embed' AND parked = 0 AND ready_at = 0
                 ORDER BY sort_ts DESC, item_id DESC LIMIT ?
               )
               UNION
               SELECT item_id, sort_ts FROM work_owed INDEXED BY idx_work_owed_retry
               WHERE stage = 'embed' AND parked = 0 AND ready_at > 0 AND ready_at <= ?
               UNION
               SELECT item_id, sort_ts FROM (
                 SELECT item_id, sort_ts FROM embed_rechunk_owed INDEXED BY idx_embed_rechunk_owed_now
                 WHERE parked = 0 AND ready_at = 0
                 ORDER BY sort_ts DESC, item_id DESC LIMIT ?
               )
               UNION
               SELECT item_id, sort_ts FROM embed_rechunk_owed INDEXED BY idx_embed_rechunk_owed_retry
               WHERE parked = 0 AND ready_at > 0 AND ready_at <= ?
             )
             SELECT ${cols} FROM cand JOIN items i ON i.id = cand.item_id
             ORDER BY cand.sort_ts DESC, cand.item_id DESC LIMIT ?`,
            'queue_embed',
          )
          .all<Record<string, unknown>>(
            fetchLimit,
            fetchLimit,
            opts.now_ms,
            fetchLimit,
            opts.now_ms,
            fetchLimit,
          );
      } else if (stage === 'extract' && extractLane) {
        rows = db
          .prepare(
            `WITH cand(item_id, sort_ts) AS (
               SELECT item_id, sort_ts FROM (
                 SELECT w.item_id, w.sort_ts
                   FROM work_owed w INDEXED BY idx_work_owed_now
                   JOIN items i ON i.id = w.item_id
                  WHERE w.stage = 'extract' AND w.parked = 0 AND w.ready_at = 0
                    ${extractLanePred}
                  ORDER BY w.sort_ts DESC, w.item_id DESC LIMIT ?
               )
               UNION ALL
               SELECT w.item_id, w.sort_ts
                 FROM work_owed w INDEXED BY idx_work_owed_retry
                 JOIN items i ON i.id = w.item_id
                WHERE w.stage = 'extract' AND w.parked = 0 AND w.ready_at > 0 AND w.ready_at <= ?
                  ${extractLanePred}
             )
             SELECT ${cols} FROM cand JOIN items i ON i.id = cand.item_id
             ORDER BY cand.sort_ts DESC, cand.item_id DESC LIMIT ?`,
            `queue_extract_${extractLane}`,
          )
          .all<Record<string, unknown>>(fetchLimit, fetchLimit, opts.now_ms, fetchLimit);
      } else {
        rows = db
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
           SELECT ${cols} FROM cand JOIN items i ON i.id = cand.item_id
           ORDER BY cand.sort_ts DESC, cand.item_id DESC LIMIT ?`,
            `queue_${stage}`,
          )
          .all<Record<string, unknown>>(
            fetchLimit,
            stage,
            fetchLimit,
            stage,
            opts.now_ms,
            fetchLimit,
          );
      }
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

    async countPendingWork(stage: WorkStage): Promise<number> {
      if (stage === 'embed') {
        const row = db
          .prepare(
            `SELECT (
               (SELECT COUNT(*) FROM work_owed WHERE stage = 'embed' AND parked = 0)
               + (SELECT COUNT(*) FROM embed_rechunk_owed r
                  WHERE r.parked = 0 AND NOT EXISTS (
                    SELECT 1 FROM work_owed w
                    WHERE w.stage = 'embed' AND w.item_id = r.item_id AND w.parked = 0
                  ))
             ) AS cnt`,
            'queue_count_embed',
          )
          .get<{ cnt: number }>();
        return Number(row?.cnt ?? 0);
      }
      const row = db
        .prepare(
          'SELECT COUNT(*) AS cnt FROM work_owed WHERE stage = ? AND parked = 0',
          'queue_count_stage',
        )
        .get<{ cnt: number }>(stage);
      return Number(row?.cnt ?? 0);
    },

    async countPendingJudge(scope: PendingJudgeScope): Promise<number> {
      const convFilter = scope.conversation_id?.trim();
      const accountFilter = scope.account_id?.trim();
      const sourceFilter = scope.source?.trim();
      if (!convFilter && !accountFilter && !sourceFilter) {
        const row = db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM work_owed WHERE stage = 'judge' AND parked = 0",
            'queue_count_judge_all',
          )
          .get<{ cnt: number }>();
        return Number(row?.cnt ?? 0);
      }
      const baseJudgePred =
        `i.status = 'live' AND i.tier != ${LEVEL_SECRET} AND i.extract_status = 'ready' ` +
        "AND i.tier_source = 'pending' AND i.screened_hash = i.body_hash";
      const extraClauses: string[] = [];
      const params: string[] = [];
      let indexHint: string;
      let stmtTag: string;
      if (convFilter) {
        indexHint = 'idx_items_judge_conv_lane';
        stmtTag = 'queue_count_judge_conv';
        extraClauses.push('i.conversation_id = ?', 'i.conversation_id IS NOT NULL');
        params.push(convFilter);
        if (accountFilter) {
          extraClauses.push('i.account_id = ?');
          params.push(accountFilter);
        }
        if (sourceFilter) {
          extraClauses.push('i.source = ?');
          params.push(sourceFilter);
        }
      } else if (accountFilter) {
        indexHint = 'idx_items_judge_account_lane';
        stmtTag = 'queue_count_judge_acct';
        extraClauses.push('i.account_id = ?');
        params.push(accountFilter);
        if (sourceFilter) {
          extraClauses.push('i.source = ?');
          params.push(sourceFilter);
        }
      } else {
        indexHint = 'idx_items_judge_source_lane';
        stmtTag = 'queue_count_judge_src';
        extraClauses.push('i.source = ?');
        params.push(sourceFilter!);
      }
      const row = db
        .prepare(
          `SELECT COUNT(*) AS cnt
             FROM items i INDEXED BY ${indexHint}
             JOIN work_owed w ON w.stage = 'judge' AND w.item_id = i.id
            WHERE ${extraClauses.join(' AND ')}
              AND ${baseJudgePred}
              AND w.parked = 0`,
          stmtTag,
        )
        .get<{ cnt: number }>(...params);
      return Number(row?.cnt ?? 0);
    },

    async recordWorkFailure(i: RecordWorkFailureInput): Promise<WorkFailure> {
      assertClosedCode(i.error, WORK_FAILURE_CODES, 'work failure error');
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
      const requested = f?.limit ?? limits.LIST_MAX_LIMIT;
      assertWithinLimit(requested, 'LIST_MAX_LIMIT', limits);
      const bounded = Math.max(1, requested);
      const { where, params } = whereEq([
        ['stage', f?.stage],
        ['parked', f?.parked !== undefined ? (f.parked ? 1 : 0) : undefined],
      ]);
      return db
        .prepare(
          `SELECT * FROM work_failures ${where} ORDER BY next_attempt_at ASC, item_id ASC, stage ASC LIMIT ?`,
          'wf_list',
        )
        .all<Record<string, unknown>>(bounded, ...params, bounded)
        .map(mapWorkFailure);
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
      const bounded = Math.max(1, f?.limit ?? limits.LIST_MAX_LIMIT);
      return db
        .prepare(`SELECT * FROM spending ${where} ORDER BY created_at DESC LIMIT ?`, 'spend_list')
        .all<Spending>(bounded, ...params, bounded);
    },
  };
}
