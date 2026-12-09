// Strong/weak identity keys and atomic `joinPeople` (L0 Amendment 25, part B; rulings-1213 §2, §5).

import { randomUUID } from 'node:crypto';
import type { IdentityKey, JoinPeopleResult, UpsertIdentityInput } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import {
  IDENTITY_NAME_SOURCE_ORDER,
  LEVEL_PRIVATE,
  LINK_REASON_CODES,
  isStrongIdentityKind,
  type Identity,
  type IdentityNameSource,
  type LinkReasonCode,
} from '../types.ts';
import { walkKeysetPages, type SqliteDatabase } from './driver.ts';
import { assertClosedCode, IDENTITY_NAME_SOURCE_RANK_SQL, mapIdentity } from './helpers.ts';
import { recomputeByWhere, targetSelector } from './rules.ts';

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

export function findIdentityRowByKey(
  db: SqliteDatabase,
  key: IdentityKey,
): Record<string, unknown> | undefined {
  if (isStrongIdentityKind(key.kind)) {
    return db
      .prepare('SELECT * FROM identities WHERE kind = ? AND value_norm = ?', 'id_find_strong')
      .get<Record<string, unknown>>(key.kind, key.value_norm);
  }
  return db
    .prepare(
      'SELECT * FROM identities WHERE source = ? AND kind = ? AND value_norm = ?',
      'id_find_weak',
    )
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

const RANK_SQL = (col: string): string =>
  `CASE WHEN ${col} IS NULL THEN 1 WHEN ${col} = ${LEVEL_PRIVATE} THEN 0 ELSE ${col} END`;

function mergePersonRules(
  db: SqliteDatabase,
  limits: Limits,
  fromPersonId: string,
  intoPersonId: string,
  now: number,
): void {
  // 1. If `from` has no tier rule and `into` has a Private rule, no-rule (rank 1) wins over Private (0).
  db.prepare(
    `DELETE FROM owner_rules
     WHERE target_kind = 'person' AND target_id = ? AND rule_kind = 'tier'
       AND tier = ${LEVEL_PRIVATE}
       AND NOT EXISTS (
         SELECT 1 FROM owner_rules f
         WHERE f.target_kind = 'person' AND f.target_id = ? AND f.rule_kind = 'tier'
       )`,
    'join_p_tier_drop_priv',
  ).run(intoPersonId, fromPersonId);

  // 2. If both have a tier rule and `from` outranks `into`, raise `into` from `from`.
  db.prepare(
    `UPDATE owner_rules
     SET tier = (SELECT f.tier FROM owner_rules f
                 WHERE f.target_kind = 'person' AND f.target_id = ? AND f.rule_kind = 'tier'),
         value_json = (SELECT f.value_json FROM owner_rules f
                       WHERE f.target_kind = 'person' AND f.target_id = ? AND f.rule_kind = 'tier'),
         source_origin = (SELECT f.source_origin FROM owner_rules f
                          WHERE f.target_kind = 'person' AND f.target_id = ? AND f.rule_kind = 'tier'),
         updated_at = ?
     WHERE target_kind = 'person' AND target_id = ? AND rule_kind = 'tier'
       AND EXISTS (
         SELECT 1 FROM owner_rules f
         WHERE f.target_kind = 'person' AND f.target_id = ? AND f.rule_kind = 'tier'
           AND ${RANK_SQL('f.tier')} > ${RANK_SQL('owner_rules.tier')}
       )`,
    'join_p_tier_raise',
  ).run(fromPersonId, fromPersonId, fromPersonId, now, intoPersonId, fromPersonId);

  // 3. If only `from` has a tier rule and it outranks no-rule (> Private), move it to `into`.
  db.prepare(
    `UPDATE owner_rules SET target_id = ?, updated_at = ?
     WHERE target_kind = 'person' AND target_id = ? AND rule_kind = 'tier'
       AND tier IS NOT NULL AND tier > ${LEVEL_PRIVATE}
       AND NOT EXISTS (
         SELECT 1 FROM owner_rules s
         WHERE s.target_kind = 'person' AND s.target_id = ? AND s.rule_kind = 'tier'
       )`,
    'join_p_tier_move',
  ).run(intoPersonId, now, fromPersonId, intoPersonId);

  // 4. Move non-tier person rules when `into` does not already hold that `rule_kind`.
  db.prepare(
    `UPDATE owner_rules SET target_id = ?, updated_at = ?
     WHERE target_kind = 'person' AND target_id = ? AND rule_kind != 'tier'
       AND NOT EXISTS (
         SELECT 1 FROM owner_rules s
         WHERE s.target_kind = 'person' AND s.target_id = ? AND s.rule_kind = owner_rules.rule_kind
       )`,
    'join_p_other_move',
  ).run(intoPersonId, now, fromPersonId, intoPersonId);

  // 5. Remove any remaining rules targeting `fromPersonId`.
  db.prepare(
    "DELETE FROM owner_rules WHERE target_kind = 'person' AND target_id = ?",
    'join_p_rule_del',
  ).run(fromPersonId);

  // 6. Rewrite references to `fromPersonId` inside `person_about` / `person_correction` in pages.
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
