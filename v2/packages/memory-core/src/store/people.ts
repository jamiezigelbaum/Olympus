// Strong/weak identity keys and atomic `joinPeople` (L0 Amendment 25, part B).

import { randomUUID } from 'node:crypto';
import type { IdentityKey, JoinPeopleResult, UpsertIdentityInput } from '../contracts/store.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_RESERVED_LOCAL,
  LEVEL_SECRET,
  LEVEL_SECURE,
  isStrongIdentityKind,
  type Identity,
  type Level,
  type OwnerRule,
  type PeopleExclusion,
} from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import { mapIdentity } from './helpers.ts';
import { recomputeByWhere, targetSelector } from './rules.ts';
import { createVectorOps, type VectorOps } from './vectors.ts';

const TIER_RANK_ORDER: readonly (Level | null)[] = [
  LEVEL_PRIVATE,
  null,
  LEVEL_SECURE,
  LEVEL_RESERVED_LOCAL,
  LEVEL_SECRET,
];

function tierRuleRank(tier: Level | null): number {
  return TIER_RANK_ORDER.indexOf(tier);
}

function tierOf(rule: OwnerRule | null): Level | null {
  if (!rule || rule.tier === null) return null;
  return Number(rule.tier) as Level;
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
  const now = Date.now();
  const row = db.transaction(() => {
    const existing = findIdentityRowByKey(db, {
      kind: i.kind,
      value_norm: i.value_norm,
      source: i.source,
    });
    if (existing) {
      return db
        .prepare(
          `UPDATE identities SET
             display_name = CASE WHEN ? = 1 THEN ? ELSE display_name END,
             name_source = COALESCE(?, name_source),
             is_shared = CASE WHEN ? = 1 THEN ? ELSE is_shared END,
             link_reason = ?,
             updated_at = ?
           WHERE id = ? RETURNING *`,
          'identity_update_existing',
        )
        .get<Record<string, unknown>>(
          i.display_name !== undefined ? 1 : 0,
          i.display_name ?? null,
          i.name_source ?? null,
          i.is_shared !== undefined ? 1 : 0,
          i.is_shared ? 1 : 0,
          i.link_reason,
          now,
          String(existing.id),
        )!;
    }
    return db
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
        i.display_name ?? null,
        i.name_source ?? 'raw',
        i.is_shared ? 1 : 0,
        i.link_reason,
        i.source,
        now,
        now,
      )!;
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
  fromPersonId: string,
  intoPersonId: string,
  now: number,
): void {
  const fromRules = db
    .prepare(
      "SELECT * FROM owner_rules WHERE target_kind = 'person' AND target_id = ?",
      'join_p_rules_from',
    )
    .all<OwnerRule>(fromPersonId);
  const intoTierRule =
    db
      .prepare(
        "SELECT * FROM owner_rules WHERE target_kind = 'person' AND target_id = ? AND rule_kind = 'tier'",
        'join_p_tier_into',
      )
      .get<OwnerRule>(intoPersonId) ?? null;
  const fromTierRule = fromRules.find((r) => r.rule_kind === 'tier') ?? null;

  const delRule = db.prepare('DELETE FROM owner_rules WHERE id = ?', 'join_p_rule_del');
  const moveRule = db.prepare(
    'UPDATE owner_rules SET target_id = ?, updated_at = ? WHERE id = ?',
    'join_p_rule_move',
  );
  const raiseRule = db.prepare(
    'UPDATE owner_rules SET tier = ?, value_json = ?, source_origin = ?, updated_at = ? WHERE id = ?',
    'join_p_rule_raise',
  );

  // Merge tier rules monotonically: rank(Private)=0 < rank(null)=1 < rank(Secure)=2 < Reserved < Secret.
  const fromRank = tierRuleRank(tierOf(fromTierRule));
  const intoRank = tierRuleRank(tierOf(intoTierRule));
  const nullRank = tierRuleRank(null);
  if (fromTierRule && intoTierRule) {
    if (fromRank > intoRank) {
      raiseRule.run(
        fromTierRule.tier,
        fromTierRule.value_json,
        fromTierRule.source_origin,
        now,
        intoTierRule.id,
      );
    }
    delRule.run(fromTierRule.id);
  } else if (fromTierRule) {
    if (fromRank > nullRank) moveRule.run(intoPersonId, now, fromTierRule.id);
    else delRule.run(fromTierRule.id);
  } else if (intoTierRule && intoRank < nullRank) {
    delRule.run(intoTierRule.id);
  }

  // Merge non-tier rules targeting `fromPersonId`.
  const findIntoOther = db.prepare(
    "SELECT id FROM owner_rules WHERE target_kind = 'person' AND target_id = ? AND rule_kind = ?",
    'join_p_rule_into_kind',
  );
  for (const r of fromRules) {
    if (r.rule_kind === 'tier') continue;
    const existing = findIntoOther.get<{ id: string }>(intoPersonId, r.rule_kind);
    if (existing) delRule.run(r.id);
    else moveRule.run(intoPersonId, now, r.id);
  }

  // Rewrite references to `fromPersonId` inside `person_about` and `person_correction` value_json.
  const embeddedRules = db
    .prepare(
      "SELECT id, value_json FROM owner_rules WHERE rule_kind IN ('person_about','person_correction')",
      'join_p_rules_embedded',
    )
    .all<{ id: string; value_json: string }>();
  const updVal = db.prepare(
    'UPDATE owner_rules SET value_json = ?, updated_at = ? WHERE id = ?',
    'join_p_rule_val',
  );
  for (const r of embeddedRules) {
    if (!r.value_json.includes(fromPersonId)) continue;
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
}

export interface JoinPeopleOutcome {
  readonly result: JoinPeopleResult;
  readonly vectorOps: VectorOps;
}

export function applyJoinPeople(
  db: SqliteDatabase,
  fromPersonId: string,
  intoPersonId: string,
  _reason: string,
): JoinPeopleOutcome {
  const vectorOps = createVectorOps();
  if (fromPersonId === intoPersonId) {
    return { result: { status: 'same' }, vectorOps };
  }
  const now = Date.now();
  const result = db.transaction<JoinPeopleResult>(() => {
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

    db.prepare(
      `INSERT OR IGNORE INTO item_people(item_id, person_id, role, created_at)
       SELECT item_id, ?, role, created_at FROM item_people WHERE person_id = ?`,
      'join_p_move_ip',
    ).run(intoPersonId, fromPersonId);
    db.prepare('DELETE FROM item_people WHERE person_id = ?', 'join_p_del_ip').run(fromPersonId);

    const fromExcls = db
      .prepare(
        'SELECT person_a_id, person_b_id, created_at FROM people_exclusions WHERE person_a_id = ? OR person_b_id = ?',
        'join_p_excl_list',
      )
      .all<PeopleExclusion>(fromPersonId, fromPersonId);
    const insExcl = db.prepare(
      'INSERT OR IGNORE INTO people_exclusions(person_a_id, person_b_id, created_at) VALUES (?, ?, ?)',
      'join_p_excl_ins',
    );
    for (const e of fromExcls) {
      const other = e.person_a_id === fromPersonId ? e.person_b_id : e.person_a_id;
      if (other === intoPersonId) continue;
      const [a, b] = intoPersonId < other ? [intoPersonId, other] : [other, intoPersonId];
      insExcl.run(a, b, e.created_at);
    }
    db.prepare(
      'DELETE FROM people_exclusions WHERE person_a_id = ? OR person_b_id = ?',
      'join_p_excl_del',
    ).run(fromPersonId, fromPersonId);

    mergePersonRules(db, fromPersonId, intoPersonId, now);

    if (Number(fromRow.is_exchanged) === 1 && Number(intoRow.is_exchanged) === 0) {
      db.prepare(
        'UPDATE people SET is_exchanged = 1, updated_at = ? WHERE id = ?',
        'join_p_exch',
      ).run(now, intoPersonId);
    }

    db.prepare('DELETE FROM people WHERE id = ?', 'join_p_del_from').run(fromPersonId);

    const sel = targetSelector('person', intoPersonId);
    const affected = recomputeByWhere(db, sel.sql, sel.params, now, vectorOps);
    return { status: 'joined', affected_item_count: affected };
  })();
  return { result, vectorOps };
}
