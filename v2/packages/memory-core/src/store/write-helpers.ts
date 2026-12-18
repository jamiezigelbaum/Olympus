// Child-metadata inheritance, parent propagation, and tier-decision helpers for the write path
// (Plan 3.2, R8, Amendments 4, 5, 7, 38 & 42).

import type { SecretScreen } from '../contracts/secret-screen.ts';
import type {
  ImportKeptByRule,
  ImportSettledItemInput,
  ItemOriginal,
  RecordExtractResultInput,
  UpsertChunkInput,
  UpsertItemInput,
  UpsertItemResult,
} from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type Item,
  type ItemStatus,
  type Level,
  type TierSource,
} from '../types.ts';
import {
  deleteChunksForItem,
  purgeDerivedForItem,
  writeChunksForItem,
  type ChunkAnchor,
} from './chunks.ts';
import type { SqliteDatabase } from './driver.ts';
import { parseJsonObject, serializeItemOriginal, sha256Text } from './helpers.ts';
import {
  resolveItemTierSql,
  walkResolvedCandidates,
  type ResolvedItemRow,
  type SingleItemRuleInput,
} from './rule-resolver.ts';
import { execUpsertRule, itemDescendantsCte, recomputeByWhere } from './rules.ts';

export function endedReceipt(
  itemId: string,
  tier: Level,
  tierSource: TierSource,
  savedAt: number,
  flags: { secretDetected?: boolean; created?: boolean; purgedDerived?: boolean } = {},
): UpsertItemResult {
  return {
    item_id: itemId,
    tier,
    tier_source: tierSource,
    saved_at: savedAt,
    body_hash: null,
    screened_hash: null,
    secret_detected: flags.secretDetected ?? false,
    created: flags.created ?? false,
    body_changed: false,
    chunks_replaced: false,
    purged_derived: flags.purgedDerived ?? false,
    original: null,
  };
}

export function computeBodyHash(
  inputHash: string | null | undefined,
  inputText: string | null | undefined,
  fallback: string | null,
): string | null {
  if (inputHash !== undefined) return inputHash;
  if (inputText !== undefined) {
    return inputText !== null && inputText.trim().length > 0 ? sha256Text(inputText) : null;
  }
  return fallback;
}

export function applyItemChunks(params: {
  readonly db: SqliteDatabase;
  readonly dataDir: string;
  readonly limits: Limits;
  readonly anchor: ChunkAnchor;
  readonly chunks: readonly UpsertChunkInput[] | undefined;
  readonly deleteExistingOnOmit: boolean;
  readonly bodyChanged: boolean;
  readonly hadExisting: boolean;
  readonly now: number;
}): { readonly chunksReplaced: boolean; readonly purgedDerived: boolean } {
  const {
    db,
    dataDir,
    limits,
    anchor,
    chunks,
    deleteExistingOnOmit,
    bodyChanged,
    hadExisting,
    now,
  } = params;
  if (anchor.status !== 'live') {
    return {
      chunksReplaced: false,
      purgedDerived: purgeDerivedForItem(db, anchor.id) || Boolean(chunks?.length),
    };
  }
  if (chunks !== undefined) {
    if (bodyChanged && hadExisting) deleteChunksForItem(db, anchor.id);
    const res = writeChunksForItem(db, dataDir, limits, anchor, chunks, now);
    if (!res.applied)
      throw new Error(`Chunk write refused: ${res.reason ?? 'member_not_eligible'}`);
    return { chunksReplaced: true, purgedDerived: false };
  }
  if (deleteExistingOnOmit || (bodyChanged && hadExisting)) {
    return { chunksReplaced: false, purgedDerived: deleteChunksForItem(db, anchor.id) };
  }
  return { chunksReplaced: false, purgedDerived: false };
}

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

/** Single child-metadata inheritance helper (Amendments 4, 5 & 38). */
export function resolveChildFields(
  u: UpsertItemInput | undefined,
  savedEx: DbItemRow | undefined,
  ex: DbItemRow | undefined,
  parent: ParentRow | undefined,
  exInh: { follows_conv: number; follows_folders: number } | undefined,
  now: number,
): InheritedFields {
  const followsConv = !parent
    ? 0
    : !ex
      ? u?.conversation_id == null
        ? 1
        : 0
      : u?.conversation_id !== undefined
        ? u.conversation_id === null
          ? 1
          : 0
        : (exInh?.follows_conv ?? 0);
  const followsFolders = !parent
    ? 0
    : !ex
      ? !u?.folder_ids?.length
        ? 1
        : 0
      : u?.folder_ids !== undefined
        ? u.folder_ids.length === 0
          ? 1
          : 0
        : (exInh?.follows_folders ?? 0);

  const convId =
    followsConv && parent
      ? parent.conversation_id
      : u?.conversation_id !== undefined
        ? u.conversation_id
        : (ex?.conversation_id ?? null);
  const senderId =
    !ex || u?.sender_identity_id !== undefined
      ? (u?.sender_identity_id ?? parent?.sender_identity_id ?? null)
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
  const authoredAt =
    !ex || u?.authored_at !== undefined
      ? (u?.authored_at ?? parent?.authored_at ?? null)
      : ex.authored_at;
  const savedAt = savedEx ? savedEx.saved_at : (u?.saved_at ?? parent?.saved_at ?? now);
  const savedAtEstimated = savedEx
    ? savedEx.saved_at_estimated
    : u?.saved_at_estimated !== undefined
      ? u.saved_at_estimated
        ? 1
        : 0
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

const FOLLOWING_CONV_CTE = itemDescendantsCte(
  'conv_sub',
  'SELECT i.id FROM items i JOIN child_inheritance ci ON ci.item_id = i.id AND ci.follows_conv = 1 WHERE i.parent_item_id = ?',
  { follow: 'follows_conv' },
);

const FOLLOWING_FOLDERS_CTE = itemDescendantsCte(
  'fld_sub',
  'SELECT i.id FROM items i JOIN child_inheritance ci ON ci.item_id = i.id AND ci.follows_folders = 1 WHERE i.parent_item_id = ?',
  { follow: 'follows_folders' },
);

const STRICT_DESCENDANTS_CTE = itemDescendantsCte(
  'item_desc',
  'SELECT id FROM items WHERE parent_item_id = ?',
);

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
  readonly tier: Level;
  readonly tierSource: TierSource;
  readonly tierModel: string | null;
  readonly judgeVersion: string | null;
  readonly judgedHash: string | null;
  readonly judgedAt: number | null;
  readonly screenedHash: string | null;
  readonly secretDetected: boolean;
}

const SECRET_RESULT = (tierSource: TierSource, secretDetected: boolean): TierResolutionResult => ({
  tier: LEVEL_SECRET,
  tierSource,
  tierModel: null,
  judgeVersion: null,
  judgedHash: null,
  judgedAt: null,
  screenedHash: null,
  secretDetected,
});

export function resolveWriteTier(p: {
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
  readonly folders: SingleItemRuleInput['folders'];
  readonly people: SingleItemRuleInput['people'];
  readonly rawTitle: string | null;
  readonly rawMeta: string;
  readonly candBody: string | null;
  readonly bodyHash: string | null;
  readonly bodyChanged: boolean;
}): TierResolutionResult {
  // A Secret item is final: asked first before screening or reading rules (L0 Amendment 42).
  if (p.ex && Number(p.ex.tier) === LEVEL_SECRET) {
    return SECRET_RESULT(p.ex.tier_source, false);
  }
  const imp = p.kind === 'import_settled' ? (p.input as ImportSettledItemInput) : undefined;
  const scr = p.secretScreen.screen({
    title: p.rawTitle,
    body_text: p.candBody,
    metadata: parseJsonObject(p.rawMeta),
  });
  if (scr.secret_detected || (imp !== undefined && imp.settled_tier === LEVEL_SECRET)) {
    return SECRET_RESULT(scr.secret_detected ? 'secret_screen' : imp!.settled_tier_source, true);
  }
  if (!imp && p.bodyChanged && p.ex) {
    p.db.prepare('DELETE FROM item_judge_verdicts WHERE item_id = ?', 'write_clr_jv').run(p.itemId);
  }
  const row = resolveItemTierSql(p.db, {
    itemId: p.itemId,
    accountId: p.accountId,
    source: p.source,
    parentItemId: p.parentItemId,
    conversationId: p.convId,
    senderIdentityId: p.senderId,
    bodyHash: p.bodyHash,
    folders: p.folders,
    people: p.people,
  });
  const ownTier = row.own_tier === null ? null : (Number(row.own_tier) as Level);
  const ancTier = row.anc_tier === null ? null : (Number(row.anc_tier) as Level);
  const screenedHash: string | null =
    imp?.screened_hash ?? p.bodyHash ?? p.ex?.screened_hash ?? null;

  if (imp && Number(row.eff_tier) === LEVEL_SECRET) {
    return SECRET_RESULT(row.eff_source, false);
  }

  let tier: Level = LEVEL_SECURE;
  let tierSource: TierSource = 'pending';
  let tierModel: string | null = null;
  let judgeVersion: string | null = null;
  let judgedHash: string | null = null;
  let judgedAt: number | null = null;

  if (!imp) {
    if (ownTier === null && p.ex && !p.bodyChanged && p.ex.tier_source !== 'owner_rule') {
      tier = p.ex.tier;
      tierSource = p.ex.tier_source;
      tierModel = p.ex.tier_model;
      judgeVersion = p.ex.judge_version;
      judgedHash = p.ex.judged_hash;
      judgedAt = p.ex.judged_at;
      if (ancTier !== null && (ancTier > tier || (tierSource === 'pending' && ancTier >= tier))) {
        tier = ancTier;
        tierSource = 'owner_rule';
        tierModel = judgeVersion = judgedHash = judgedAt = null;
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

  return tier === LEVEL_SECRET
    ? SECRET_RESULT(tierSource, false)
    : {
        tier,
        tierSource,
        tierModel,
        judgeVersion,
        judgedHash,
        judgedAt,
        screenedHash,
        secretDetected: false,
      };
}

/** Amendment 58 fix point: settle imported level through the one resolver and optional item rule. */
export function settleImportedItemLevel(
  db: SqliteDatabase,
  limits: Limits,
  input: ImportSettledItemInput,
  itemId: string,
  bodyHash: string | null,
  now: number,
): {
  readonly tier: Level;
  readonly tierSource: TierSource;
  readonly keptByRule: ImportKeptByRule | null;
} {
  const judgedHash = input.judged_hash ?? bodyHash;
  if (
    input.settled_tier_source === 'judge' &&
    (input.settled_tier === LEVEL_PRIVATE || input.settled_tier === LEVEL_SECURE) &&
    judgedHash
  ) {
    db.prepare(
      `INSERT OR REPLACE INTO item_judge_verdicts(
         item_id, judged_hash, level, judge_version, tier_model, judged_at
       ) VALUES (?, ?, ?, ?, ?, ?)`,
      'write_imp_jv',
    ).run(
      itemId,
      judgedHash,
      input.settled_tier,
      input.judge_version ?? '',
      input.tier_model ?? '',
      input.judged_at ?? now,
    );
  } else {
    db.prepare('DELETE FROM item_judge_verdicts WHERE item_id = ?', 'write_imp_clr_jv').run(itemId);
  }

  let ans: ResolvedItemRow | undefined;
  walkResolvedCandidates(db, limits, 'items.id = ?', [itemId], 'imp_resolve', (rows) => {
    [ans] = rows;
  });
  const ownerSet =
    input.settled_tier_source === 'manual' || input.settled_tier_source === 'owner_rule';
  const keptByRule: ImportKeptByRule | null =
    ans && Number(ans.eff_tier) < input.settled_tier && ans.eff_rule_id !== null
      ? { reason: 'would_lower', rule_id: ans.eff_rule_id }
      : ans && ownerSet && ans.eff_rule_id === null
        ? { reason: 'no_deciding_rule' }
        : null;

  if (keptByRule !== null) {
    execUpsertRule(
      db,
      limits,
      {
        target_kind: 'item',
        target_id: itemId,
        rule_kind: 'tier',
        tier: input.settled_tier,
        source_origin: 'migrator',
      },
      null,
      undefined,
      now,
      'imp_upsert_rule',
    );
  } else {
    recomputeByWhere(db, limits, 'items.id = ?', [itemId], now);
  }

  const row = db
    .prepare('SELECT tier, tier_source FROM items WHERE id = ?', 'imp_get_settled')
    .get<{ tier: number; tier_source: TierSource }>(itemId)!;
  return { tier: Number(row.tier) as Level, tierSource: row.tier_source, keptByRule };
}
