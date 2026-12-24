// Single write transaction entered by typed Store methods
// (Plan 3.2, R8, P10, freeze review A.1-A.6, Amendments 2, 4, 5, 7, 9, 32, 38 & 42).

import type { SecretScreen } from '../contracts/secret-screen.ts';
import type {
  ImportKeptByRule,
  ImportSettledItemInput,
  ImportSettledItemResult,
  ImportedItemInspection,
  ImportedItemKey,
  RecordExtractResultInput,
  RecordJudgeVerdictInput,
  RecordJudgeVerdictResult,
  ReplaceChunksInput,
  ReplaceChunksResult,
  RescreenItemResult,
  UpsertItemInput,
  UpsertItemResult,
} from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import {
  EXTRACT_ERROR_CODES,
  LEVEL_SECRET,
  LEVEL_SECURE,
  ParentItemNotFoundError,
  type ExtractStatus,
  type ItemStatus,
  type MessageKind,
} from '../types.ts';
import { endItem, resolveChunkMediaPaths, runLiveItemStatement } from './chunks.ts';
import type { SqliteDatabase } from './driver.ts';
import {
  assertClosedCode,
  hashItemId,
  originalKindFromRaw,
  parseJsonObject,
  serializeItemOriginal,
} from './helpers.ts';
import type { SingleItemRuleInput } from './rule-resolver.ts';
import { ITEM_SUBTREE_CTE } from './rules.ts';
import {
  applyItemChunks,
  computeBodyHash,
  endedReceipt,
  propagateParentChanges,
  resolveChildFields,
  resolveNextOriginalJson,
  resolveWriteTier,
  settleImportedItemLevel,
  type DbItemRow,
  type ParentRow,
} from './write-helpers.ts';
import {
  handleInspectImportedItems,
  handleReplaceChunks,
  handleRescreen,
  handleVerdict,
  writeEditExisting,
} from './write-ops.ts';

export { runLiveItemStatement } from './chunks.ts';

type ContentWriteCmd =
  | { readonly kind: 'upsert'; readonly input: UpsertItemInput }
  | { readonly kind: 'extract'; readonly input: RecordExtractResultInput }
  | { readonly kind: 'import_settled'; readonly input: ImportSettledItemInput };

const UPSERT_ITEM_SQL =
  'INSERT INTO items(' +
  'id, account_id, source, part, external_id, parent_item_id, conversation_id, media_kind, ' +
  'message_kind, title, sender_identity_id, is_from_me, forwarded_from, quoted_author, ' +
  'canonical_url, body_text, body_hash, authored_at, saved_at, saved_at_estimated, updated_at, ' +
  'status, superseded_by, deleted_at, tier, tier_source, tier_model, judge_version, ' +
  'judged_hash, judged_at, screened_hash, extract_status, extract_partial, extract_model, ' +
  'extract_error, metadata_json, body_chars, original' +
  ') VALUES (' +
  '?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?' +
  ') ON CONFLICT(id) DO UPDATE SET ' +
  'part = excluded.part, parent_item_id = excluded.parent_item_id, ' +
  'conversation_id = excluded.conversation_id, media_kind = excluded.media_kind, ' +
  'message_kind = excluded.message_kind, title = excluded.title, ' +
  'sender_identity_id = excluded.sender_identity_id, is_from_me = excluded.is_from_me, ' +
  'forwarded_from = excluded.forwarded_from, quoted_author = excluded.quoted_author, ' +
  'canonical_url = excluded.canonical_url, body_text = excluded.body_text, ' +
  'body_hash = excluded.body_hash, authored_at = excluded.authored_at, ' +
  'updated_at = excluded.updated_at, status = excluded.status, ' +
  'superseded_by = excluded.superseded_by, deleted_at = excluded.deleted_at, ' +
  'tier = excluded.tier, tier_source = excluded.tier_source, tier_model = excluded.tier_model, ' +
  'judge_version = excluded.judge_version, judged_hash = excluded.judged_hash, ' +
  'judged_at = excluded.judged_at, screened_hash = excluded.screened_hash, ' +
  'extract_status = excluded.extract_status, extract_partial = excluded.extract_partial, ' +
  'extract_model = excluded.extract_model, extract_error = excluded.extract_error, ' +
  'metadata_json = excluded.metadata_json, body_chars = excluded.body_chars, ' +
  'original = excluded.original';

const INSERT_SKELETON_SQL =
  'INSERT INTO items(' +
  'id, account_id, source, part, external_id, parent_item_id, conversation_id, media_kind, ' +
  'message_kind, sender_identity_id, authored_at, saved_at, saved_at_estimated, updated_at, ' +
  'superseded_by, extract_status' +
  ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'skipped')";

const BINARY_EXTRACT_KINDS = new Set(['document', 'image', 'audio', 'video']);
const BINARY_VERSION_META_KEYS = [
  'rev',
  'content_hash',
  'md5Checksum',
  'headRevisionId',
  'mtime_ms',
  'modifiedTime',
  'size_bytes',
] as const;

function hasBinaryRevisionChanged(existing: DbItemRow, input: UpsertItemInput): boolean {
  if (input.original !== undefined && input.original !== null && existing.original != null) {
    if (serializeItemOriginal(input.original) !== existing.original) return true;
  }
  if (
    input.metadata_json &&
    existing.metadata_json &&
    input.metadata_json !== existing.metadata_json
  ) {
    const prevMeta = parseJsonObject(existing.metadata_json);
    const nextMeta = parseJsonObject(input.metadata_json);
    for (const key of BINARY_VERSION_META_KEYS) {
      const a = prevMeta[key];
      const b = nextMeta[key];
      if (a !== undefined && b !== undefined && a !== b) return true;
    }
  }
  return false;
}

interface ItemRelationsInput {
  readonly db: SqliteDatabase;
  readonly isExt: boolean;
  readonly ex: DbItemRow | undefined;
  readonly effectiveEx: DbItemRow | undefined;
  readonly wasDeleted: boolean;
  readonly parent: ParentRow | undefined;
  readonly itemId: string;
  readonly accountId: string;
  readonly externalId: string;
  readonly followsConv: number;
  readonly followsFolders: number;
  readonly u: UpsertItemInput | ImportSettledItemInput | undefined;
  readonly callerPeople: UpsertItemInput['people'] | undefined;
  readonly inheritSender: boolean;
  readonly inheritRecipient: boolean;
  readonly now: number;
}

function writeItemRelations(r: ItemRelationsInput): void {
  const { db, isExt, ex, effectiveEx, wasDeleted, parent, itemId, accountId, externalId, u, now } =
    r;
  if (!isExt && parent) {
    db.prepare(
      'INSERT OR REPLACE INTO child_inheritance(item_id, follows_conv, follows_folders) VALUES (?, ?, ?)',
      'write_inh',
    ).run(itemId, r.followsConv, r.followsFolders);
  } else if (!isExt && effectiveEx && !parent && effectiveEx.parent_item_id !== null) {
    db.prepare('DELETE FROM child_inheritance WHERE item_id = ?', 'write_del_inh').run(itemId);
  }
  if (!isExt && r.followsFolders === 1 && parent) {
    if (ex) db.prepare('DELETE FROM item_folders WHERE item_id = ?', 'write_clr_f').run(itemId);
    db.prepare(
      `INSERT OR IGNORE INTO item_folders(item_id, folder_id, added_at)
       SELECT ?, folder_id, ? FROM item_folders WHERE item_id = ?`,
      'write_copy_pf',
    ).run(itemId, now, parent.id);
  } else if (!isExt && u?.folder_ids !== undefined) {
    if (ex) db.prepare('DELETE FROM item_folders WHERE item_id = ?', 'write_clr_f').run(itemId);
    const ins = db.prepare(
      'INSERT OR IGNORE INTO item_folders(item_id, folder_id, added_at) VALUES (?, ?, ?)',
      'write_ins_f',
    );
    for (const fid of u.folder_ids) ins.run(itemId, fid, now);
  }
  if (
    !isExt &&
    (r.callerPeople !== undefined || r.inheritSender || r.inheritRecipient || wasDeleted)
  ) {
    if (ex) db.prepare('DELETE FROM item_people WHERE item_id = ?', 'write_clr_p').run(itemId);
    if (r.callerPeople && r.callerPeople.length > 0) {
      const ins = db.prepare(
        'INSERT OR IGNORE INTO item_people(item_id, person_id, role, created_at) VALUES (?, ?, ?, ?)',
        'write_ins_p',
      );
      for (const p of r.callerPeople) ins.run(itemId, p.person_id, p.role, now);
    }
    if (parent && (r.inheritSender || r.inheritRecipient)) {
      db.prepare(
        `INSERT OR IGNORE INTO item_people(item_id, person_id, role, created_at)
         SELECT ?, person_id, role, ? FROM item_people
         WHERE item_id = ? AND ((? = 1 AND role = 'sender') OR (? = 1 AND role = 'recipient'))`,
        'write_copy_pp',
      ).run(itemId, now, parent.id, r.inheritSender ? 1 : 0, r.inheritRecipient ? 1 : 0);
    }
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
}

function writeItemContent(
  db: SqliteDatabase,
  dataDir: string,
  limits: Limits,
  secretScreen: SecretScreen,
  cmd: ContentWriteCmd,
): UpsertItemResult | ImportSettledItemResult {
  const now = Date.now();
  const isExt = cmd.kind === 'extract';
  const isImp = cmd.kind === 'import_settled';
  const finish = (
    receipt: UpsertItemResult,
    keptByRule: ImportKeptByRule | null = null,
  ): UpsertItemResult | ImportSettledItemResult =>
    isImp ? { ...receipt, kept_by_rule: keptByRule } : receipt;
  const itemId = isExt
    ? cmd.input.item_id
    : hashItemId(cmd.input.account_id, cmd.input.external_id);
  const ex = db
    .prepare('SELECT * FROM items WHERE id = ?', 'write_get_item')
    .get<DbItemRow>(itemId);
  if (isExt && !ex) throw new Error(`Item not found: ${itemId}`);
  if (ex && Number(ex.tier) === LEVEL_SECRET) {
    return finish(endedReceipt(ex.id, LEVEL_SECRET, ex.tier_source, ex.saved_at));
  }
  if (cmd.input.extract_error !== undefined && cmd.input.extract_error !== null) {
    assertClosedCode(cmd.input.extract_error, EXTRACT_ERROR_CODES, 'extract_error');
  }
  resolveChunkMediaPaths(dataDir, cmd.input.chunks);
  if (isExt && ex!.status === 'deleted') {
    return endedReceipt(ex!.id, LEVEL_SECURE, 'pending', ex!.saved_at);
  }

  const u = isExt ? undefined : cmd.input;
  const wasDeleted = !isExt && ex?.status === 'deleted';
  if (
    cmd.kind === 'upsert' &&
    u?.message_kind === 'edit' &&
    ex !== undefined &&
    !wasDeleted &&
    ex.source === u.source &&
    ex.part === (u.part ?? 'default')
  ) {
    return writeEditExisting(db, dataDir, limits, secretScreen, ex, u, now);
  }

  const effectiveEx = wasDeleted ? undefined : ex;
  const pick = <T>(v: T | undefined, fb: T): T => (v !== undefined ? v : fb);
  const parentItemId = pick(u?.parent_item_id, effectiveEx?.parent_item_id ?? null);
  const parent =
    !isExt && parentItemId
      ? db
          .prepare(
            'SELECT id, conversation_id, sender_identity_id, is_from_me, authored_at, saved_at, saved_at_estimated FROM items WHERE id = ?',
            'write_get_parent',
          )
          .get<ParentRow>(parentItemId)
      : undefined;
  if (!isExt && parentItemId && !parent) throw new ParentItemNotFoundError(parentItemId);

  const exInh =
    !isExt && effectiveEx && parent
      ? db
          .prepare(
            'SELECT follows_conv, follows_folders FROM child_inheritance WHERE item_id = ?',
            'write_get_inh',
          )
          .get<{ follows_conv: number; follows_folders: number }>(itemId)
      : undefined;

  const inh = resolveChildFields(u, ex, effectiveEx, parent, exInh, now);
  const accountId = u ? u.account_id : ex!.account_id;
  const source = ex ? ex.source : u!.source;
  const externalId = u ? u.external_id : ex!.external_id;
  const part = u?.part ?? effectiveEx?.part ?? ex?.part ?? 'default';
  const mediaKind = u ? u.media_kind : ex!.media_kind;
  const rawKind: MessageKind = u?.message_kind ?? effectiveEx?.message_kind ?? 'message';
  const messageKind: MessageKind = rawKind === 'edit' ? 'message' : rawKind;
  const status: ItemStatus = isExt
    ? ex!.status
    : (u?.status ?? (wasDeleted ? 'live' : ex?.status) ?? 'live');
  const supersededBy = pick(u?.superseded_by, effectiveEx?.superseded_by ?? null);

  const insertSkeletonIfNew = (): void => {
    if (ex) return;
    runLiveItemStatement({ tier: LEVEL_SECURE, status: 'live' }, () =>
      db
        .prepare(INSERT_SKELETON_SQL, 'write_ins_skeleton')
        .run(
          itemId,
          accountId,
          source,
          part,
          externalId,
          parentItemId,
          inh.convId,
          mediaKind,
          messageKind,
          inh.senderId,
          inh.authoredAt,
          inh.savedAt,
          inh.savedAtEstimated,
          now,
          supersededBy,
        ),
    );
  };

  if (status === 'deleted') {
    insertSkeletonIfNew();
    const deletedAt = u?.deleted_at ?? now;
    let hadChunks = endItem(db, {
      kind: 'deleted',
      itemId,
      deletedAt,
      now,
    });
    const descendants = db
      .prepare(
        `${ITEM_SUBTREE_CTE}
         SELECT i.id FROM item_sub d
         CROSS JOIN items i ON i.id = d.id
         WHERE i.id != ? AND i.status = 'live'`,
        'write_delete_descendants',
      )
      .all<{ id: string }>(limits.LIST_MAX_LIMIT, itemId, itemId);
    for (const child of descendants) {
      if (
        endItem(db, {
          kind: 'deleted',
          itemId: child.id,
          deletedAt,
          now,
        })
      ) {
        hadChunks = true;
      }
    }
    return finish(
      endedReceipt(itemId, LEVEL_SECURE, 'pending', inh.savedAt, {
        created: !ex,
        purgedDerived: hadChunks || Boolean(cmd.input.chunks?.length),
      }),
    );
  }

  const rawTitle = pick(u?.title, effectiveEx?.title ?? null);
  const rawMeta = u?.metadata_json ?? effectiveEx?.metadata_json ?? '{}';
  const isBinaryItem = Boolean(
    effectiveEx &&
      (effectiveEx.original != null ||
        u?.original != null ||
        effectiveEx.extract_model != null ||
        BINARY_EXTRACT_KINDS.has(effectiveEx.media_kind)),
  );
  const binaryContentChanged =
    !isExt &&
    !isImp &&
    effectiveEx !== undefined &&
    u !== undefined &&
    isBinaryItem &&
    u.body_text == null &&
    hasBinaryRevisionChanged(effectiveEx, u);
  const preserveExtractedBody =
    !isExt &&
    !isImp &&
    effectiveEx !== undefined &&
    effectiveEx.extract_status === 'ready' &&
    effectiveEx.body_text !== null &&
    u?.body_text === null &&
    isBinaryItem &&
    !binaryContentChanged;
  const candBody = binaryContentChanged
    ? null
    : preserveExtractedBody
      ? effectiveEx.body_text
      : pick(cmd.input.body_text, effectiveEx?.body_text ?? null);
  const gainedOriginal =
    !isExt &&
    !isImp &&
    effectiveEx !== undefined &&
    effectiveEx.extract_status !== 'ready' &&
    effectiveEx.body_text === null &&
    effectiveEx.original == null &&
    u?.original != null &&
    candBody === null &&
    u.extract_status === 'pending';
  const gainedBody =
    !isExt &&
    !isImp &&
    effectiveEx !== undefined &&
    effectiveEx.extract_status !== 'ready' &&
    effectiveEx.body_text === null &&
    candBody !== null &&
    u?.extract_status === 'ready';
  const keepExtract =
    !isExt &&
    !isImp &&
    effectiveEx !== undefined &&
    !gainedOriginal &&
    !gainedBody &&
    !binaryContentChanged;
  const extractStatus: ExtractStatus = isExt
    ? cmd.input.extract_status
    : binaryContentChanged
      ? 'pending'
      : keepExtract
        ? effectiveEx.extract_status
        : (u?.extract_status ?? 'pending');
  const extractPartial = isExt
    ? cmd.input.extract_partial !== undefined
      ? cmd.input.extract_partial
        ? 1
        : 0
      : ex!.extract_partial
    : keepExtract
      ? effectiveEx.extract_partial
      : binaryContentChanged
        ? 0
        : u?.extract_partial
          ? 1
          : 0;
  const extractModel = isExt
    ? pick(cmd.input.extract_model, ex!.extract_model)
    : keepExtract
      ? effectiveEx.extract_model
      : binaryContentChanged
        ? null
        : (u?.extract_model ?? null);
  const rawExtractError = isExt
    ? pick(cmd.input.extract_error, ex!.extract_error)
    : keepExtract
      ? effectiveEx.extract_error
      : gainedOriginal || gainedBody || binaryContentChanged
        ? null
        : (u?.extract_error ?? null);
  // Prevent silent `<none>` skips on live non-Secret items: every skip carries an explicit reason.
  const extractError =
    extractStatus === 'skipped' && rawExtractError === null ? 'no_file' : rawExtractError;

  const effectiveBodyInput = binaryContentChanged
    ? null
    : preserveExtractedBody
      ? undefined
      : cmd.input.body_text;
  const bodyHash = computeBodyHash(
    cmd.input.body_hash,
    effectiveBodyInput,
    effectiveEx?.body_hash ?? null,
  );
  const bodyChanged = effectiveEx ? effectiveEx.body_hash !== bodyHash : bodyHash !== null;
  if (binaryContentChanged) {
    db.prepare(
      "DELETE FROM work_failures WHERE item_id = ? AND stage = 'extract'",
      'write_clear_extract_wf_on_edit',
    ).run(itemId);
  }

  const foldersSpec: SingleItemRuleInput['folders'] =
    inh.followsFolders && parent
      ? { kind: 'table', itemId: parent.id }
      : u?.folder_ids !== undefined
        ? { kind: 'list', ids: u.folder_ids }
        : ex
          ? { kind: 'table', itemId }
          : { kind: 'none' };

  const callerPeople = !isExt && u?.people !== undefined ? u.people : undefined;
  const inheritParentPeople = !isExt && !effectiveEx && parent !== undefined;
  const inheritSender =
    inheritParentPeople && !(callerPeople?.some((p) => p.role === 'sender') ?? false);
  const inheritRecipient =
    inheritParentPeople && !(callerPeople?.some((p) => p.role === 'recipient') ?? false);
  const peopleSpec: SingleItemRuleInput['people'] =
    !isExt && (!effectiveEx || callerPeople !== undefined)
      ? {
          kind: 'write',
          ids: (callerPeople ?? []).map((p) => p.person_id),
          inheritParentId: inheritParentPeople ? parent.id : null,
          inheritSender,
          inheritRecipient,
        }
      : { kind: 'table', itemId };

  const resolved = resolveWriteTier({
    db,
    secretScreen,
    kind: cmd.kind,
    input: cmd.input,
    ex: effectiveEx,
    itemId,
    accountId,
    source,
    parentItemId,
    convId: inh.convId,
    senderId: inh.senderId,
    folders: foldersSpec,
    people: peopleSpec,
    rawTitle,
    rawMeta,
    candBody,
    bodyHash,
    bodyChanged,
  });

  const writeRelations = (): void =>
    writeItemRelations({
      db,
      isExt,
      ex,
      effectiveEx,
      wasDeleted,
      parent,
      itemId,
      accountId,
      externalId,
      followsConv: inh.followsConv,
      followsFolders: inh.followsFolders,
      u,
      callerPeople,
      inheritSender,
      inheritRecipient,
      now,
    });

  const maybePropagate = (): void => {
    if (
      !isExt &&
      ex &&
      (ex.parent_item_id !== parentItemId ||
        ex.conversation_id !== inh.convId ||
        u?.folder_ids !== undefined ||
        inh.followsFolders === 1)
    ) {
      propagateParentChanges(db, limits, itemId, inh.convId, now);
    }
  };

  if (resolved.tier === LEVEL_SECRET) {
    insertSkeletonIfNew();
    if (ex && !isExt) {
      runLiveItemStatement({ tier: LEVEL_SECURE, status: 'live' }, () =>
        db
          .prepare(
            `UPDATE items SET parent_item_id = ?, conversation_id = ?, sender_identity_id = ?,
               authored_at = ?, superseded_by = ?, updated_at = ? WHERE id = ?`,
            'write_kept_refs',
          )
          .run(parentItemId, inh.convId, inh.senderId, inh.authoredAt, supersededBy, now, itemId),
      );
    }
    writeRelations();
    endItem(db, {
      kind: 'secret',
      itemId,
      tierSource: resolved.tierSource,
      status: status === 'superseded' ? 'superseded' : 'live',
      now,
    });
    maybePropagate();
    return finish(
      endedReceipt(itemId, LEVEL_SECRET, resolved.tierSource, inh.savedAt, {
        secretDetected: resolved.secretDetected,
        created: !effectiveEx,
        purgedDerived: true,
      }),
    );
  }

  const nextOriginalJson = resolveNextOriginalJson({
    kind: cmd.kind,
    status,
    tier: resolved.tier,
    inputOriginal: u?.original,
    existingOriginal: effectiveEx?.original,
  });

  runLiveItemStatement({ tier: resolved.tier, status }, () =>
    db
      .prepare(UPSERT_ITEM_SQL, 'write_upsert_item')
      .run(
        itemId,
        accountId,
        source,
        part,
        externalId,
        parentItemId,
        inh.convId,
        mediaKind,
        messageKind,
        rawTitle,
        inh.senderId,
        inh.isFromMe,
        pick(u?.forwarded_from, effectiveEx?.forwarded_from ?? null),
        pick(u?.quoted_author, effectiveEx?.quoted_author ?? null),
        pick(u?.canonical_url, effectiveEx?.canonical_url ?? null),
        candBody,
        bodyHash,
        inh.authoredAt,
        inh.savedAt,
        inh.savedAtEstimated,
        now,
        status,
        supersededBy,
        pick(u?.deleted_at, effectiveEx?.deleted_at ?? null),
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
        rawMeta,
        candBody === null ? 0 : candBody.length,
        nextOriginalJson,
      ),
  );

  if (inh.convId && status === 'live') {
    db.prepare(
      'UPDATE conversations SET last_item_at = MAX(COALESCE(last_item_at, 0), ?) WHERE id = ?',
      'write_conv_ts',
    ).run(inh.authoredAt ?? inh.savedAt, inh.convId);
  }
  writeRelations();
  if (isExt && (extractStatus === 'ready' || extractStatus === 'skipped')) {
    db.prepare(
      "DELETE FROM work_failures WHERE item_id = ? AND stage = 'extract'",
      'write_clr_ext_wf',
    ).run(itemId);
  }

  const settled =
    isImp && status === 'live'
      ? settleImportedItemLevel(db, limits, cmd.input, itemId, bodyHash, now)
      : { tier: resolved.tier, tierSource: resolved.tierSource, keptByRule: null };

  const { chunksReplaced, purgedDerived } = applyItemChunks({
    db,
    dataDir,
    limits,
    anchor: {
      id: itemId,
      account_id: accountId,
      conversation_id: inh.convId,
      status,
      tier: settled.tier,
      body_hash: bodyHash,
      body_text: candBody,
    },
    chunks: cmd.input.chunks,
    deleteExistingOnOmit: false,
    bodyChanged,
    hadExisting: effectiveEx !== undefined,
    now,
  });

  maybePropagate();

  return finish(
    {
      item_id: itemId,
      tier: settled.tier,
      tier_source: settled.tierSource,
      saved_at: inh.savedAt,
      body_hash: bodyHash,
      screened_hash: resolved.screenedHash,
      secret_detected: resolved.secretDetected,
      created: !effectiveEx,
      body_changed: bodyChanged,
      chunks_replaced: chunksReplaced,
      purged_derived: purgedDerived,
      original: originalKindFromRaw(nextOriginalJson),
    },
    settled.keptByRule,
  );
}

/** Single internal write transaction entry point (freeze review A.6, Amendment 42). */
export function runWriteTx<T>(
  db: SqliteDatabase,
  afterWrite: (() => void) | undefined,
  fn: () => T,
): T {
  const result = db.transaction(fn)();
  afterWrite?.();
  return result;
}

export function createItemWriters(
  db: SqliteDatabase,
  dataDir: string,
  limits: Limits,
  secretScreen: SecretScreen,
  afterWrite?: () => void,
) {
  const run = async <T>(fn: () => T): Promise<T> => runWriteTx(db, afterWrite, fn);
  return {
    upsertItem: (input: UpsertItemInput): Promise<UpsertItemResult> =>
      run(() => writeItemContent(db, dataDir, limits, secretScreen, { kind: 'upsert', input })),
    recordJudgeVerdict: (input: RecordJudgeVerdictInput): Promise<RecordJudgeVerdictResult> =>
      run(() => handleVerdict(db, input)),
    recordExtractResult: (input: RecordExtractResultInput): Promise<UpsertItemResult> =>
      run(() => writeItemContent(db, dataDir, limits, secretScreen, { kind: 'extract', input })),
    importSettledItem: (input: ImportSettledItemInput): Promise<ImportSettledItemResult> =>
      run(
        () =>
          writeItemContent(db, dataDir, limits, secretScreen, {
            kind: 'import_settled',
            input,
          }) as ImportSettledItemResult,
      ),
    inspectImportedItems: async (
      keys: readonly ImportedItemKey[],
    ): Promise<readonly (ImportedItemInspection | null)[]> =>
      handleInspectImportedItems(db, limits, keys),
    replaceChunks: (input: ReplaceChunksInput): Promise<ReplaceChunksResult> =>
      run(() => handleReplaceChunks(db, dataDir, limits, input)),
    rescreenItem: (itemId: string): Promise<RescreenItemResult> =>
      run(() => handleRescreen(db, secretScreen, itemId)),
  };
}
