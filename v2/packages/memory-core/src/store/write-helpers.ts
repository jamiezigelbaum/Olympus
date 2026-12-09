// Child-metadata inheritance, parent propagation, and tier-decision helpers for the write path
// (Plan 3.2, R8, Amendments 4, 5 & 7, Fix 2).

import type { SecretScreen } from '../contracts/secret-screen.ts';
import type {
  ImportSettledItemInput,
  ItemOriginal,
  RecordExtractResultInput,
  UpsertItemInput,
} from '../contracts/store.ts';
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
import {
  queryItemDescendants,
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

export function propagateParentChanges(
  db: SqliteDatabase,
  rootId: string,
  convId: string | null,
  folderIds: readonly string[],
  now: number,
  vectorOps: VectorOps,
): void {
  const descendants = queryItemDescendants(db, rootId);
  if (descendants.length === 0) return;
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
  const convByItem = new Map<string, string | null>([[rootId, convId]]);
  const foldersByItem = new Map<string, readonly string[]>([[rootId, folderIds]]);
  const liveIds: string[] = [];

  for (const desc of descendants) {
    const parentConv = convByItem.get(desc.parent_item_id) ?? null;
    const parentFolders = foldersByItem.get(desc.parent_item_id) ?? [];
    if (desc.follows_conv === 1) {
      if (desc.conversation_id !== parentConv) updConv.run(parentConv, now, desc.id);
      convByItem.set(desc.id, parentConv);
    } else {
      convByItem.set(desc.id, desc.conversation_id);
    }
    if (desc.follows_folders === 1) {
      delF.run(desc.id);
      for (const fid of parentFolders) insF.run(desc.id, fid, now);
      foldersByItem.set(desc.id, parentFolders);
    } else {
      foldersByItem.set(
        desc.id,
        fGet.all<{ folder_id: string }>(desc.id).map((r) => r.folder_id),
      );
    }
    if (desc.status === 'live') liveIds.push(desc.id);
  }
  if (liveIds.length > 0) recomputeItems(db, liveIds, now, vectorOps);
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
