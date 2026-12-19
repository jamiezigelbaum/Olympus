// Atomic owner-rule mutations, undo ledger writes, and bulk item recomputation
// (Plan 3.2, R8, R40, M0-11, Amendments 5 & 9, rulings-1213 §5).

import { randomUUID } from 'node:crypto';
import type {
  ApplyFolderMembersInput,
  ApplyFolderMembersResult,
  UpsertOwnerRuleInput,
} from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  type Change,
  type ChangeActor,
  type Level,
  type OwnerRule,
  type OwnerRuleTargetKind,
} from '../types.ts';
import { endItem, runLiveItemStatement } from './chunks.ts';
import type { SqliteDatabase, SqlParam } from './driver.ts';
import { assertWithinLimit, hashItemId } from './helpers.ts';
import { walkResolvedCandidates } from './rule-resolver.ts';

export interface RuleChangeSpec {
  readonly actor: ChangeActor;
  readonly op: string;
}

const FOLDER_KINDS = "('folder','label','tag','notebook')";

/** Builds a cycle-safe recursive item-descendant CTE (optionally filtered by `child_inheritance`). */
export function itemDescendantsCte(
  name: string,
  seedSql: string,
  opts: { readonly follow?: 'follows_conv' | 'follows_folders'; readonly withRoot?: boolean } = {},
): string {
  const cols = opts.withRoot ? '(id, root_id)' : '(id)';
  const sel = opts.withRoot ? 'i.id, s.root_id' : 'i.id';
  const followJoin = opts.follow
    ? ` JOIN child_inheritance ci ON ci.item_id = i.id AND ci.${opts.follow} = 1`
    : '';
  return (
    `WITH RECURSIVE ${name}${cols} AS (${seedSql} ` +
    `UNION SELECT ${sel} FROM items i JOIN ${name} s ON i.parent_item_id = s.id${followJoin})`
  );
}

export const ITEM_SUBTREE_CTE = itemDescendantsCte('item_sub', 'SELECT id FROM items WHERE id = ?');

function activeSubtreeSql(table: 'folders' | 'conversations'): string {
  const pCol = table === 'folders' ? 'parent_folder_id' : 'parent_conversation_id';
  const kPred =
    table === 'folders' ? `r.target_kind IN ${FOLDER_KINDS}` : "r.target_kind = 'conversation'";
  return (
    `WITH RECURSIVE active_sub(id) AS (SELECT ? UNION ` +
    `SELECT t.id FROM ${table} t JOIN active_sub s ON t.${pCol} = s.id ` +
    `WHERE NOT EXISTS (SELECT 1 FROM owner_rules r WHERE r.rule_kind = 'tier' ` +
    `AND r.tier IS NOT NULL AND ${kPred} AND r.target_id = t.id)) SELECT id FROM active_sub`
  );
}

export function targetSelector(
  kind: OwnerRuleTargetKind,
  id: string,
): { readonly sql: string; readonly params: SqlParam[] } {
  if (kind === 'item') {
    return {
      sql: `items.id IN (${ITEM_SUBTREE_CTE} SELECT id FROM item_sub)`,
      params: [id],
    };
  }
  if (kind === 'account') return { sql: 'items.account_id = ?', params: [id] };
  if (kind === 'source') return { sql: 'items.source = ?', params: [id] };
  if (kind === 'conversation') {
    return { sql: `items.conversation_id IN (${activeSubtreeSql('conversations')})`, params: [id] };
  }
  if (kind === 'person') {
    return {
      sql:
        '(EXISTS (SELECT 1 FROM item_people ip WHERE ip.item_id = items.id AND ip.person_id = ?) ' +
        'OR EXISTS (SELECT 1 FROM identities idn ' +
        'WHERE idn.id = items.sender_identity_id AND idn.person_id = ?))',
      params: [id, id],
    };
  }
  return {
    sql: `items.id IN (SELECT ifd.item_id FROM item_folders ifd WHERE ifd.folder_id IN (${activeSubtreeSql('folders')}))`,
    params: [id],
  };
}

export function recomputeByWhere(
  db: SqliteDatabase,
  limits: Limits,
  whereSql: string,
  whereParams: readonly SqlParam[],
  now: number,
): number {
  const upd = db.prepare(
    `UPDATE items SET tier = ?, tier_source = ?,
       tier_model = ?, judge_version = ?, judged_hash = ?, judged_at = ?, updated_at = ?
     WHERE id = ?`,
    'rule_rec_upd',
  );
  let affected = 0;
  walkResolvedCandidates(db, limits, whereSql, whereParams, 'rule_rec_rows', (rows) => {
    for (const r of rows) {
      if (r.cur_tier === r.eff_tier && r.cur_tier_source === r.eff_source) continue;
      if (r.eff_tier === LEVEL_SECRET) {
        endItem(db, { kind: 'secret', itemId: r.id, tierSource: r.eff_source, now });
      } else {
        runLiveItemStatement({ tier: r.eff_tier as Level, status: 'live' }, () =>
          upd.run(
            r.eff_tier,
            r.eff_source,
            r.tier_model,
            r.judge_version,
            r.judged_hash,
            r.judged_at,
            now,
            r.id,
          ),
        );
      }
      affected += 1;
    }
  });
  return affected;
}

export function recordRuleChangeRow(
  db: SqliteDatabase,
  change: RuleChangeSpec,
  targetId: string,
  beforeRule: OwnerRule | null,
  afterRule: OwnerRule | null,
  now: number,
): string {
  const changeId = randomUUID();
  db.prepare(
    `INSERT INTO changes(id, actor, op, target_kind, target_id, before_json, after_json, created_at)
     VALUES (?, ?, ?, 'owner_rule', ?, ?, ?, ?)`,
    'rule_ins_change',
  ).run(
    changeId,
    change.actor,
    change.op,
    targetId,
    JSON.stringify(beforeRule),
    JSON.stringify(afterRule),
    now,
  );
  return changeId;
}

export function recomputeTarget(
  db: SqliteDatabase,
  limits: Limits,
  kind: OwnerRuleTargetKind,
  id: string,
  now: number,
): number {
  const sel = targetSelector(kind, id);
  return recomputeByWhere(db, limits, sel.sql, sel.params, now);
}

const FOLDER_SUBTREE_CTE =
  'WITH RECURSIVE folder_sub(id) AS (' +
  'SELECT ? ' +
  'UNION ' +
  'SELECT f.id FROM folder_sub s CROSS JOIN folders f ON f.parent_folder_id = s.id)';

export function hasActiveTierRuleForFolderKinds(db: SqliteDatabase): boolean {
  return Boolean(
    db
      .prepare(
        `SELECT 1 AS hit FROM owner_rules
         WHERE rule_kind = 'tier' AND tier IS NOT NULL AND target_kind IN ${FOLDER_KINDS}
         LIMIT 1`,
        'rule_has_folder_tier',
      )
      .get(),
  );
}

export function hasActiveTierRuleForConversation(db: SqliteDatabase): boolean {
  return Boolean(
    db
      .prepare(
        `SELECT 1 AS hit FROM owner_rules
         WHERE rule_kind = 'tier' AND tier IS NOT NULL AND target_kind = 'conversation'
         LIMIT 1`,
        'rule_has_conv_tier',
      )
      .get(),
  );
}

export function recomputeFolderSubtree(
  db: SqliteDatabase,
  limits: Limits,
  folderId: string,
  now: number,
): number {
  if (!hasActiveTierRuleForFolderKinds(db)) return 0;
  return recomputeByWhere(
    db,
    limits,
    `items.id IN (${FOLDER_SUBTREE_CTE} SELECT ifd.item_id FROM folder_sub fs CROSS JOIN item_folders ifd ON ifd.folder_id = fs.id)`,
    [folderId],
    now,
  );
}

function writeRuleRow(
  db: SqliteDatabase,
  input: Omit<OwnerRule, 'updated_at'>,
  now: number,
  stmtName: string,
  replaceId: boolean,
): OwnerRule {
  return db
    .prepare(
      `INSERT INTO owner_rules(id, target_kind, target_id, rule_kind, tier, value_json,
         source_origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(target_kind, target_id, rule_kind) DO UPDATE SET
         ${replaceId ? 'id = excluded.id, ' : ''}tier = excluded.tier, value_json = excluded.value_json,
         source_origin = excluded.source_origin, updated_at = excluded.updated_at
       RETURNING *`,
      stmtName,
    )
    .get<OwnerRule>(
      input.id,
      input.target_kind,
      input.target_id,
      input.rule_kind,
      input.tier,
      input.value_json,
      input.source_origin,
      input.created_at,
      now,
    )!;
}

export function upsertRuleRow(
  db: SqliteDatabase,
  input: UpsertOwnerRuleInput,
  now: number,
  stmtName: string,
): OwnerRule {
  return writeRuleRow(
    db,
    {
      id: input.id ?? randomUUID(),
      target_kind: input.target_kind,
      target_id: input.target_id,
      rule_kind: input.rule_kind,
      tier: input.tier ?? null,
      value_json: input.value_json ?? '{}',
      source_origin: input.source_origin,
      created_at: now,
    },
    now,
    stmtName,
    false,
  );
}

export function restoreRuleRow(
  db: SqliteDatabase,
  rule: OwnerRule,
  now: number,
  stmtName: string,
): OwnerRule {
  return writeRuleRow(db, rule, now, stmtName, true);
}

export function execUpsertRule(
  db: SqliteDatabase,
  limits: Limits,
  input: UpsertOwnerRuleInput,
  prevRule: OwnerRule | null,
  change: RuleChangeSpec | undefined,
  now: number,
  stmtName: string,
): { readonly rule: OwnerRule; readonly affected_item_count: number; readonly change_id?: string } {
  const rule = upsertRuleRow(db, input, now, stmtName);
  const affected =
    input.rule_kind === 'tier' && (input.tier != null || prevRule?.tier != null)
      ? recomputeTarget(db, limits, input.target_kind, input.target_id, now)
      : 0;
  const changeId = change
    ? recordRuleChangeRow(db, change, rule.id, prevRule, rule, now)
    : undefined;
  return {
    rule,
    affected_item_count: affected,
    ...(changeId !== undefined ? { change_id: changeId } : {}),
  };
}

export function execDeleteRule(
  db: SqliteDatabase,
  limits: Limits,
  rule: OwnerRule,
  change: RuleChangeSpec | undefined,
  now: number,
  stmtName: string,
): { readonly affected_item_count: number; readonly change_id?: string } {
  db.prepare('DELETE FROM owner_rules WHERE id = ?', stmtName).run(rule.id);
  const affected =
    rule.rule_kind === 'tier'
      ? recomputeTarget(db, limits, rule.target_kind, rule.target_id, now)
      : 0;
  const changeId = change ? recordRuleChangeRow(db, change, rule.id, rule, null, now) : undefined;
  return {
    affected_item_count: affected,
    ...(changeId !== undefined ? { change_id: changeId } : {}),
  };
}

export function applyUpsertOwnerRule(
  db: SqliteDatabase,
  limits: Limits,
  input: UpsertOwnerRuleInput,
): { readonly rule: OwnerRule; readonly affected_item_count: number; readonly change_id?: string } {
  const now = Date.now();
  return db.transaction(() => {
    const prevRule =
      db
        .prepare(
          'SELECT * FROM owner_rules WHERE target_kind = ? AND target_id = ? AND rule_kind = ?',
          'rule_get_prev',
        )
        .get<OwnerRule>(input.target_kind, input.target_id, input.rule_kind) ?? null;
    return execUpsertRule(db, limits, input, prevRule, input.change, now, 'rule_upsert');
  })();
}

export function applyDeleteOwnerRule(
  db: SqliteDatabase,
  limits: Limits,
  ruleId: string,
  change?: RuleChangeSpec,
): {
  readonly deleted: boolean;
  readonly affected_item_count: number;
  readonly change_id?: string;
} {
  const now = Date.now();
  return db.transaction(() => {
    const rule = db
      .prepare('SELECT * FROM owner_rules WHERE id = ?', 'rule_get_del')
      .get<OwnerRule>(ruleId);
    if (!rule) return { deleted: false, affected_item_count: 0 };
    return { deleted: true, ...execDeleteRule(db, limits, rule, change, now, 'rule_del') };
  })();
}

export function parseRuleSnapshot(raw: string): OwnerRule | null {
  const parsed = JSON.parse(raw) as unknown;
  if (parsed === null) return null;
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid owner_rule snapshot in changes row');
  }
  return parsed as OwnerRule;
}

const RANK_SQL = (col: string): string =>
  `CASE WHEN ${col} IS NULL THEN 1 WHEN ${col} = ${LEVEL_PRIVATE} THEN 0 ELSE ${col} END`;

/**
 * Privacy-preserving owner-rule merge when folding `goId` into `stayId` (for conversations or
 * people). Keeps the stricter of the two tier rules (where unruled outranks Private).
 */
export function mergeTargetRules(
  db: SqliteDatabase,
  targetKind: 'conversation' | 'person',
  stayId: string,
  goId: string,
  now: number,
): void {
  const k = targetKind === 'conversation' ? 'conv' : 'pers';
  // 1. No-rule (rank 1) on `go` outranks Private (rank 0) on `stay`.
  db.prepare(
    `DELETE FROM owner_rules
     WHERE target_kind = '${targetKind}' AND target_id = ? AND rule_kind = 'tier'
       AND tier = ${LEVEL_PRIVATE}
       AND NOT EXISTS (
         SELECT 1 FROM owner_rules g
         WHERE g.target_kind = '${targetKind}' AND g.target_id = ? AND g.rule_kind = 'tier'
       )`,
    `${k}_join_tier_drop_priv`,
  ).run(stayId, goId);

  // 2. Both have a tier rule and `go` outranks `stay`: raise `stay`.
  db.prepare(
    `UPDATE owner_rules
     SET tier = (SELECT g.tier FROM owner_rules g
                 WHERE g.target_kind = '${targetKind}' AND g.target_id = ? AND g.rule_kind = 'tier'),
         value_json = (SELECT g.value_json FROM owner_rules g
                       WHERE g.target_kind = '${targetKind}' AND g.target_id = ? AND g.rule_kind = 'tier'),
         source_origin = (SELECT g.source_origin FROM owner_rules g
                          WHERE g.target_kind = '${targetKind}' AND g.target_id = ? AND g.rule_kind = 'tier'),
         updated_at = ?
     WHERE target_kind = '${targetKind}' AND target_id = ? AND rule_kind = 'tier'
       AND EXISTS (
         SELECT 1 FROM owner_rules g
         WHERE g.target_kind = '${targetKind}' AND g.target_id = ? AND g.rule_kind = 'tier'
           AND ${RANK_SQL('g.tier')} > ${RANK_SQL('owner_rules.tier')}
       )`,
    `${k}_join_tier_raise`,
  ).run(goId, goId, goId, now, stayId, goId);

  // 3. Only `go` has a tier rule and it outranks no-rule (> Private): move it to `stay`.
  db.prepare(
    `UPDATE owner_rules SET target_id = ?, updated_at = ?
     WHERE target_kind = '${targetKind}' AND target_id = ? AND rule_kind = 'tier'
       AND tier IS NOT NULL AND tier > ${LEVEL_PRIVATE}
       AND NOT EXISTS (
         SELECT 1 FROM owner_rules s
         WHERE s.target_kind = '${targetKind}' AND s.target_id = ? AND s.rule_kind = 'tier'
       )`,
    `${k}_join_tier_move`,
  ).run(stayId, now, goId, stayId);

  // 4. Move non-tier rules when `stay` does not already hold that `rule_kind`.
  db.prepare(
    `UPDATE owner_rules SET target_id = ?, updated_at = ?
     WHERE target_kind = '${targetKind}' AND target_id = ? AND rule_kind != 'tier'
       AND NOT EXISTS (
         SELECT 1 FROM owner_rules s
         WHERE s.target_kind = '${targetKind}' AND s.target_id = ? AND s.rule_kind = owner_rules.rule_kind
       )`,
    `${k}_join_other_move`,
  ).run(stayId, now, goId, stayId);

  // 5. Remove any remaining rules targeting `goId`.
  db.prepare(
    `DELETE FROM owner_rules WHERE target_kind = '${targetKind}' AND target_id = ?`,
    `${k}_join_rule_del`,
  ).run(goId);
}

export function execUndoRuleRow(
  db: SqliteDatabase,
  limits: Limits,
  changeId: string,
  beforeRule: OwnerRule | null,
  afterRule: OwnerRule | null,
  removeId: string,
  nowMs: number,
): { readonly restoredRule: OwnerRule | null; readonly affected_item_count: number } {
  let restoredRule: OwnerRule | null;
  if (beforeRule === null) {
    db.prepare('DELETE FROM owner_rules WHERE id = ?', 'rule_undo_del').run(removeId);
    const target = afterRule;
    restoredRule = target
      ? (db
          .prepare(
            'SELECT * FROM owner_rules WHERE target_kind = ? AND target_id = ? AND rule_kind = ?',
            'rule_undo_cur',
          )
          .get<OwnerRule>(target.target_kind, target.target_id, target.rule_kind) ?? null)
      : null;
  } else {
    restoredRule = restoreRuleRow(db, beforeRule, nowMs, 'rule_undo_restore');
  }
  const targetRule = beforeRule ?? afterRule;
  const affected =
    targetRule?.rule_kind === 'tier'
      ? recomputeTarget(db, limits, targetRule.target_kind, targetRule.target_id, nowMs)
      : 0;
  db.prepare(
    'UPDATE changes SET undone_at = ? WHERE id = ? AND undone_at IS NULL',
    'rule_undo_mk',
  ).run(nowMs, changeId);
  return { restoredRule, affected_item_count: affected };
}

export function applyUndoOwnerRuleChange(
  db: SqliteDatabase,
  limits: Limits,
  changeId: string,
  nowMs: number,
): { readonly undone: boolean; readonly affected_item_count: number } {
  return db.transaction(() => {
    const row = db
      .prepare('SELECT * FROM changes WHERE id = ?', 'rule_undo_get')
      .get<Change>(changeId);
    if (!row || row.undone_at !== null || row.target_kind !== 'owner_rule') {
      return { undone: false, affected_item_count: 0 };
    }
    const beforeRule = parseRuleSnapshot(row.before_json);
    const afterRule = parseRuleSnapshot(row.after_json);
    const removeId = afterRule?.id ?? row.target_id;
    const { affected_item_count } = execUndoRuleRow(
      db,
      limits,
      changeId,
      beforeRule,
      afterRule,
      removeId,
      nowMs,
    );
    return { undone: true, affected_item_count };
  })();
}

const FM_FOLLOWING_DESC_CTE = itemDescendantsCte(
  'fm_sub',
  'SELECT i.id, t.item_id FROM items i JOIN _fm_touched t ON i.parent_item_id = t.item_id ' +
    'JOIN child_inheritance ci ON ci.item_id = i.id AND ci.follows_folders = 1',
  { follow: 'follows_folders', withRoot: true },
);

const FM_ALL_DESC_CTE = itemDescendantsCte(
  'fm_desc',
  'SELECT i.id FROM items i JOIN _fm_touched t ON i.parent_item_id = t.item_id',
);

/** Folder membership door (L0 Amendment 38): stamp per pair, set-remove on `last`, recompute levels. */
export function applyFolderMembersTx(
  db: SqliteDatabase,
  limits: Limits,
  input: ApplyFolderMembersInput,
): ApplyFolderMembersResult {
  assertWithinLimit(input.item_external_ids.length, 'PUSH_BATCH_MAX_ITEMS', limits);
  const now = Date.now();
  return db.transaction<ApplyFolderMembersResult>(() => {
    const folder = db
      .prepare(
        'SELECT id FROM folders WHERE account_id = ? AND external_id = ? LIMIT 1',
        'fm_get_folder',
      )
      .get<{ id: string }>(input.account_id, input.folder_external_id);
    if (!folder) {
      throw new RangeError('Unknown folder for account');
    }
    db.exec('CREATE TEMP TABLE IF NOT EXISTS _fm_touched (item_id TEXT PRIMARY KEY) WITHOUT ROWID');
    db.prepare('DELETE FROM _fm_touched', 'fm_clr_touched').run();

    const findItem = db.prepare('SELECT id FROM items WHERE id = ? AND part = ?', 'fm_find_item');
    const stampPair = db.prepare(
      `INSERT INTO item_folders(item_id, folder_id, added_at, listing) VALUES (?, ?, ?, ?)
       ON CONFLICT(item_id, folder_id) DO UPDATE SET listing = excluded.listing`,
      'fm_stamp',
    );
    const insTouched = db.prepare(
      'INSERT OR IGNORE INTO _fm_touched(item_id) VALUES (?)',
      'fm_ins_touched',
    );

    let stamped = 0;
    let skipped = 0;
    for (const extId of input.item_external_ids) {
      const itemId = hashItemId(input.account_id, extId);
      const held = findItem.get<{ id: string }>(itemId, input.part);
      if (!held) {
        skipped += 1;
        continue;
      }
      stampPair.run(itemId, folder.id, now, input.listing);
      insTouched.run(itemId);
      stamped += 1;
    }

    let removed = 0;
    if (input.last) {
      db.prepare(
        `INSERT OR IGNORE INTO _fm_touched(item_id)
         SELECT ifd.item_id
         FROM item_folders ifd
         JOIN items i ON i.id = ifd.item_id
         WHERE ifd.folder_id = ? AND i.account_id = ? AND i.part = ?
           AND ifd.listing IS NOT ?
           AND NOT EXISTS (
             SELECT 1 FROM child_inheritance ci
             WHERE ci.item_id = ifd.item_id AND ci.follows_folders = 1
           )`,
        'fm_rec_removed',
      ).run(folder.id, input.account_id, input.part, input.listing);
      const del = db
        .prepare(
          `DELETE FROM item_folders
           WHERE folder_id = ?
             AND listing IS NOT ?
             AND item_id IN (SELECT id FROM items WHERE account_id = ? AND part = ?)
             AND NOT EXISTS (
               SELECT 1 FROM child_inheritance ci
               WHERE ci.item_id = item_folders.item_id AND ci.follows_folders = 1
             )`,
          'fm_del_removed',
        )
        .run(folder.id, input.listing, input.account_id, input.part);
      removed = del.changes;
    }

    const hasChild = db
      .prepare(
        'SELECT 1 AS ok FROM items i JOIN _fm_touched t ON i.parent_item_id = t.item_id LIMIT 1',
        'fm_has_child',
      )
      .get<{ ok: number }>();
    if (hasChild) {
      db.prepare(
        `${FM_FOLLOWING_DESC_CTE}
         DELETE FROM item_folders
         WHERE folder_id = ?
           AND item_id IN (
             SELECT s.id FROM fm_sub s
             WHERE NOT EXISTS (
               SELECT 1 FROM item_folders rf
               WHERE rf.item_id = s.root_id AND rf.folder_id = ?
             )
           )`,
        'fm_desc_del',
      ).run(folder.id, folder.id);
      db.prepare(
        `${FM_FOLLOWING_DESC_CTE}
         INSERT OR IGNORE INTO item_folders(item_id, folder_id, added_at)
         SELECT s.id, ?, ?
         FROM fm_sub s
         JOIN item_folders rf ON rf.item_id = s.root_id AND rf.folder_id = ?`,
        'fm_desc_ins',
      ).run(folder.id, now, folder.id);
      db.prepare(
        `${FM_ALL_DESC_CTE} INSERT OR IGNORE INTO _fm_touched(item_id) SELECT id FROM fm_desc`,
        'fm_desc_touch',
      ).run();
    }

    if (hasActiveTierRuleForFolderKinds(db)) {
      recomputeByWhere(db, limits, 'items.id IN (SELECT item_id FROM _fm_touched)', [], now);
    }
    db.prepare('DELETE FROM _fm_touched', 'fm_clr_touched').run();
    return { stamped, skipped, removed };
  })();
}
