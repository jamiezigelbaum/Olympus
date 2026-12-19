// Single SQL owner-rule precedence resolver (Plan 3.2, R8, R40, A5, A48, rulings-1213 §5).
// No rule-table copies, no parent maps, no folder/people lists in code.
// Shared by single-item writes, bulk rule walks, simulated lowering checks, and explainItemLevel.

import type { ItemLevelReason } from '../contracts/store-types.ts';
import type { Limits } from '../limits.ts';
import {
  LEVEL_SECRET,
  LEVEL_SECURE,
  type ItemStatus,
  type Level,
  type OwnerRule,
  type OwnerRuleKind,
  type OwnerRuleOrigin,
  type OwnerRuleTargetKind,
  type TierSource,
} from '../types.ts';
import { walkKeysetPages, type SqliteDatabase, type SqlParam } from './driver.ts';

export interface RuleOverride {
  readonly targetKind: OwnerRuleTargetKind;
  readonly targetId: string;
  readonly tier: Level | null;
}

export interface ResolvedItemRow {
  readonly _rowid: number | bigint;
  readonly id: string;
  readonly cur_tier: number;
  readonly cur_tier_source: TierSource;
  readonly own_tier: number | null;
  readonly own_source: 'manual' | 'owner_rule' | null;
  readonly anc_tier: number | null;
  readonly eff_tier: number;
  readonly eff_source: TierSource;
  readonly eff_rule_id: string | null;
  readonly tier_model: string | null;
  readonly judge_version: string | null;
  readonly judged_hash: string | null;
  readonly judged_at: number | null;
}

export interface SingleItemRuleInput {
  readonly itemId: string;
  readonly accountId: string;
  readonly source: string;
  readonly parentItemId: string | null;
  readonly conversationId: string | null;
  readonly senderIdentityId: string | null;
  readonly bodyHash: string | null;
  readonly folders:
    | { readonly kind: 'none' }
    | { readonly kind: 'table'; readonly itemId: string }
    | { readonly kind: 'list'; readonly ids: readonly string[] };
  readonly people:
    | { readonly kind: 'table'; readonly itemId: string }
    | {
        readonly kind: 'write';
        readonly ids: readonly string[];
        readonly inheritParentId: string | null;
        readonly inheritSender: boolean;
        readonly inheritRecipient: boolean;
      };
}

const FOLDER_KINDS = "('folder','label','tag','notebook')";

const ruleLookupSql = (kindLiteral: string, idExpr: string): string =>
  `CASE
     WHEN (SELECT kind FROM sim) = '${kindLiteral}' AND ${idExpr} = (SELECT id FROM sim)
       THEN (SELECT tier FROM sim)
     ELSE (
       SELECT r.tier FROM owner_rules r
       WHERE r.target_kind = '${kindLiteral}' AND r.target_id = ${idExpr}
         AND r.rule_kind = 'tier' AND r.tier IS NOT NULL
     )
   END`;

const ruleIdLookupSql = (kindLiteral: string, idExpr: string): string =>
  `CASE
     WHEN (SELECT kind FROM sim) = '${kindLiteral}' AND ${idExpr} = (SELECT id FROM sim)
       THEN NULL
     ELSE (
       SELECT r.id FROM owner_rules r
       WHERE r.target_kind = '${kindLiteral}' AND r.target_id = ${idExpr}
         AND r.rule_kind = 'tier' AND r.tier IS NOT NULL
     )
   END`;

const folderRuleLookupSql = (idExpr: string, col: 't' | 'rid'): string =>
  `(SELECT ${col} FROM (
     SELECT r.tier AS t, r.id AS rid FROM owner_rules r
     WHERE r.target_kind IN ${FOLDER_KINDS} AND r.target_id = ${idExpr}
       AND r.rule_kind = 'tier' AND r.tier IS NOT NULL
       AND NOT (r.target_kind = (SELECT kind FROM sim) AND r.target_id = (SELECT id FROM sim))
     UNION ALL
     SELECT (SELECT tier FROM sim) AS t, NULL AS rid
     WHERE (SELECT kind FROM sim) IN ${FOLDER_KINDS}
       AND (SELECT id FROM sim) = ${idExpr} AND (SELECT tier FROM sim) IS NOT NULL
   ) ORDER BY t DESC, rid ASC LIMIT 1)`;

function buildResolverSql(
  candSql: string,
  candFoldersSql: string,
  candPeopleSql: string,
  withRuleRow = false,
): string {
  const convUp = ruleLookupSql('conversation', 'u.id');
  const convUpId = ruleIdLookupSql('conversation', 'u.id');
  const convChild = ruleLookupSql('conversation', 'c.id');
  const fldUp = folderRuleLookupSql('u.id', 't');
  const fldUpId = folderRuleLookupSql('u.id', 'rid');
  const fldChild = folderRuleLookupSql('f.id', 't');
  const ancUp = ruleLookupSql('item', 'u.id');
  const ancUpId = ruleIdLookupSql('item', 'u.id');
  const ancChild = ruleLookupSql('item', 'i.id');
  const useAnc =
    "b.anc_t IS NOT NULL AND (b.anc_t > b.base_tier OR (b.base_source = 'pending' AND b.anc_t = b.base_tier))";
  const useJv = `b.own_tier IS NULL AND b.jv_level IS NOT NULL AND NOT (${useAnc})`;
  const finalSelect = withRuleRow
    ? `SELECT res.id AS item_id, i.status, i.tier, i.tier_source,
         i.tier_model, i.judge_version,
         r.id AS rule_id, r.target_kind AS rule_target_kind, r.target_id AS rule_target_id,
         r.rule_kind AS rule_rule_kind, r.tier AS rule_tier, r.value_json AS rule_value_json,
         r.source_origin AS rule_source_origin, r.created_at AS rule_created_at,
         r.updated_at AS rule_updated_at
       FROM resolved res
       JOIN items i ON i.id = res.id
       LEFT JOIN owner_rules r
         ON r.id = CASE
           WHEN i.tier_source IN ('manual', 'owner_rule') THEN res.eff_rule_id
           ELSE NULL
         END
         AND r.tier = i.tier`
    : 'SELECT * FROM resolved ORDER BY _rowid ASC';

  return `WITH RECURSIVE
    sim(kind, id, tier) AS (SELECT ?, ?, ?),
    cand AS MATERIALIZED (${candSql}),
    cand_folders(item_id, folder_id) AS MATERIALIZED (${candFoldersSql}),
    cand_people(item_id, person_id) AS MATERIALIZED (${candPeopleSql}),
    conv_up(id) AS (
      SELECT DISTINCT conversation_id FROM cand WHERE conversation_id IS NOT NULL
      UNION
      SELECT c.parent_conversation_id
      FROM conversations c
      JOIN conv_up u ON c.id = u.id
      WHERE c.parent_conversation_id IS NOT NULL
        AND (${convUp}) IS NULL
    ),
    conv_up_m(id) AS MATERIALIZED (SELECT id FROM conv_up),
    conv_tier(id, tier, rule_id) AS (
      SELECT u.id, ${convUp} AS tier, ${convUpId} AS rule_id
      FROM conv_up_m u WHERE (${convUp}) IS NOT NULL
      UNION
      SELECT c.id, t.tier, t.rule_id
      FROM conversations c
      JOIN conv_tier t ON c.parent_conversation_id = t.id
      JOIN conv_up_m u ON u.id = c.id
      WHERE (${convChild}) IS NULL
    ),
    conv_tier_m(id, tier, rule_id) AS MATERIALIZED (SELECT id, tier, rule_id FROM conv_tier),
    fld_up(id) AS (
      SELECT DISTINCT folder_id FROM cand_folders WHERE folder_id IS NOT NULL
      UNION
      SELECT f.parent_folder_id
      FROM folders f
      JOIN fld_up u ON f.id = u.id
      WHERE f.parent_folder_id IS NOT NULL
        AND (${fldUp}) IS NULL
    ),
    fld_up_m(id) AS MATERIALIZED (SELECT id FROM fld_up),
    fld_tier(id, tier, rule_id) AS (
      SELECT u.id, ${fldUp} AS tier, ${fldUpId} AS rule_id
      FROM fld_up_m u WHERE (${fldUp}) IS NOT NULL
      UNION
      SELECT f.id, t.tier, t.rule_id
      FROM folders f
      JOIN fld_tier t ON f.parent_folder_id = t.id
      JOIN fld_up_m u ON u.id = f.id
      WHERE (${fldChild}) IS NULL
    ),
    fld_max(item_id, tier, rule_id) AS MATERIALIZED (
      SELECT item_id, tier, rule_id FROM (
        SELECT cf.item_id, ft.tier, ft.rule_id,
          ROW_NUMBER() OVER (PARTITION BY cf.item_id ORDER BY ft.tier DESC, ft.rule_id ASC) AS rn
        FROM cand_folders cf
        JOIN fld_tier ft ON ft.id = cf.folder_id
      ) WHERE rn = 1
    ),
    per_rules(item_id, tier, rule_id) AS (
      SELECT p.item_id,
        ${ruleLookupSql('person', 'p.person_id')} AS tier,
        ${ruleIdLookupSql('person', 'p.person_id')} AS rule_id
      FROM (
        SELECT item_id, person_id FROM cand_people
        UNION
        SELECT c.id AS item_id, idn.person_id
        FROM cand c
        JOIN identities idn ON idn.id = c.sender_identity_id
      ) p
    ),
    per_max(item_id, tier, rule_id) AS MATERIALIZED (
      SELECT item_id, tier, rule_id FROM (
        SELECT item_id, tier, rule_id,
          ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY tier DESC, rule_id ASC) AS rn
        FROM per_rules
        WHERE tier IS NOT NULL
      ) WHERE rn = 1
    ),
    anc_up(id) AS (
      SELECT DISTINCT parent_item_id FROM cand WHERE parent_item_id IS NOT NULL
      UNION
      SELECT i.parent_item_id
      FROM items i
      JOIN anc_up u ON i.id = u.id
      WHERE i.parent_item_id IS NOT NULL
    ),
    anc_up_m(id) AS MATERIALIZED (SELECT id FROM anc_up),
    anc_prop(id, tier, rule_id) AS (
      SELECT u.id, ${ancUp} AS tier, ${ancUpId} AS rule_id
      FROM anc_up_m u WHERE (${ancUp}) IS NOT NULL
      UNION
      SELECT i.id, p.tier, p.rule_id
      FROM items i
      JOIN anc_prop p ON i.parent_item_id = p.id
      JOIN anc_up_m u ON u.id = i.id
      WHERE (${ancChild}) IS NULL OR (${ancChild}) < p.tier
    ),
    anc_max(id, tier, rule_id) AS MATERIALIZED (
      SELECT id, tier, rule_id FROM (
        SELECT id, tier, rule_id,
          ROW_NUMBER() OVER (PARTITION BY id ORDER BY tier DESC, rule_id ASC) AS rn
        FROM anc_prop
      ) WHERE rn = 1
    ),
    scored AS (
      SELECT c._rowid, c.id, c.cur_tier, c.cur_tier_source,
        ${ruleLookupSql('item', 'c.id')} AS direct_t,
        ${ruleIdLookupSql('item', 'c.id')} AS direct_rid,
        ct.tier AS conv_t, ct.rule_id AS conv_rid,
        fm.tier AS fld_t, fm.rule_id AS fld_rid,
        pm.tier AS per_t, pm.rule_id AS per_rid,
        ${ruleLookupSql('account', 'c.account_id')} AS acct_t,
        ${ruleIdLookupSql('account', 'c.account_id')} AS acct_rid,
        ${ruleLookupSql('source', 'c.source')} AS src_t,
        ${ruleIdLookupSql('source', 'c.source')} AS src_rid,
        am.tier AS anc_t, am.rule_id AS anc_rid,
        jv.level AS jv_level, jv.tier_model AS jv_model, jv.judge_version AS jv_version,
        jv.judged_hash AS jv_hash, jv.judged_at AS jv_at
      FROM cand c
      LEFT JOIN conv_tier_m ct ON ct.id = c.conversation_id
      LEFT JOIN fld_max fm ON fm.item_id = c.id
      LEFT JOIN per_max pm ON pm.item_id = c.id
      LEFT JOIN anc_max am ON am.id = c.parent_item_id
      LEFT JOIN item_judge_verdicts jv
        ON jv.item_id = c.id AND c.body_hash IS NOT NULL AND jv.judged_hash = c.body_hash
    ),
    own AS (
      SELECT s.*,
        CASE
          WHEN s.conv_t IS NULL AND s.fld_t IS NULL AND s.per_t IS NULL THEN NULL
          ELSE MAX(COALESCE(s.conv_t, -1), COALESCE(s.fld_t, -1), COALESCE(s.per_t, -1))
        END AS grp_t,
        CASE
          WHEN s.conv_t IS NOT NULL
            AND s.conv_t >= COALESCE(s.fld_t, -1)
            AND s.conv_t >= COALESCE(s.per_t, -1) THEN s.conv_rid
          WHEN s.fld_t IS NOT NULL
            AND s.fld_t >= COALESCE(s.per_t, -1) THEN s.fld_rid
          WHEN s.per_t IS NOT NULL THEN s.per_rid
          ELSE NULL
        END AS grp_rid
      FROM scored s
    ),
    base AS (
      SELECT o.*,
        COALESCE(o.direct_t, o.grp_t, o.acct_t, o.src_t) AS own_tier,
        CASE
          WHEN o.direct_t IS NOT NULL THEN 'manual'
          WHEN COALESCE(o.grp_t, o.acct_t, o.src_t) IS NOT NULL THEN 'owner_rule'
          ELSE NULL
        END AS own_source,
        CASE
          WHEN o.direct_t IS NOT NULL THEN o.direct_rid
          WHEN o.grp_t IS NOT NULL THEN o.grp_rid
          WHEN o.acct_t IS NOT NULL THEN o.acct_rid
          WHEN o.src_t IS NOT NULL THEN o.src_rid
          ELSE NULL
        END AS own_rule_id,
        COALESCE(o.direct_t, o.grp_t, o.acct_t, o.src_t, o.jv_level, ${LEVEL_SECURE}) AS base_tier,
        CASE
          WHEN o.direct_t IS NOT NULL THEN 'manual'
          WHEN COALESCE(o.grp_t, o.acct_t, o.src_t) IS NOT NULL THEN 'owner_rule'
          WHEN o.jv_level IS NOT NULL THEN 'judge'
          ELSE 'pending'
        END AS base_source
      FROM own o
    ),
    resolved AS (
      SELECT b._rowid, b.id, b.cur_tier, b.cur_tier_source,
        b.own_tier, b.own_source, b.anc_t AS anc_tier,
        CASE WHEN ${useAnc} THEN b.anc_t ELSE b.base_tier END AS eff_tier,
        CASE WHEN ${useAnc} THEN 'owner_rule' ELSE b.base_source END AS eff_source,
        CASE WHEN ${useAnc} THEN b.anc_rid ELSE b.own_rule_id END AS eff_rule_id,
        CASE WHEN ${useJv} THEN b.jv_model ELSE NULL END AS tier_model,
        CASE WHEN ${useJv} THEN b.jv_version ELSE NULL END AS judge_version,
        CASE WHEN ${useJv} THEN b.jv_hash ELSE NULL END AS judged_hash,
        CASE WHEN ${useJv} THEN b.jv_at ELSE NULL END AS judged_at
      FROM base b
    )
    ${finalSelect}`;
}

function overrideParams(override?: RuleOverride): readonly SqlParam[] {
  return override ? [override.targetKind, override.targetId, override.tier] : ['', '', null];
}

export function resolveItemTierSql(
  db: SqliteDatabase,
  input: SingleItemRuleInput,
  override?: RuleOverride,
): ResolvedItemRow {
  const candSql =
    "SELECT 0 AS _rowid, ? AS id, ? AS account_id, ? AS source, ? AS parent_item_id, ? AS conversation_id, ? AS sender_identity_id, ? AS body_hash, 0 AS cur_tier, 'pending' AS cur_tier_source";
  const candParams: SqlParam[] = [
    input.itemId,
    input.accountId,
    input.source,
    input.parentItemId,
    input.conversationId,
    input.senderIdentityId,
    input.bodyHash,
  ];

  let foldersSql: string;
  let folderParams: SqlParam[];
  if (input.folders.kind === 'none') {
    foldersSql = 'SELECT NULL AS item_id, NULL AS folder_id WHERE 0';
    folderParams = [];
  } else if (input.folders.kind === 'table') {
    foldersSql = 'SELECT ? AS item_id, folder_id FROM item_folders WHERE item_id = ?';
    folderParams = [input.itemId, input.folders.itemId];
  } else {
    foldersSql = 'SELECT ? AS item_id, value AS folder_id FROM json_each(?)';
    folderParams = [input.itemId, JSON.stringify(input.folders.ids)];
  }

  let peopleSql: string;
  let peopleParams: SqlParam[];
  if (input.people.kind === 'table') {
    peopleSql = 'SELECT ? AS item_id, person_id FROM item_people WHERE item_id = ?';
    peopleParams = [input.itemId, input.people.itemId];
  } else {
    const p = input.people;
    const baseSql = 'SELECT ? AS item_id, value AS person_id FROM json_each(?)';
    const baseParams: SqlParam[] = [input.itemId, JSON.stringify(p.ids)];
    if (p.inheritParentId && (p.inheritSender || p.inheritRecipient)) {
      peopleSql =
        `${baseSql} UNION SELECT ? AS item_id, person_id FROM item_people ` +
        "WHERE item_id = ? AND ((? = 1 AND role = 'sender') OR (? = 1 AND role = 'recipient'))";
      peopleParams = [
        ...baseParams,
        input.itemId,
        p.inheritParentId,
        p.inheritSender ? 1 : 0,
        p.inheritRecipient ? 1 : 0,
      ];
    } else {
      peopleSql = baseSql;
      peopleParams = baseParams;
    }
  }

  const sql = buildResolverSql(candSql, foldersSql, peopleSql);
  return db
    .prepare(sql, 'rule_resolve_one')
    .get<ResolvedItemRow>(
      ...overrideParams(override),
      ...candParams,
      ...folderParams,
      ...peopleParams,
    )!;
}

export function walkResolvedCandidates(
  db: SqliteDatabase,
  limits: Limits,
  whereSql: string,
  whereParams: readonly SqlParam[],
  stmtName: string,
  visit: (rows: readonly ResolvedItemRow[]) => boolean | void,
  override?: RuleOverride,
): void {
  const candSql = `SELECT items.rowid AS _rowid, items.id, items.account_id, items.source,
      items.parent_item_id, items.conversation_id, items.sender_identity_id, items.body_hash,
      items.tier AS cur_tier, items.tier_source AS cur_tier_source
    FROM items
    WHERE items.status = 'live' AND items.tier != ${LEVEL_SECRET}
      AND items.tier_source != 'secret_screen' AND (${whereSql}) AND items.rowid > ?
    ORDER BY +items.rowid ASC
    LIMIT ?`;
  const sql = buildResolverSql(
    candSql,
    'SELECT ifd.item_id, ifd.folder_id FROM cand c CROSS JOIN item_folders ifd ON ifd.item_id = c.id',
    'SELECT ip.item_id, ip.person_id FROM cand c CROSS JOIN item_people ip ON ip.item_id = c.id',
  );
  const sim = overrideParams(override);
  const stmt = db.prepare(sql, stmtName);
  walkKeysetPages<ResolvedItemRow>(
    stmt,
    limits.STORE_PAGE_ROWS,
    0,
    (last) => Number(last._rowid),
    (cursor, lim) => [...sim, ...whereParams, cursor, lim],
    visit,
  );
}

interface ExplainLevelRow {
  readonly item_id: string;
  readonly status: ItemStatus;
  readonly tier: number;
  readonly tier_source: TierSource;
  readonly tier_model: string | null;
  readonly judge_version: string | null;
  readonly rule_id: string | null;
  readonly rule_target_kind: OwnerRuleTargetKind | null;
  readonly rule_target_id: string | null;
  readonly rule_rule_kind: OwnerRuleKind | null;
  readonly rule_tier: number | null;
  readonly rule_value_json: string | null;
  readonly rule_source_origin: OwnerRuleOrigin | null;
  readonly rule_created_at: number | null;
  readonly rule_updated_at: number | null;
}

const EXPLAIN_ITEM_LEVEL_SQL = buildResolverSql(
  `SELECT items.rowid AS _rowid, items.id, items.account_id, items.source,
     items.parent_item_id, items.conversation_id, items.sender_identity_id, items.body_hash,
     items.tier AS cur_tier, items.tier_source AS cur_tier_source
   FROM items
   WHERE items.id = ? AND items.status = 'live' AND items.tier != ?`,
  'SELECT ifd.item_id, ifd.folder_id FROM cand c CROSS JOIN item_folders ifd ON ifd.item_id = c.id',
  'SELECT ip.item_id, ip.person_id FROM cand c CROSS JOIN item_people ip ON ip.item_id = c.id',
  true,
);

/** Single-statement level explanation from the shared resolver (L0 Amendment 48). */
export function explainItemLevelSql(db: SqliteDatabase, itemId: string): ItemLevelReason | null {
  const row = db
    .prepare(EXPLAIN_ITEM_LEVEL_SQL, 'read_explain_level')
    .get<ExplainLevelRow>(...overrideParams(), itemId, LEVEL_SECRET);
  if (!row) return null;
  const rule: OwnerRule | null =
    row.rule_id === null
      ? null
      : {
          id: row.rule_id,
          target_kind: row.rule_target_kind!,
          target_id: row.rule_target_id!,
          rule_kind: row.rule_rule_kind!,
          tier: row.rule_tier === null ? null : (Number(row.rule_tier) as Level),
          value_json: row.rule_value_json!,
          source_origin: row.rule_source_origin!,
          created_at: Number(row.rule_created_at),
          updated_at: Number(row.rule_updated_at),
        };
  return {
    item_id: row.item_id,
    status: row.status,
    tier: Number(row.tier) as Level,
    tier_source: row.tier_source,
    rule,
    tier_model: row.tier_model,
    judge_version: row.judge_version,
  };
}
