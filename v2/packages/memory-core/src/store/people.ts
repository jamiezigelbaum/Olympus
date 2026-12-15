// Strong/weak identity keys and atomic `joinPeople` (L0 Amendment 25, part B; rulings-1213 §2, §5).

import { randomUUID } from 'node:crypto';
import type { IdentityKey, JoinPeopleResult, UpsertIdentityInput } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import {
  IDENTITY_NAME_SOURCE_ORDER,
  LINK_REASON_CODES,
  STRONG_IDENTITY_KINDS,
  isStrongIdentityKind,
  type Identity,
  type IdentityNameSource,
  type LinkReasonCode,
} from '../types.ts';
import { walkKeysetPages, type SqliteDatabase } from './driver.ts';
import { assertClosedCode, IDENTITY_NAME_SOURCE_RANK_SQL, mapIdentity } from './helpers.ts';
import { mergeTargetRules, recomputeByWhere, targetSelector } from './rules.ts';

const REFRESH_PERSON_NAME_SQL = `UPDATE people
  SET display_name = COALESCE(
    (SELECT display_name FROM identities
     WHERE person_id = people.id
       AND display_name IS NOT NULL AND TRIM(display_name) != ''
     ORDER BY (${IDENTITY_NAME_SOURCE_RANK_SQL}) DESC, created_at ASC, rowid ASC
     LIMIT 1),
    display_name
  ),
  updated_at = ?
  WHERE id = ? AND is_owner = 0`;

function refreshPersonDisplayName(db: SqliteDatabase, personId: string, now: number): void {
  db.prepare(REFRESH_PERSON_NAME_SQL, 'person_refresh_name').run(now, personId);
}

const STRONG_KINDS_SQL = STRONG_IDENTITY_KINDS.map((k) => `'${k.replace(/'/g, "''")}'`).join(', ');
const FIND_STRONG_IDENTITY_SQL = `SELECT * FROM identities WHERE kind IN (${STRONG_KINDS_SQL}) AND kind = ? AND value_norm = ?`;
const FIND_WEAK_IDENTITY_SQL = `SELECT * FROM identities WHERE kind NOT IN (${STRONG_KINDS_SQL}) AND source = ? AND kind = ? AND value_norm = ?`;

export function findIdentityRowByKey(
  db: SqliteDatabase,
  key: IdentityKey,
): Record<string, unknown> | undefined {
  if (isStrongIdentityKind(key.kind)) {
    return db
      .prepare(FIND_STRONG_IDENTITY_SQL, 'id_find_strong')
      .get<Record<string, unknown>>(key.kind, key.value_norm);
  }
  return db
    .prepare(FIND_WEAK_IDENTITY_SQL, 'id_find_weak')
    .get<Record<string, unknown>>(key.source, key.kind, key.value_norm);
}

export function findIdentityByKey(db: SqliteDatabase, key: IdentityKey): Identity | null {
  const row = findIdentityRowByKey(db, key);
  return row ? mapIdentity(row) : null;
}

export function applyUpsertIdentity(db: SqliteDatabase, i: UpsertIdentityInput): Identity {
  assertClosedCode(i.link_reason, LINK_REASON_CODES, 'link_reason');
  const now = Date.now();
  const hasName = i.display_name != null && i.display_name.trim().length > 0;
  const nextName = hasName ? i.display_name! : null;
  const nextSource: IdentityNameSource = hasName ? (i.name_source ?? 'raw') : 'raw';
  const nextRank = hasName ? IDENTITY_NAME_SOURCE_ORDER.indexOf(nextSource) : -1;

  const row = db.transaction(() => {
    const existing = findIdentityRowByKey(db, {
      kind: i.kind,
      value_norm: i.value_norm,
      source: i.source,
    });
    if (existing) {
      const exHasName =
        existing.display_name != null && String(existing.display_name).trim().length > 0;
      const exRank = exHasName
        ? IDENTITY_NAME_SOURCE_ORDER.indexOf(existing.name_source as IdentityNameSource)
        : -1;
      const replaceName = hasName && nextRank >= exRank;
      const updated = db
        .prepare(
          `UPDATE identities SET
             display_name = ?,
             name_source = ?,
             is_shared = CASE WHEN ? = 1 THEN ? ELSE is_shared END,
             link_reason = ?,
             updated_at = ?
           WHERE id = ? RETURNING *`,
          'identity_update_existing',
        )
        .get<Record<string, unknown>>(
          replaceName ? nextName : exHasName ? String(existing.display_name) : null,
          replaceName ? nextSource : exHasName ? String(existing.name_source) : 'raw',
          i.is_shared !== undefined ? 1 : 0,
          i.is_shared ? 1 : 0,
          i.link_reason,
          now,
          String(existing.id),
        )!;
      refreshPersonDisplayName(db, String(existing.person_id), now);
      return updated;
    }
    const inserted = db
      .prepare(
        `INSERT INTO identities(id, person_id, kind, value_norm, display_name, name_source,
           is_shared, link_reason, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        'identity_insert',
      )
      .get<Record<string, unknown>>(
        i.id ?? randomUUID(),
        i.person_id,
        i.kind,
        i.value_norm,
        nextName,
        nextSource,
        i.is_shared ? 1 : 0,
        i.link_reason,
        i.source,
        now,
        now,
      )!;
    refreshPersonDisplayName(db, i.person_id, now);
    return inserted;
  })();
  return mapIdentity(row);
}

function replacePersonIdInJsonValue(
  value: unknown,
  fromId: string,
  intoId: string,
): { readonly next: unknown; readonly changed: boolean } {
  if (typeof value === 'string') {
    return value === fromId ? { next: intoId, changed: true } : { next: value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((entry) => {
      const res = replacePersonIdInJsonValue(entry, fromId, intoId);
      if (res.changed) changed = true;
      return res.next;
    });
    return { next, changed };
  }
  if (value !== null && typeof value === 'object') {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const res = replacePersonIdInJsonValue(v, fromId, intoId);
      if (res.changed) changed = true;
      out[k] = res.next;
    }
    return { next: out, changed };
  }
  return { next: value, changed: false };
}

function mergePersonRules(
  db: SqliteDatabase,
  limits: Limits,
  fromPersonId: string,
  intoPersonId: string,
  now: number,
): void {
  mergeTargetRules(db, 'person', intoPersonId, fromPersonId, now);

  // Rewrite references to `fromPersonId` inside `person_about` / `person_correction` in pages.
  const pageStmt = db.prepare(
    `SELECT rowid AS _rowid, id, value_json FROM owner_rules
     WHERE rule_kind IN ('person_about','person_correction')
       AND INSTR(value_json, ?) > 0
       AND rowid > ?
     ORDER BY rowid ASC
     LIMIT ?`,
    'join_p_rules_embedded_page',
  );
  const updVal = db.prepare(
    'UPDATE owner_rules SET value_json = ?, updated_at = ? WHERE id = ?',
    'join_p_rule_val',
  );
  walkKeysetPages<{ _rowid: number | bigint; id: string; value_json: string }>(
    pageStmt,
    limits.STORE_PAGE_ROWS,
    0,
    (last) => Number(last._rowid),
    (cursor, lim) => [fromPersonId, cursor, lim],
    (rows) => {
      for (const r of rows) {
        try {
          const parsed = JSON.parse(r.value_json) as unknown;
          const rewritten = replacePersonIdInJsonValue(parsed, fromPersonId, intoPersonId);
          if (rewritten.changed) {
            updVal.run(JSON.stringify(rewritten.next), now, r.id);
          }
        } catch {
          // Leave unparseable JSON untouched.
        }
      }
    },
  );
}

export function applyJoinPeople(
  db: SqliteDatabase,
  limits: Limits,
  fromPersonId: string,
  intoPersonId: string,
  _reason: LinkReasonCode,
): JoinPeopleResult {
  if (fromPersonId === intoPersonId) {
    return { status: 'same' };
  }
  const now = Date.now();
  return db.transaction<JoinPeopleResult>(() => {
    const getPerson = db.prepare(
      'SELECT id, is_owner, is_exchanged FROM people WHERE id = ?',
      'join_p_get',
    );
    const fromRow = getPerson.get<{ id: string; is_owner: number; is_exchanged: number }>(
      fromPersonId,
    );
    const intoRow = getPerson.get<{ id: string; is_owner: number; is_exchanged: number }>(
      intoPersonId,
    );
    if (!fromRow || !intoRow) {
      return { status: 'refused', reason: 'not_found' };
    }
    if (Number(fromRow.is_owner) === 1) {
      return { status: 'refused', reason: 'from_is_owner' };
    }
    const [ea, eb] =
      fromPersonId < intoPersonId ? [fromPersonId, intoPersonId] : [intoPersonId, fromPersonId];
    const excl = db
      .prepare(
        'SELECT 1 AS ok FROM people_exclusions WHERE person_a_id = ? AND person_b_id = ?',
        'join_p_excl_chk',
      )
      .get<{ ok: number }>(ea, eb);
    if (excl) {
      return { status: 'refused', reason: 'excluded' };
    }

    db.prepare(
      'UPDATE identities SET person_id = ?, updated_at = ? WHERE person_id = ?',
      'join_p_move_ids',
    ).run(intoPersonId, now, fromPersonId);
    refreshPersonDisplayName(db, intoPersonId, now);

    db.prepare(
      `INSERT OR IGNORE INTO item_people(item_id, person_id, role, created_at)
       SELECT item_id, ?, role, created_at FROM item_people WHERE person_id = ?`,
      'join_p_move_ip',
    ).run(intoPersonId, fromPersonId);
    db.prepare('DELETE FROM item_people WHERE person_id = ?', 'join_p_del_ip').run(fromPersonId);

    db.prepare(
      `INSERT INTO conversation_participants(conversation_id, person_id, role, source, updated_at, joined_at)
       SELECT conversation_id, ?, role, source, updated_at, joined_at
       FROM conversation_participants
       WHERE person_id = ?
       ON CONFLICT(conversation_id, person_id) DO UPDATE SET
         role = CASE
           WHEN (CASE excluded.role WHEN 'owner' THEN 3 WHEN 'admin' THEN 2 ELSE 1 END)
              > (CASE conversation_participants.role WHEN 'owner' THEN 3 WHEN 'admin' THEN 2 ELSE 1 END)
             THEN excluded.role
           ELSE conversation_participants.role
         END,
         source = CASE
           WHEN conversation_participants.source = 'roster' OR excluded.source = 'roster'
             THEN 'roster'
           ELSE 'observed'
         END,
         updated_at = MAX(conversation_participants.updated_at, excluded.updated_at),
         joined_at = CASE
           WHEN conversation_participants.joined_at IS NOT NULL AND excluded.joined_at IS NOT NULL
             THEN MIN(conversation_participants.joined_at, excluded.joined_at)
           ELSE COALESCE(conversation_participants.joined_at, excluded.joined_at)
         END`,
      'join_p_move_cp',
    ).run(intoPersonId, fromPersonId);
    db.prepare('DELETE FROM conversation_participants WHERE person_id = ?', 'join_p_del_cp').run(
      fromPersonId,
    );

    db.prepare(
      `INSERT OR IGNORE INTO people_exclusions(person_a_id, person_b_id, created_at)
       SELECT CASE WHEN ? < other_id THEN ? ELSE other_id END,
              CASE WHEN ? < other_id THEN other_id ELSE ? END,
              created_at
       FROM (
         SELECT CASE WHEN person_a_id = ? THEN person_b_id ELSE person_a_id END AS other_id,
                created_at
         FROM people_exclusions
         WHERE person_a_id = ? OR person_b_id = ?
       )
       WHERE other_id != ?`,
      'join_p_excl_move',
    ).run(
      intoPersonId,
      intoPersonId,
      intoPersonId,
      intoPersonId,
      fromPersonId,
      fromPersonId,
      fromPersonId,
      intoPersonId,
    );
    db.prepare(
      'DELETE FROM people_exclusions WHERE person_a_id = ? OR person_b_id = ?',
      'join_p_excl_del',
    ).run(fromPersonId, fromPersonId);

    mergePersonRules(db, limits, fromPersonId, intoPersonId, now);

    if (Number(fromRow.is_exchanged) === 1 && Number(intoRow.is_exchanged) === 0) {
      db.prepare(
        'UPDATE people SET is_exchanged = 1, updated_at = ? WHERE id = ?',
        'join_p_exch',
      ).run(now, intoPersonId);
    }

    db.prepare('DELETE FROM people WHERE id = ?', 'join_p_del_from').run(fromPersonId);

    const sel = targetSelector('person', intoPersonId);
    const affected = recomputeByWhere(db, limits, sel.sql, sel.params, now);
    return { status: 'joined', affected_item_count: affected };
  })();
}
