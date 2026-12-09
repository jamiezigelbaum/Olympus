// Child-metadata inheritance, parent propagation, and tier-decision helpers for the write path
// (Plan 3.2, R8, Amendments 4, 5 & 7, Fix 2, rulings-1213 §5).

import type { SecretScreen } from '../contracts/secret-screen.ts';
import type {
  ImportSettledItemInput,
  ItemOriginal,
  RecordExtractResultInput,
  UpsertItemInput,
} from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import {
  LEVEL_SECRET,
  LEVEL_SECURE,
  type Item,
  type ItemStatus,
  type Level,
  type TierSource,
} from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import { parseJsonObject, serializeItemOriginal } from './helpers.ts';
import { resolveItemTierSql, type SingleItemRuleInput } from './rule-resolver.ts';
import { recomputeByWhere } from './rules.ts';

export type DbItemRow = Omit<Item, 'is_from_me' | 'saved_at_estimated' | 'extract_partial'> & {
  readonly is_from_me: number;
  readonly saved_at_estimated: number;
  readonly extract_partial: number;
  readonly original?: string | null;
};

export function resolveNextOriginalJson(params: {
  readonly kind: 'upsert' | 'extract' | 'import_settled';
  readonly status: ItemStatus;
  readonly tier: Level;
  readonly inputOriginal: ItemOriginal | null | undefined;
  readonly existingOriginal: string | null | undefined;
}): string | null {
  if (params.status !== 'live' || params.tier === LEVEL_SECRET) return null;
  if (params.kind === 'extract') return params.existingOriginal ?? null;
  if (params.inputOriginal === null) return null;
  if (params.inputOriginal !== undefined) return serializeItemOriginal(params.inputOriginal);
  return params.existingOriginal ?? null;
}

export interface ParentRow {
  readonly id: string;
  readonly conversation_id: string | null;
  readonly sender_identity_id: string | null;
  readonly is_from_me: number;
  readonly authored_at: number | null;
  readonly saved_at: number;
  readonly saved_at_estimated: number;
}

export interface InheritedFields {
  readonly followsConv: number;
  readonly followsFolders: number;
  readonly convId: string | null;
  readonly senderId: string | null;
  readonly isFromMe: number;
  readonly authoredAt: number | null;
  readonly savedAt: number;
  readonly savedAtEstimated: number;
}

/**
 * Single child-metadata inheritance helper (Amendments 4 & 5, Fix 2).
 * Explicit `null` on sender, date, or conversation inherits from the parent like omission.
 */
export function resolveChildFields(
  u: UpsertItemInput | undefined,
  ex: DbItemRow | undefined,
  parent: ParentRow | undefined,
  exInh: { follows_conv: number; follows_folders: number } | undefined,
  now: number,
): InheritedFields {
  let followsConv = 0;
  let followsFolders = 0;
  if (parent) {
    if (!ex) {
      followsConv = u?.conversation_id == null ? 1 : 0;
      followsFolders = !u?.folder_ids?.length ? 1 : 0;
    } else {
      followsConv =
        u?.conversation_id !== undefined
          ? u.conversation_id === null
            ? 1
            : 0
          : (exInh?.follows_conv ?? 0);
      followsFolders =
        u?.folder_ids !== undefined
          ? u.folder_ids.length === 0
            ? 1
            : 0
          : (exInh?.follows_folders ?? 0);
    }
  }

  const convId =
    followsConv && parent
      ? parent.conversation_id
      : u?.conversation_id !== undefined
        ? u.conversation_id
        : (ex?.conversation_id ?? null);
  const senderId = !ex
    ? (u?.sender_identity_id ?? parent?.sender_identity_id ?? null)
    : u?.sender_identity_id !== undefined
      ? (u.sender_identity_id ?? parent?.sender_identity_id ?? null)
      : ex.sender_identity_id;
  const isFromMe =
    u?.is_from_me !== undefined
      ? u.is_from_me
        ? 1
        : 0
      : ex
        ? ex.is_from_me
        : u?.sender_identity_id != null
          ? 0
          : (parent?.is_from_me ?? 0);
  const authoredAt = !ex
    ? (u?.authored_at ?? parent?.authored_at ?? null)
    : u?.authored_at !== undefined
      ? (u.authored_at ?? parent?.authored_at ?? null)
      : ex.authored_at;
  const savedAt = ex ? ex.saved_at : (u?.saved_at ?? parent?.saved_at ?? now);
  const savedAtEstimated =
    u?.saved_at_estimated !== undefined
      ? u.saved_at_estimated
        ? 1
        : 0
      : ex
        ? ex.saved_at_estimated
        : (parent?.saved_at_estimated ?? 0);

  return {
    followsConv,
    followsFolders,
    convId,
    senderId,
    isFromMe,
    authoredAt,
    savedAt,
    savedAtEstimated,
  };
}

const FOLLOWING_CONV_CTE =
  'WITH RECURSIVE conv_sub(id) AS (' +
  'SELECT i.id FROM items i ' +
  'JOIN child_inheritance ci ON ci.item_id = i.id AND ci.follows_conv = 1 ' +
  'WHERE i.parent_item_id = ? ' +
  'UNION ' +
  'SELECT i.id FROM items i ' +
  'JOIN conv_sub s ON i.parent_item_id = s.id ' +
  'JOIN child_inheritance ci ON ci.item_id = i.id AND ci.follows_conv = 1)';

const FOLLOWING_FOLDERS_CTE =
  'WITH RECURSIVE fld_sub(id) AS (' +
  'SELECT i.id FROM items i ' +
  'JOIN child_inheritance ci ON ci.item_id = i.id AND ci.follows_folders = 1 ' +
  'WHERE i.parent_item_id = ? ' +
  'UNION ' +
  'SELECT i.id FROM items i ' +
  'JOIN fld_sub s ON i.parent_item_id = s.id ' +
  'JOIN child_inheritance ci ON ci.item_id = i.id AND ci.follows_folders = 1)';

const STRICT_DESCENDANTS_CTE =
  'WITH RECURSIVE item_desc(id) AS (' +
  'SELECT id FROM items WHERE parent_item_id = ? ' +
  'UNION ' +
  'SELECT i.id FROM items i JOIN item_desc s ON i.parent_item_id = s.id)';

export function propagateParentChanges(
  db: SqliteDatabase,
  limits: Limits,
  rootId: string,
  convId: string | null,
  now: number,
): void {
  const hasChild = db
    .prepare('SELECT 1 AS ok FROM items WHERE parent_item_id = ? LIMIT 1', 'prop_has_child')
    .get<{ ok: number }>(rootId);
  if (!hasChild) return;

  db.prepare(
    `${FOLLOWING_CONV_CTE}
     UPDATE items SET conversation_id = ?, updated_at = ?
     WHERE id IN (SELECT id FROM conv_sub) AND conversation_id IS NOT ?`,
    'prop_conv_set',
  ).run(rootId, convId, now, convId);
  db.prepare(
    `${FOLLOWING_FOLDERS_CTE}
     DELETE FROM item_folders WHERE item_id IN (SELECT id FROM fld_sub)`,
    'prop_del_f_set',
  ).run(rootId);
  db.prepare(
    `${FOLLOWING_FOLDERS_CTE}
     INSERT OR IGNORE INTO item_folders(item_id, folder_id, added_at)
     SELECT s.id, rf.folder_id, ?
     FROM fld_sub s
     JOIN item_folders rf ON rf.item_id = ?`,
    'prop_ins_f_set',
  ).run(rootId, now, rootId);
  recomputeByWhere(
    db,
    limits,
    `items.id IN (${STRICT_DESCENDANTS_CTE} SELECT id FROM item_desc)`,
    [rootId],
    now,
  );
}

export interface TierResolutionResult {
  readonly title: string | null;
  readonly metaJson: string;
  readonly body: string | null;
  readonly tier: Level;
  readonly tierSource: TierSource;
  readonly tierModel: string | null;
  readonly judgeVersion: string | null;
  readonly judgedHash: string | null;
  readonly judgedAt: number | null;
  readonly screenedHash: string | null;
  readonly secretDetected: boolean;
}

export function resolveWriteTier(params: {
  readonly db: SqliteDatabase;
  readonly secretScreen: SecretScreen;
  readonly kind: 'upsert' | 'extract' | 'import_settled';
  readonly input: UpsertItemInput | RecordExtractResultInput | ImportSettledItemInput;
  readonly ex: DbItemRow | undefined;
  readonly status: ItemStatus;
  readonly itemId: string;
  readonly accountId: string;
  readonly source: string;
  readonly parentItemId: string | null;
  readonly convId: string | null;
  readonly senderId: string | null;
  readonly folders: SingleItemRuleInput['folders'];
  readonly people: SingleItemRuleInput['people'];
  readonly rawTitle: string | null;
  readonly rawMeta: string;
  readonly candBody: string | null;
  readonly bodyHash: string | null;
  readonly bodyChanged: boolean;
}): TierResolutionResult {
  const {
    db,
    secretScreen,
    kind,
    input,
    ex,
    status,
    itemId,
    accountId,
    source,
    parentItemId,
    convId,
    senderId,
    folders,
    people,
    rawTitle,
    rawMeta,
    candBody,
    bodyHash,
    bodyChanged,
  } = params;
  const isImp = kind === 'import_settled';
  const imp = isImp ? (input as ImportSettledItemInput) : undefined;

  const scr = secretScreen.screen({
    title: rawTitle,
    body_text: candBody,
    metadata: parseJsonObject(rawMeta),
  });
  const keepSecret =
    !bodyChanged && ex?.tier === LEVEL_SECRET && ex.tier_source === 'secret_screen';
  const secretDetected =
    scr.secret_detected || keepSecret || (imp !== undefined && imp.settled_tier === LEVEL_SECRET);

  let title = rawTitle;
  let metaJson = rawMeta;
  let body = candBody;
  let tier: Level = LEVEL_SECURE;
  let tierSource: TierSource = 'pending';
  let tierModel: string | null = null;
  let judgeVersion: string | null = null;
  let judgedHash: string | null = null;
  let judgedAt: number | null = null;
  let screenedHash: string | null = bodyHash ?? ex?.screened_hash ?? null;

  if (secretDetected || status === 'deleted') {
    tier = LEVEL_SECRET;
    tierSource =
      scr.secret_detected || keepSecret
        ? 'secret_screen'
        : imp
          ? imp.settled_tier_source
          : status === 'deleted'
            ? (ex?.tier_source ?? 'manual')
            : 'secret_screen';
    body = null;
    if (scr.secret_detected) {
      title = scr.masked_title;
      metaJson = scr.masked_metadata ? JSON.stringify(scr.masked_metadata) : '{}';
    } else {
      title = null;
      metaJson = '{}';
    }
  } else {
    if (!imp && bodyChanged && ex) {
      db.prepare('DELETE FROM item_judge_verdicts WHERE item_id = ?', 'write_clr_jv').run(itemId);
    }
    const row = resolveItemTierSql(db, {
      itemId,
      accountId,
      source,
      parentItemId,
      conversationId: convId,
      senderIdentityId: senderId,
      bodyHash,
      folders,
      people,
    });
    const ownTier = row.own_tier === null ? null : (Number(row.own_tier) as Level);
    const ancTier = row.anc_tier === null ? null : (Number(row.anc_tier) as Level);

    if (imp) {
      const effRule =
        ownTier !== null && ancTier !== null && ancTier > ownTier
          ? { tier: ancTier, tierSource: 'owner_rule' as const }
          : ownTier !== null
            ? { tier: ownTier, tierSource: row.own_source! }
            : ancTier !== null
              ? { tier: ancTier, tierSource: 'owner_rule' as const }
              : null;
      if (effRule && effRule.tier > imp.settled_tier) {
        tier = effRule.tier;
        tierSource = effRule.tierSource;
      } else {
        tier = imp.settled_tier;
        tierSource = imp.settled_tier_source;
        tierModel = imp.tier_model ?? null;
        judgeVersion = imp.judge_version ?? null;
        judgedHash = imp.judged_hash ?? null;
        judgedAt = imp.judged_at ?? null;
        screenedHash = imp.screened_hash ?? screenedHash;
      }
    } else if (ownTier === null && ex && !bodyChanged && ex.tier_source !== 'owner_rule') {
      tier = ex.tier;
      tierSource = ex.tier_source;
      tierModel = ex.tier_model;
      judgeVersion = ex.judge_version;
      judgedHash = ex.judged_hash;
      judgedAt = ex.judged_at;
      if (ancTier !== null && (ancTier > tier || (tierSource === 'pending' && ancTier >= tier))) {
        tier = ancTier;
        tierSource = 'owner_rule';
        tierModel = null;
        judgeVersion = null;
        judgedHash = null;
        judgedAt = null;
      }
    } else {
      tier = Number(row.eff_tier) as Level;
      tierSource = row.eff_source;
      tierModel = row.tier_model;
      judgeVersion = row.judge_version;
      judgedHash = row.judged_hash;
      judgedAt = row.judged_at;
    }
  }

  if (tier === LEVEL_SECRET) {
    body = null;
    if (!scr.secret_detected) {
      title = null;
      metaJson = '{}';
    }
    tierModel = null;
    judgeVersion = null;
    judgedHash = null;
    judgedAt = null;
  }

  return {
    title,
    metaJson,
    body,
    tier,
    tierSource,
    tierModel,
    judgeVersion,
    judgedHash,
    judgedAt,
    screenedHash,
    secretDetected,
  };
}
