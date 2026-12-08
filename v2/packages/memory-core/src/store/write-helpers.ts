// Child-metadata inheritance, parent propagation, and tier-decision helpers for the write path
// (Plan 3.2, R8, Amendments 4, 5 & 7, Fix 2).

import type { SecretScreen } from '../contracts/secret-screen.ts';
import type {
  ImportSettledItemInput,
  RecordExtractResultInput,
  UpsertItemInput,
} from '../contracts/store.ts';
import { LEVEL_SECRET, LEVEL_SECURE, type Item, type Level, type TierSource } from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import { parseJsonObject } from './helpers.ts';
import {
  recomputeItems,
  resolveEffectiveTierForItem,
  resolveOwnRuleTier,
  resolveParentItemRuleTier,
} from './rules.ts';
import type { VectorOps } from './vectors.ts';

export type DbItemRow = Omit<Item, 'is_from_me' | 'saved_at_estimated' | 'extract_partial'> & {
  readonly is_from_me: number;
  readonly saved_at_estimated: number;
  readonly extract_partial: number;
};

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

export function propagateParentChanges(
  db: SqliteDatabase,
  rootId: string,
  convId: string | null,
  folderIds: readonly string[],
  now: number,
  vectorOps: VectorOps,
): boolean {
  const chSt = db.prepare(
    `SELECT c.id, c.conversation_id, ci.follows_conv, ci.follows_folders
     FROM items c JOIN child_inheritance ci ON ci.item_id = c.id
     WHERE c.parent_item_id = ? AND c.status = 'live'`,
    'prop_children',
  );
  const updConv = db.prepare(
    'UPDATE items SET conversation_id = ?, updated_at = ? WHERE id = ?',
    'prop_conv',
  );
  const delF = db.prepare('DELETE FROM item_folders WHERE item_id = ?', 'prop_del_f');
  const insF = db.prepare(
    'INSERT OR IGNORE INTO item_folders(item_id, folder_id, added_at) VALUES (?, ?, ?)',
    'prop_ins_f',
  );
  const fGet = db.prepare('SELECT folder_id FROM item_folders WHERE item_id = ?', 'prop_fget');
  const queue: { id: string; conv: string | null; folders: readonly string[] }[] = [
    { id: rootId, conv: convId, folders: folderIds },
  ];
  const recomputeIds: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const children = chSt.all<{
      id: string;
      conversation_id: string | null;
      follows_conv: number;
      follows_folders: number;
    }>(cur.id);
    for (const ch of children) {
      if (!ch.follows_conv && !ch.follows_folders) continue;
      if (ch.follows_conv) updConv.run(cur.conv, now, ch.id);
      if (ch.follows_folders) {
        delF.run(ch.id);
        for (const fid of cur.folders) insF.run(ch.id, fid, now);
      }
      recomputeIds.push(ch.id);
      const nextFolders = ch.follows_folders
        ? cur.folders
        : fGet.all<{ folder_id: string }>(ch.id).map((r) => r.folder_id);
      queue.push({
        id: ch.id,
        conv: ch.follows_conv ? cur.conv : ch.conversation_id,
        folders: nextFolders,
      });
    }
  }
  return recomputeIds.length > 0
    ? recomputeItems(db, recomputeIds, now, vectorOps).purgedSecret
    : false;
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
  readonly itemId: string;
  readonly accountId: string;
  readonly source: string;
  readonly parentItemId: string | null;
  readonly convId: string | null;
  readonly senderId: string | null;
  readonly folderIds: readonly string[];
  readonly personIds: readonly string[];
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
    itemId,
    accountId,
    source,
    parentItemId,
    convId,
    senderId,
    folderIds,
    personIds,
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

  if (secretDetected) {
    tier = LEVEL_SECRET;
    tierSource =
      scr.secret_detected || keepSecret
        ? 'secret_screen'
        : imp
          ? imp.settled_tier_source
          : 'secret_screen';
    body = null;
    if (scr.secret_detected) {
      title = scr.masked_title;
      metaJson = scr.masked_metadata ? JSON.stringify(scr.masked_metadata) : '{}';
    }
  } else if (imp) {
    const own = resolveOwnRuleTier(db, {
      itemId,
      accountId,
      source,
      conversationId: convId,
      senderIdentityId: senderId,
      folderIds,
      personIds,
    });
    const pTier = resolveParentItemRuleTier(db, parentItemId);
    const effRule =
      own && pTier !== null && pTier > own.tier
        ? { tier: pTier, tierSource: 'owner_rule' as const }
        : (own ?? (pTier !== null ? { tier: pTier, tierSource: 'owner_rule' as const } : null));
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
  } else {
    if (bodyChanged && ex) {
      db.prepare('DELETE FROM item_judge_verdicts WHERE item_id = ?', 'write_clr_jv').run(itemId);
    }
    const own = resolveOwnRuleTier(db, {
      itemId,
      accountId,
      source,
      conversationId: convId,
      senderIdentityId: senderId,
      folderIds,
      personIds,
    });
    if (!own && ex && !bodyChanged && ex.tier_source !== 'owner_rule') {
      tier = ex.tier;
      tierSource = ex.tier_source;
      tierModel = ex.tier_model;
      judgeVersion = ex.judge_version;
      judgedHash = ex.judged_hash;
      judgedAt = ex.judged_at;
      const pTier = resolveParentItemRuleTier(db, parentItemId);
      if (pTier !== null && (pTier > tier || (tierSource === 'pending' && pTier >= tier))) {
        tier = pTier;
        tierSource = 'owner_rule';
        tierModel = null;
        judgeVersion = null;
        judgedHash = null;
        judgedAt = null;
      }
    } else {
      const resolved = resolveEffectiveTierForItem(db, {
        itemId,
        accountId,
        source,
        parentItemId,
        conversationId: convId,
        senderIdentityId: senderId,
        folderIds,
        personIds,
        bodyHash,
      });
      tier = resolved.tier;
      tierSource = resolved.tierSource;
      tierModel = resolved.tierModel;
      judgeVersion = resolved.judgeVersion;
      judgedHash = resolved.judgedHash;
      judgedAt = resolved.judgedAt;
    }
  }
  if (tier === LEVEL_SECRET) body = null;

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
