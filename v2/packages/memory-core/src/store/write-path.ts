// Single write transaction entered by typed Store methods
// (Plan 3.2, R8, P10, freeze review A.1-A.6, Amendments 2, 4, 5, 7, 9).

import type { SecretScreen } from '../contracts/secret-screen.ts';
import type {
  ImportSettledItemInput,
  RecordExtractResultInput,
  RecordJudgeVerdictInput,
  RecordJudgeVerdictResult,
  ReplaceChunksInput,
  ReplaceChunksResult,
  RescreenItemResult,
  UpsertItemInput,
  UpsertItemResult,
} from '../contracts/store.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type ExtractStatus,
  type ItemPersonRole,
  type ItemStatus,
  type Level,
  type MessageKind,
  type TierSource,
} from '../types.ts';
import {
  deleteChunksForMembers,
  purgeDerivedForItems,
  writeChunksForItem,
  type ChunkAnchor,
} from './chunks.ts';
import type { SqliteDatabase } from './driver.ts';
import { hashItemId, parseJsonObject, sha256Text } from './helpers.ts';
import { createVectorOps, type VectorOps } from './vectors.ts';
import {
  propagateParentChanges,
  resolveChildFields,
  resolveWriteTier,
  type DbItemRow,
  type ParentRow,
} from './write-helpers.ts';

export type ItemWriteCommand =
  | { readonly kind: 'upsert'; readonly input: UpsertItemInput }
  | { readonly kind: 'extract'; readonly input: RecordExtractResultInput }
  | { readonly kind: 'import_settled'; readonly input: ImportSettledItemInput }
  | { readonly kind: 'verdict'; readonly input: RecordJudgeVerdictInput }
  | { readonly kind: 'replace_chunks'; readonly input: ReplaceChunksInput }
  | { readonly kind: 'rescreen'; readonly itemId: string };

const UPSERT_ITEM_SQL = `INSERT INTO items(
  id, account_id, source, part, external_id, parent_item_id, conversation_id, media_kind,
  message_kind, title, sender_identity_id, is_from_me, forwarded_from, quoted_author,
  canonical_url, body_text, body_hash, authored_at, saved_at, saved_at_estimated, updated_at,
  status, superseded_by, deleted_at, tier, tier_source, tier_model, judge_version,
  judged_hash, judged_at, screened_hash, extract_status, extract_partial, extract_model,
  extract_error, metadata_json
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  part = excluded.part, parent_item_id = excluded.parent_item_id,
  conversation_id = excluded.conversation_id, media_kind = excluded.media_kind,
  message_kind = excluded.message_kind, title = excluded.title,
  sender_identity_id = excluded.sender_identity_id, is_from_me = excluded.is_from_me,
  forwarded_from = excluded.forwarded_from, quoted_author = excluded.quoted_author,
  canonical_url = excluded.canonical_url, body_text = excluded.body_text,
  body_hash = excluded.body_hash, authored_at = excluded.authored_at,
  saved_at_estimated = excluded.saved_at_estimated, updated_at = excluded.updated_at,
  status = excluded.status, superseded_by = excluded.superseded_by,
  deleted_at = excluded.deleted_at, tier = excluded.tier,
  tier_source = excluded.tier_source, tier_model = excluded.tier_model,
  judge_version = excluded.judge_version, judged_hash = excluded.judged_hash,
  judged_at = excluded.judged_at, screened_hash = excluded.screened_hash,
  extract_status = excluded.extract_status, extract_partial = excluded.extract_partial,
  extract_model = excluded.extract_model, extract_error = excluded.extract_error,
  metadata_json = excluded.metadata_json`;

const EDIT_ITEM_SQL = `UPDATE items SET
  title = ?, body_text = ?, body_hash = ?, updated_at = ?,
  tier = ?, tier_source = ?, tier_model = ?, judge_version = ?,
  judged_hash = ?, judged_at = ?, screened_hash = ?, metadata_json = ?
WHERE id = ?`;

function writeEditExisting(
  db: SqliteDatabase,
  secretScreen: SecretScreen,
  ex: DbItemRow,
  input: UpsertItemInput,
  now: number,
  vectorOps: VectorOps,
): UpsertItemResult {
  const candBody = input.body_text !== undefined ? input.body_text : ex.body_text;
  const bodyHash =
    input.body_hash !== undefined
      ? input.body_hash
      : input.body_text !== undefined
        ? input.body_text !== null
          ? sha256Text(input.body_text)
          : null
        : ex.body_hash;
  const bodyChanged = ex.body_hash !== bodyHash;
  const rawMeta = JSON.stringify({ ...parseJsonObject(ex.metadata_json), edited_at: now });
  const folderIds = db
    .prepare('SELECT folder_id FROM item_folders WHERE item_id = ?', 'write_f')
    .all<{ folder_id: string }>(ex.id)
    .map((r) => r.folder_id);
  const personIds = db
    .prepare('SELECT person_id FROM item_people WHERE item_id = ?', 'write_p')
    .all<{ person_id: string }>(ex.id)
    .map((r) => r.person_id);

  const resolved = resolveWriteTier({
    db,
    secretScreen,
    kind: 'upsert',
    input,
    ex,
    itemId: ex.id,
    accountId: ex.account_id,
    source: ex.source,
    parentItemId: ex.parent_item_id,
    convId: ex.conversation_id,
    senderId: ex.sender_identity_id,
    folderIds,
    personIds,
    rawTitle: ex.title,
    rawMeta,
    candBody,
    bodyHash,
    bodyChanged,
  });

  db.prepare(EDIT_ITEM_SQL, 'write_edit_item').run(
    resolved.title,
    resolved.body,
    bodyHash,
    now,
    resolved.tier,
    resolved.tierSource,
    resolved.tierModel,
    resolved.judgeVersion,
    resolved.judgedHash,
    resolved.judgedAt,
    resolved.screenedHash,
    resolved.metaJson,
    ex.id,
  );

  let chunksReplaced = false;
  let purgedDerived = false;
  const releasedSet = new Set<string>();
  const anchor: ChunkAnchor = {
    id: ex.id,
    account_id: ex.account_id,
    conversation_id: ex.conversation_id,
    status: ex.status,
    tier: resolved.tier,
    body_hash: bodyHash,
    body_text: resolved.body,
  };

  if (ex.status !== 'live' || resolved.tier === LEVEL_SECRET) {
    const purged = purgeDerivedForItems(db, [ex.id], vectorOps);
    purgedDerived =
      purged.hadChunks || Boolean(input.chunks?.length) || resolved.tier === LEVEL_SECRET;
    for (const sha of purged.released) releasedSet.add(sha);
  } else if (input.chunks !== undefined) {
    if (bodyChanged) {
      const del = deleteChunksForMembers(db, [ex.id], vectorOps);
      for (const sha of del.released) releasedSet.add(sha);
    }
    const writeRes = writeChunksForItem(db, anchor, input.chunks, now, vectorOps);
    if (!writeRes.applied) {
      throw new Error(`Chunk write refused: ${writeRes.reason ?? 'member_not_eligible'}`);
    }
    for (const sha of writeRes.released) releasedSet.add(sha);
    chunksReplaced = true;
  } else {
    const del = deleteChunksForMembers(db, [ex.id], vectorOps);
    purgedDerived = del.hadChunks;
    for (const sha of del.released) releasedSet.add(sha);
  }

  return {
    item_id: ex.id,
    tier: resolved.tier,
    tier_source: resolved.tierSource,
    saved_at: ex.saved_at,
    body_hash: bodyHash,
    screened_hash: resolved.screenedHash,
    secret_detected: resolved.secretDetected,
    created: false,
    body_changed: bodyChanged,
    chunks_replaced: chunksReplaced,
    purged_derived: purgedDerived,
    released_media_sha256s: [...releasedSet],
  };
}

function writeItemContent(
  db: SqliteDatabase,
  secretScreen: SecretScreen,
  cmd: Extract<ItemWriteCommand, { kind: 'upsert' | 'extract' | 'import_settled' }>,
  vectorOps: VectorOps,
): UpsertItemResult {
  const now = Date.now();
  const isExt = cmd.kind === 'extract';
  const isImp = cmd.kind === 'import_settled';
  const itemId = isExt
    ? cmd.input.item_id
    : hashItemId(cmd.input.account_id, cmd.input.external_id);
  const ex = db
    .prepare('SELECT * FROM items WHERE id = ?', 'write_get_item')
    .get<DbItemRow>(itemId);
  if (isExt && !ex) throw new Error(`Item not found: ${itemId}`);

  const u = isExt ? undefined : cmd.input;
  if (
    cmd.kind === 'upsert' &&
    u?.message_kind === 'edit' &&
    ex !== undefined &&
    ex.source === u.source &&
    ex.part === (u.part ?? 'default')
  ) {
    return writeEditExisting(db, secretScreen, ex, u, now, vectorOps);
  }

  const pick = <T>(v: T | undefined, fb: T): T => (v !== undefined ? v : fb);
  const parentItemId = pick(u?.parent_item_id, ex?.parent_item_id ?? null);
  const parent =
    !isExt && parentItemId
      ? db
          .prepare(
            'SELECT id, conversation_id, sender_identity_id, is_from_me, authored_at, saved_at, saved_at_estimated FROM items WHERE id = ?',
            'write_get_parent',
          )
          .get<ParentRow>(parentItemId)
      : undefined;
  if (!isExt && parentItemId && !parent) {
    throw new Error(`Parent item not found: ${parentItemId}`);
  }

  const exInh =
    !isExt && ex && parent
      ? db
          .prepare(
            'SELECT follows_conv, follows_folders FROM child_inheritance WHERE item_id = ?',
            'write_get_inh',
          )
          .get<{ follows_conv: number; follows_folders: number }>(itemId)
      : undefined;

  const inh = resolveChildFields(u, ex, parent, exInh, now);

  const accountId = u ? u.account_id : ex!.account_id;
  const source = u ? u.source : ex!.source;
  const externalId = u ? u.external_id : ex!.external_id;
  const part = u?.part ?? ex?.part ?? 'default';
  const mediaKind = u ? u.media_kind : ex!.media_kind;
  const rawKind: MessageKind = u?.message_kind ?? ex?.message_kind ?? 'message';
  const messageKind: MessageKind = rawKind === 'edit' ? 'message' : rawKind;
  const rawTitle = pick(u?.title, ex?.title ?? null);
  const status: ItemStatus = u?.status ?? ex?.status ?? 'live';
  const rawMeta = u?.metadata_json ?? ex?.metadata_json ?? '{}';

  const keepExistingExtract = !isExt && !isImp && ex !== undefined;
  const extractStatus: ExtractStatus = isExt
    ? cmd.input.extract_status
    : keepExistingExtract
      ? ex.extract_status
      : (u?.extract_status ?? ex?.extract_status ?? 'pending');
  const extractPartial = isExt
    ? cmd.input.extract_partial !== undefined
      ? cmd.input.extract_partial
        ? 1
        : 0
      : ex!.extract_partial
    : keepExistingExtract
      ? ex.extract_partial
      : u?.extract_partial !== undefined
        ? u.extract_partial
          ? 1
          : 0
        : (ex?.extract_partial ?? 0);
  const extractModel = isExt
    ? pick(cmd.input.extract_model, ex!.extract_model)
    : keepExistingExtract
      ? ex.extract_model
      : pick(u?.extract_model, ex?.extract_model ?? null);
  const extractError = isExt
    ? pick(cmd.input.extract_error, ex!.extract_error)
    : keepExistingExtract
      ? ex.extract_error
      : pick(u?.extract_error, ex?.extract_error ?? null);

  const candBody = pick(cmd.input.body_text, ex?.body_text ?? null);
  const bodyHash =
    cmd.input.body_hash !== undefined
      ? cmd.input.body_hash
      : cmd.input.body_text !== undefined
        ? cmd.input.body_text !== null
          ? sha256Text(cmd.input.body_text)
          : null
        : (ex?.body_hash ?? null);
  const bodyChanged = ex ? ex.body_hash !== bodyHash : bodyHash !== null;

  const folderIds =
    inh.followsFolders && parent
      ? db
          .prepare('SELECT folder_id FROM item_folders WHERE item_id = ?', 'write_pf')
          .all<{ folder_id: string }>(parent.id)
          .map((r) => r.folder_id)
      : u?.folder_ids !== undefined
        ? [...u.folder_ids]
        : ex
          ? db
              .prepare('SELECT folder_id FROM item_folders WHERE item_id = ?', 'write_f')
              .all<{ folder_id: string }>(itemId)
              .map((r) => r.folder_id)
          : [];

  let writePeople: { person_id: string; role: ItemPersonRole }[] | undefined;
  if (!isExt && (!ex || u?.people !== undefined)) {
    const base = u?.people ? [...u.people] : [];
    if (!ex && parent) {
      const hasS = base.some((p) => p.role === 'sender');
      const hasR = base.some((p) => p.role === 'recipient');
      if (!hasS || !hasR) {
        const rows = db
          .prepare(
            "SELECT person_id, role FROM item_people WHERE item_id = ? AND role IN ('sender','recipient')",
            'write_pp',
          )
          .all<{ person_id: string; role: ItemPersonRole }>(parent.id);
        for (const p of rows) {
          if ((p.role === 'sender' && !hasS) || (p.role === 'recipient' && !hasR)) base.push(p);
        }
      }
    }
    if (u?.people !== undefined || base.length > 0) writePeople = base;
  }
  const personIds =
    writePeople !== undefined
      ? writePeople.map((p) => p.person_id)
      : ex
        ? db
            .prepare('SELECT person_id FROM item_people WHERE item_id = ?', 'write_p')
            .all<{ person_id: string }>(itemId)
            .map((r) => r.person_id)
        : [];

  const resolved = resolveWriteTier({
    db,
    secretScreen,
    kind: cmd.kind,
    input: cmd.input,
    ex,
    itemId,
    accountId,
    source,
    parentItemId,
    convId: inh.convId,
    senderId: inh.senderId,
    folderIds,
    personIds,
    rawTitle,
    rawMeta,
    candBody,
    bodyHash,
    bodyChanged,
  });

  db.prepare(UPSERT_ITEM_SQL, 'write_upsert_item').run(
    itemId,
    accountId,
    source,
    part,
    externalId,
    parentItemId,
    inh.convId,
    mediaKind,
    messageKind,
    resolved.title,
    inh.senderId,
    inh.isFromMe,
    pick(u?.forwarded_from, ex?.forwarded_from ?? null),
    pick(u?.quoted_author, ex?.quoted_author ?? null),
    pick(u?.canonical_url, ex?.canonical_url ?? null),
    resolved.body,
    bodyHash,
    inh.authoredAt,
    inh.savedAt,
    inh.savedAtEstimated,
    now,
    status,
    pick(u?.superseded_by, ex?.superseded_by ?? null),
    pick(u?.deleted_at, ex?.deleted_at ?? null),
    resolved.tier,
    resolved.tierSource,
    resolved.tierModel,
    resolved.judgeVersion,
    resolved.judgedHash,
    resolved.judgedAt,
    resolved.screenedHash,
    extractStatus,
    extractPartial,
    extractModel,
    extractError,
    resolved.metaJson,
  );

  if (
    isImp &&
    cmd.input.settled_tier_source === 'judge' &&
    (cmd.input.settled_tier === LEVEL_PRIVATE || cmd.input.settled_tier === LEVEL_SECURE) &&
    (cmd.input.judged_hash ?? bodyHash)
  ) {
    db.prepare(
      `INSERT OR REPLACE INTO item_judge_verdicts(
         item_id, judged_hash, level, judge_version, tier_model, judged_at
       ) VALUES (?, ?, ?, ?, ?, ?)`,
      'write_imp_jv',
    ).run(
      itemId,
      cmd.input.judged_hash ?? bodyHash!,
      cmd.input.settled_tier,
      cmd.input.judge_version ?? '',
      cmd.input.tier_model ?? '',
      cmd.input.judged_at ?? now,
    );
  }
  if (!isExt && parent) {
    db.prepare(
      'INSERT OR REPLACE INTO child_inheritance(item_id, follows_conv, follows_folders) VALUES (?, ?, ?)',
      'write_inh',
    ).run(itemId, inh.followsConv, inh.followsFolders);
  } else if (!isExt && ex && !parent && ex.parent_item_id !== null) {
    db.prepare('DELETE FROM child_inheritance WHERE item_id = ?', 'write_del_inh').run(itemId);
  }
  if (inh.convId && status === 'live') {
    db.prepare(
      'UPDATE conversations SET last_item_at = MAX(COALESCE(last_item_at, 0), ?) WHERE id = ?',
      'write_conv_ts',
    ).run(inh.authoredAt ?? inh.savedAt, inh.convId);
  }
  if (!isExt && (u?.folder_ids !== undefined || inh.followsFolders === 1)) {
    if (ex) db.prepare('DELETE FROM item_folders WHERE item_id = ?', 'write_clr_f').run(itemId);
    const ins = db.prepare(
      'INSERT OR IGNORE INTO item_folders(item_id, folder_id, added_at) VALUES (?, ?, ?)',
      'write_ins_f',
    );
    for (const fid of folderIds) ins.run(itemId, fid, now);
  }
  if (writePeople !== undefined) {
    if (ex) db.prepare('DELETE FROM item_people WHERE item_id = ?', 'write_clr_p').run(itemId);
    const ins = db.prepare(
      'INSERT OR IGNORE INTO item_people(item_id, person_id, role, created_at) VALUES (?, ?, ?, ?)',
      'write_ins_p',
    );
    for (const p of writePeople) ins.run(itemId, p.person_id, p.role, now);
  }
  if (u?.reply_to_external_ids !== undefined) {
    const findDst = db.prepare(
      'SELECT id FROM items WHERE account_id = ? AND external_id = ?',
      'write_find_dst',
    );
    const insEdge = db.prepare(
      `INSERT INTO edges(src_id, account_id, dst_external_id, dst_id, kind, created_at)
       VALUES (?, ?, ?, ?, 'replies_to', ?)
       ON CONFLICT(src_id, dst_external_id, kind) DO UPDATE SET
         dst_id = COALESCE(excluded.dst_id, edges.dst_id)`,
      'write_edge',
    );
    for (const dstExt of u.reply_to_external_ids) {
      insEdge.run(
        itemId,
        accountId,
        dstExt,
        findDst.get<{ id: string }>(accountId, dstExt)?.id ?? null,
        now,
      );
    }
  }
  db.prepare(
    'UPDATE edges SET dst_id = ? WHERE account_id = ? AND dst_external_id = ? AND dst_id IS NULL',
    'write_backfill_edges',
  ).run(itemId, accountId, externalId);
  if (isExt && (extractStatus === 'ready' || extractStatus === 'skipped')) {
    db.prepare(
      "DELETE FROM work_failures WHERE item_id = ? AND stage = 'extract'",
      'write_clr_ext_wf',
    ).run(itemId);
  }

  let chunksReplaced = false;
  let purgedDerived = false;
  const releasedSet = new Set<string>();
  const anchor: ChunkAnchor = {
    id: itemId,
    account_id: accountId,
    conversation_id: inh.convId,
    status,
    tier: resolved.tier,
    body_hash: bodyHash,
    body_text: resolved.body,
  };

  if (status !== 'live' || resolved.tier === LEVEL_SECRET) {
    const purged = purgeDerivedForItems(db, [itemId], vectorOps);
    purgedDerived =
      purged.hadChunks || Boolean(cmd.input.chunks?.length) || resolved.tier === LEVEL_SECRET;
    for (const sha of purged.released) releasedSet.add(sha);
  } else if (cmd.input.chunks !== undefined) {
    if (bodyChanged && ex) {
      const del = deleteChunksForMembers(db, [itemId], vectorOps);
      for (const sha of del.released) releasedSet.add(sha);
    }
    const writeRes = writeChunksForItem(db, anchor, cmd.input.chunks, now, vectorOps);
    if (!writeRes.applied) {
      throw new Error(`Chunk write refused: ${writeRes.reason ?? 'member_not_eligible'}`);
    }
    for (const sha of writeRes.released) releasedSet.add(sha);
    chunksReplaced = true;
  } else if (bodyChanged && ex) {
    const del = deleteChunksForMembers(db, [itemId], vectorOps);
    purgedDerived = del.hadChunks;
    for (const sha of del.released) releasedSet.add(sha);
  }

  if (
    !isExt &&
    ex &&
    (ex.parent_item_id !== parentItemId ||
      ex.conversation_id !== inh.convId ||
      u?.folder_ids !== undefined ||
      inh.followsFolders === 1)
  ) {
    propagateParentChanges(db, itemId, inh.convId, folderIds, now, vectorOps);
  }

  return {
    item_id: itemId,
    tier: resolved.tier,
    tier_source: resolved.tierSource,
    saved_at: inh.savedAt,
    body_hash: bodyHash,
    screened_hash: resolved.screenedHash,
    secret_detected: resolved.secretDetected,
    created: !ex,
    body_changed: bodyChanged,
    chunks_replaced: chunksReplaced,
    purged_derived: purgedDerived,
    released_media_sha256s: [...releasedSet],
  };
}

function handleVerdict(
  db: SqliteDatabase,
  input: RecordJudgeVerdictInput,
): RecordJudgeVerdictResult {
  const ex = db
    .prepare(
      'SELECT id, status, tier, tier_source, body_hash FROM items WHERE id = ?',
      'verdict_get',
    )
    .get<{
      id: string;
      status: ItemStatus;
      tier: Level;
      tier_source: TierSource;
      body_hash: string | null;
    }>(input.item_id);
  if (!ex) throw new Error(`Item not found: ${input.item_id}`);
  const ok =
    (input.level === LEVEL_PRIVATE || input.level === LEVEL_SECURE) &&
    ex.status === 'live' &&
    ex.tier !== LEVEL_SECRET &&
    ex.tier_source === 'pending' &&
    ex.body_hash !== null &&
    ex.body_hash === input.judged_hash;
  if (!ok) {
    return { applied: false, item_id: ex.id, tier: ex.tier, tier_source: ex.tier_source };
  }
  const now = Date.now();
  const judgedAt = input.judged_at ?? now;
  db.prepare(
    `UPDATE items SET tier = ?, tier_source = 'judge', tier_model = ?, judge_version = ?,
       judged_hash = ?, judged_at = ?, updated_at = ? WHERE id = ?`,
    'verdict_apply',
  ).run(input.level, input.model, input.judge_version, input.judged_hash, judgedAt, now, ex.id);
  db.prepare(
    `INSERT OR REPLACE INTO item_judge_verdicts(
       item_id, judged_hash, level, judge_version, tier_model, judged_at
     ) VALUES (?, ?, ?, ?, ?, ?)`,
    'verdict_jv',
  ).run(ex.id, input.judged_hash, input.level, input.judge_version, input.model, judgedAt);
  db.prepare(
    "DELETE FROM work_failures WHERE item_id = ? AND stage = 'judge'",
    'verdict_clr_wf',
  ).run(ex.id);
  return { applied: true, item_id: ex.id, tier: input.level, tier_source: 'judge' };
}

function handleReplaceChunks(
  db: SqliteDatabase,
  input: ReplaceChunksInput,
  vectorOps: VectorOps,
): ReplaceChunksResult {
  const ex = db
    .prepare(
      'SELECT id, account_id, conversation_id, status, tier, body_hash, body_text FROM items WHERE id = ?',
      'chunks_get',
    )
    .get<ChunkAnchor>(input.item_id);
  if (!ex || ex.status !== 'live' || Number(ex.tier) === LEVEL_SECRET) {
    return { applied: false, reason: 'member_not_eligible', released_media_sha256s: [] };
  }
  if (ex.body_hash !== input.expected_body_hash) {
    return { applied: false, reason: 'stale_body', released_media_sha256s: [] };
  }
  const written = writeChunksForItem(db, ex, input.chunks, Date.now(), vectorOps);
  if (!written.applied) {
    return { applied: false, reason: written.reason, released_media_sha256s: [] };
  }
  return { applied: true, released_media_sha256s: written.released };
}

function handleRescreen(
  db: SqliteDatabase,
  secretScreen: SecretScreen,
  itemId: string,
  vectorOps: VectorOps,
): RescreenItemResult {
  const ex = db.prepare('SELECT * FROM items WHERE id = ?', 'rescreen_get').get<DbItemRow>(itemId);
  if (!ex || ex.status !== 'live' || ex.tier === LEVEL_SECRET) {
    return {
      applied: false,
      item_id: itemId,
      tier: ex ? (Number(ex.tier) as Level) : LEVEL_SECURE,
      tier_source: ex?.tier_source ?? 'pending',
      screened_hash: ex?.screened_hash ?? null,
      secret_detected: false,
      purged_derived: false,
      released_media_sha256s: [],
    };
  }
  const now = Date.now();
  const nextScreened = ex.body_hash ?? ex.screened_hash ?? null;
  const scr = secretScreen.screen({
    title: ex.title,
    body_text: ex.body_text,
    metadata: parseJsonObject(ex.metadata_json),
  });
  if (scr.secret_detected) {
    db.prepare(
      `UPDATE items SET tier = ${LEVEL_SECRET}, tier_source = 'secret_screen', body_text = NULL,
         title = ?, metadata_json = ?, screened_hash = ?, tier_model = NULL,
         judge_version = NULL, judged_hash = NULL, judged_at = NULL, updated_at = ?
       WHERE id = ?`,
      'rescreen_hit',
    ).run(
      scr.masked_title,
      scr.masked_metadata ? JSON.stringify(scr.masked_metadata) : '{}',
      nextScreened,
      now,
      ex.id,
    );
    const purged = purgeDerivedForItems(db, [ex.id], vectorOps);
    return {
      applied: true,
      item_id: ex.id,
      tier: LEVEL_SECRET,
      tier_source: 'secret_screen',
      screened_hash: nextScreened,
      secret_detected: true,
      purged_derived: true,
      released_media_sha256s: purged.released,
    };
  }
  db.prepare(
    'UPDATE items SET screened_hash = ?, updated_at = ? WHERE id = ?',
    'rescreen_clean',
  ).run(nextScreened, now, ex.id);
  db.prepare(
    "DELETE FROM work_failures WHERE item_id = ? AND stage = 'screen'",
    'rescreen_clr_wf',
  ).run(ex.id);
  return {
    applied: true,
    item_id: ex.id,
    tier: Number(ex.tier) as Level,
    tier_source: ex.tier_source,
    screened_hash: nextScreened,
    secret_detected: false,
    purged_derived: false,
    released_media_sha256s: [],
  };
}

/** Single internal write transaction entry point (freeze review A.6). Updates vector engine only after commit. */
export function runItemWrite(
  db: SqliteDatabase,
  s: SecretScreen,
  cmd: Extract<ItemWriteCommand, { kind: 'upsert' | 'extract' | 'import_settled' }>,
  onVec?: (ops: VectorOps) => void,
  afterWrite?: () => void,
): UpsertItemResult;
export function runItemWrite(
  db: SqliteDatabase,
  s: SecretScreen,
  cmd: Extract<ItemWriteCommand, { kind: 'verdict' }>,
  onVec?: (ops: VectorOps) => void,
  afterWrite?: () => void,
): RecordJudgeVerdictResult;
export function runItemWrite(
  db: SqliteDatabase,
  s: SecretScreen,
  cmd: Extract<ItemWriteCommand, { kind: 'replace_chunks' }>,
  onVec?: (ops: VectorOps) => void,
  afterWrite?: () => void,
): ReplaceChunksResult;
export function runItemWrite(
  db: SqliteDatabase,
  s: SecretScreen,
  cmd: Extract<ItemWriteCommand, { kind: 'rescreen' }>,
  onVec?: (ops: VectorOps) => void,
  afterWrite?: () => void,
): RescreenItemResult;
export function runItemWrite(
  db: SqliteDatabase,
  secretScreen: SecretScreen,
  cmd: ItemWriteCommand,
  onVec?: (ops: VectorOps) => void,
  afterWrite?: () => void,
): UpsertItemResult | RecordJudgeVerdictResult | ReplaceChunksResult | RescreenItemResult {
  const vectorOps = createVectorOps();
  const result = db.transaction(() => {
    if (cmd.kind === 'verdict') return handleVerdict(db, cmd.input);
    if (cmd.kind === 'replace_chunks') return handleReplaceChunks(db, cmd.input, vectorOps);
    if (cmd.kind === 'rescreen') return handleRescreen(db, secretScreen, cmd.itemId, vectorOps);
    return writeItemContent(db, secretScreen, cmd, vectorOps);
  })();
  onVec?.(vectorOps);
  afterWrite?.();
  return result;
}
