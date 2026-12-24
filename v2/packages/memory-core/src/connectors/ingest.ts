// Shared batch commit (parents before children, people resolution, local original moves, cursor)
// and /v1/ingest handler (Plan 9, R31, Amendments 5, 7, 11, 17, 18, 26, 33).

import { createHash } from 'node:crypto';
import type { NormalizedBatch, NormalizedItem, SourceLocalSpec } from '../contracts/connector.ts';
import type {
  IngestEnvelope,
  IngestHandler,
  IngestItemError,
  IngestResponse,
} from '../contracts/ingest.ts';
import type { Store } from '../contracts/store.ts';
import type { SurfaceTokenRecord } from '../contracts/surface-client.ts';
import type { Limits } from '../limits.ts';
import { resolveIdentityPerson, resolveSenderPeople } from '../people/index.ts';
import {
  createPrivateReadScope,
  ParentItemNotFoundError,
  type ExtractErrorCode,
  type ExtractStatus,
  type FolderCard,
  type GroupingKind,
  type ItemPersonRole,
  type ReadScope,
  type SyncMode,
} from '../types.ts';
import {
  classifyJunkFilePath,
  classifyJunkFilename,
  resolveEffectiveSyncMode,
} from './ingest-filter.ts';
import { buildItemOriginal, validateBatchLocalAttachments } from './local-files.ts';
import { validateNormalizedBatch } from './validate.ts';

export { validateNormalizedBatch };
export type { IngestEnvelope, IngestHandler, IngestItemError, IngestResponse };

export class InvalidBatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidBatchError';
  }
}

export interface BatchCommitOptions {
  readonly store: Store;
  readonly limits: Limits;
  readonly accountId: string;
  readonly source: string;
  readonly defaultPart: string;
  readonly mode: 'connector' | 'push';
  readonly readScope?: ReadScope;
  readonly onEmit?: () => void;
  readonly dataDir?: string;
  readonly localSpec?: SourceLocalSpec;
}

export const hashExternalItemId = (accountId: string, externalId: string): string =>
  createHash('sha256').update(accountId).update('\0').update(externalId).digest('hex');

const hashExternalEntityId = (kind: string, accountId: string, externalId: string): string =>
  createHash('sha256').update(`${kind}\0${accountId}\0${externalId}`).digest('hex');

const EXTRACT_MEDIA = new Set(['audio', 'image', 'document', 'video']);
const lastCommittedPayload = new WeakMap<Store, Map<string, string>>();

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function hashBatchPayload(
  accountId: string,
  source: string,
  defaultPart: string,
  batch: NormalizedBatch,
): string {
  const payload = {
    accountId,
    source,
    defaultPart,
    conversations: batch.conversations ?? null,
    folders: batch.folders ?? null,
    folder_members: batch.folder_members ?? null,
    items: batch.items,
  };
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

function sameCursorJson(
  stored: string | undefined,
  next: Readonly<Record<string, unknown>>,
): boolean {
  if (stored === undefined) return false;
  try {
    return canonicalJson(JSON.parse(stored)) === canonicalJson(next);
  } catch {
    return false;
  }
}

export function orderByParent<T>(
  rows: readonly T[],
  getId: (row: T) => string,
  getParent: (row: T) => string | null | undefined,
): T[] {
  const byId = new Map<string, T[]>();
  for (const r of rows) {
    const id = getId(r);
    const list = byId.get(id) ?? [];
    list.push(r);
    byId.set(id, list);
  }
  const done = new Set<string>();
  const active = new Set<string>();
  const out: T[] = [];
  const visitId = (id: string): void => {
    if (done.has(id) || active.has(id)) return;
    const group = byId.get(id);
    if (!group) return;
    active.add(id);
    for (const r of group) {
      const parent = getParent(r);
      if (parent && parent !== id && byId.has(parent)) visitId(parent);
    }
    active.delete(id);
    done.add(id);
    out.push(...group);
  };
  for (const r of rows) visitId(getId(r));
  return out;
}

const orderExternal = <
  T extends { readonly external_id: string; readonly parent_external_id?: string | null },
>(
  rows: readonly T[] | undefined,
): T[] =>
  orderByParent(
    rows ?? [],
    (r) => r.external_id,
    (r) => r.parent_external_id,
  );

function inferExtractStatus(item: NormalizedItem): ExtractStatus {
  const hasBody = item.body_text != null;
  if (item.defer_media_extract === true && hasBody && item.status !== 'deleted') return 'ready';
  if (item.attachment_ref && item.status !== 'deleted') return 'pending';
  return hasBody || !EXTRACT_MEDIA.has(item.media_kind) ? 'ready' : 'pending';
}

const hasBatchPayload = (batch: NormalizedBatch): boolean =>
  (batch.conversations?.length ?? 0) > 0 ||
  (batch.folders?.length ?? 0) > 0 ||
  batch.items.length > 0 ||
  (batch.folder_members?.length ?? 0) > 0;

function recordCommittedPayload(store: Store, accountId: string, payloadHash: string): void {
  let byAccount = lastCommittedPayload.get(store);
  if (!byAccount) {
    byAccount = new Map<string, string>();
    lastCommittedPayload.set(store, byAccount);
  }
  byAccount.set(accountId, payloadHash);
}

const failBatch = (errors: readonly IngestItemError[]) => ({
  accepted: 0,
  created: 0,
  updated: 0,
  rejected: errors.length,
  errors,
  validationFailed: true,
});

export async function commitNormalizedBatch(
  rawBatch: unknown,
  opts: BatchCommitOptions,
): Promise<IngestResponse & { readonly validationFailed: boolean }> {
  const check = validateNormalizedBatch(rawBatch, {
    limits: opts.limits,
    mode: opts.mode,
    localSpec: opts.localSpec,
  });
  if (!check.ok) return failBatch(check.errors);
  const { batch } = check;
  const localCheck = validateBatchLocalAttachments({
    items: batch.items,
    accountId: opts.accountId,
    dataDir: opts.dataDir,
    localSpec: opts.localSpec,
    itemIdFor: (externalId) => hashExternalItemId(opts.accountId, externalId),
  });
  if (!localCheck.ok) return failBatch(localCheck.errors);

  const { store, accountId, source } = opts;
  const nextCursor = batch.cursor;
  const nextCursorJson = nextCursor !== undefined ? JSON.stringify(nextCursor) : null;
  const payloadHash = hashBatchPayload(accountId, source, opts.defaultPart, batch);

  const advanceCursorIfNeeded = async (): Promise<void> => {
    if (nextCursor === undefined || nextCursorJson === null) return;
    const existingAccount = await store.getAccount(accountId);
    if (!sameCursorJson(existingAccount?.cursor_json, nextCursor)) {
      await store.updateAccountHealth(accountId, { cursor_json: nextCursorJson });
    }
  };

  const scope = opts.readScope ?? createPrivateReadScope('connector-resolve');
  const convMap = new Map<string, string>();
  const folderMap = new Map<string, string>();
  const itemMap = new Map<string, string>();

  const resolveConvId = async (tx: Store, externalId: string): Promise<string | null> => {
    const cached = convMap.get(externalId);
    if (cached !== undefined) return cached;
    const found = (await tx.findConversation(accountId, externalId))?.id ?? null;
    if (found) convMap.set(externalId, found);
    return found;
  };

  const resolveFolderId = async (
    tx: Store,
    externalId: string,
    createGroupingKind?: GroupingKind,
  ): Promise<string | null> => {
    const cached = folderMap.get(externalId);
    if (cached !== undefined) return cached;
    if (tx.findFolder) {
      const found = (await tx.findFolder(accountId, externalId))?.id ?? null;
      if (found) {
        folderMap.set(externalId, found);
        return found;
      }
    } else {
      const candidate = hashExternalEntityId('folder', accountId, externalId);
      const res = await tx.listFolders(scope, {
        filter: { account_id: accountId, folder: candidate },
        limit: 1,
      });
      const rows = Array.isArray(res) ? (res as readonly FolderCard[]) : res.folders;
      const found = rows.find((row) => row.folder_id === candidate)?.folder_id ?? null;
      if (found) {
        folderMap.set(externalId, found);
        return found;
      }
    }
    if (createGroupingKind) {
      const placeholder = await tx.upsertFolder({
        id: hashExternalEntityId('folder', accountId, externalId),
        account_id: accountId,
        external_id: externalId,
        grouping_kind: createGroupingKind,
        name: externalId,
        parent_folder_id: null,
        metadata_json: JSON.stringify({ placeholder: true }),
      });
      folderMap.set(externalId, placeholder.id);
      return placeholder.id;
    }
    return null;
  };

  const runWrites = async () => {
    const nonEmpty = hasBatchPayload(batch);
    if (nonEmpty && lastCommittedPayload.get(store)?.get(accountId) === payloadHash) {
      await advanceCursorIfNeeded();
      return { accepted: 0, created: 0, updated: 0, rejected: 0, validationFailed: false };
    }

    let accepted = 0;
    let created = 0;
    let updated = 0;
    let rejected = 0;
    let filtered = 0;
    const errors: IngestItemError[] = [];
    const keptLocalPlacements: { readonly itemId: string; readonly helperRel: string }[] = [];
    const keptInlinePlacements: { readonly itemId: string; readonly bytes: Uint8Array }[] = [];
    const droppedExternalIds = new Set<string>();

    await store.withWriteBatch(async (tx) => {
      for (const c of orderExternal(batch.conversations)) {
        const parentConvId = c.parent_external_id
          ? await resolveConvId(tx, c.parent_external_id)
          : null;
        const meta: Record<string, unknown> = c.metadata ? { ...c.metadata } : {};
        if (c.roster_complete !== undefined) meta['roster_complete'] = c.roster_complete;
        if (c.roster_synced_at !== undefined) meta['roster_synced_at'] = c.roster_synced_at;
        const saved = await tx.upsertConversation({
          id: hashExternalEntityId('conv', accountId, c.external_id),
          account_id: accountId,
          external_id: c.external_id,
          ...(c.alias_external_ids ? { alias_external_ids: c.alias_external_ids } : {}),
          parent_conversation_id: parentConvId,
          kind: c.kind,
          title: c.title,
          last_item_at: c.last_item_at,
          metadata_json: Object.keys(meta).length > 0 ? JSON.stringify(meta) : undefined,
        });
        convMap.set(c.external_id, saved.id);
        for (const alias of c.alias_external_ids ?? []) convMap.set(alias, saved.id);
        const resolvedParticipants: {
          readonly person_id: string;
          readonly role?: 'owner' | 'admin' | 'member';
          readonly joined_at?: number | null;
        }[] = [];
        for (const p of c.participants ?? []) {
          const res = await resolveIdentityPerson(tx, p, source, true);
          if (res.personId) {
            resolvedParticipants.push({
              person_id: res.personId,
              ...(p.role !== undefined ? { role: p.role } : {}),
              ...(p.joined_at !== undefined ? { joined_at: p.joined_at } : {}),
            });
          }
        }
        const isRoster = c.roster_complete !== undefined || c.roster_synced_at !== undefined;
        if (
          tx.upsertConversationParticipants &&
          (resolvedParticipants.length > 0 || (isRoster && c.roster_complete === true))
        ) {
          await tx.upsertConversationParticipants({
            conversation_id: saved.id,
            participants: resolvedParticipants,
            source: isRoster ? 'roster' : 'observed',
            replace_roster: c.roster_complete === true,
            ...(typeof c.roster_synced_at === 'number' ? { updated_at: c.roster_synced_at } : {}),
          });
        }
      }

      for (const f of orderExternal(batch.folders)) {
        const parentFolderId = f.parent_external_id
          ? await resolveFolderId(tx, f.parent_external_id, f.grouping_kind)
          : null;
        const saved = await tx.upsertFolder({
          id: hashExternalEntityId('folder', accountId, f.external_id),
          account_id: accountId,
          external_id: f.external_id,
          grouping_kind: f.grouping_kind,
          name: f.name,
          parent_folder_id: parentFolderId,
          path: f.path,
          ...(f.default_sync_mode !== undefined ? { default_sync_mode: f.default_sync_mode } : {}),
          metadata_json: f.metadata ? JSON.stringify(f.metadata) : undefined,
        });
        folderMap.set(f.external_id, saved.id);
      }

      const orderedItems = orderExternal(batch.items);
      const itemFolderIdsList: (string[] | undefined)[] = [];
      const referencedFolderIds = new Set<string>();
      for (const item of orderedItems) {
        if (item.folder_external_ids && item.folder_external_ids.length > 0) {
          const fids: string[] = [];
          for (const ext of item.folder_external_ids) {
            const fid = await resolveFolderId(tx, ext, 'folder');
            if (fid !== null) {
              fids.push(fid);
              referencedFolderIds.add(fid);
            }
          }
          itemFolderIdsList.push(fids);
        } else {
          itemFolderIdsList.push(undefined);
        }
      }
      const folderSyncModes: ReadonlyMap<string, SyncMode> =
        referencedFolderIds.size > 0 && tx.resolveFolderSyncModes
          ? await tx.resolveFolderSyncModes(accountId, [...referencedFolderIds])
          : new Map<string, SyncMode>();

      for (let idx = 0; idx < orderedItems.length; idx += 1) {
        const item = orderedItems[idx]!;
        const folderIds = itemFolderIdsList[idx];

        if (item.status !== 'deleted') {
          if (item.parent_external_id && droppedExternalIds.has(item.parent_external_id)) {
            droppedExternalIds.add(item.external_id);
            filtered += 1;
            continue;
          }
          if (item.media_kind !== 'email' && item.message_kind === undefined) {
            const metaPath =
              item.metadata && typeof item.metadata.path === 'string' ? item.metadata.path : null;
            const candidatePath = metaPath ?? item.title ?? item.attachment_ref?.filename ?? null;
            if (classifyJunkFilePath(candidatePath) !== null) {
              droppedExternalIds.add(item.external_id);
              filtered += 1;
              continue;
            }
          } else if (item.parent_external_id != null && item.attachment_ref?.filename) {
            const junkAtt = classifyJunkFilename(item.attachment_ref.filename);
            if (junkAtt === 'os_junk' || junkAtt === 'lock_file') {
              droppedExternalIds.add(item.external_id);
              filtered += 1;
              continue;
            }
          }
        }

        const effectiveSyncMode: SyncMode | null =
          item.status !== 'deleted' && folderIds && folderIds.length > 0
            ? resolveEffectiveSyncMode(folderIds.map((fid) => folderSyncModes.get(fid)))
            : null;
        if (effectiveSyncMode === 'skip') {
          droppedExternalIds.add(item.external_id);
          filtered += 1;
          continue;
        }
        const isNamesOnly = effectiveSyncMode === 'names_only';

        const parentItemId = item.parent_external_id
          ? (itemMap.get(item.parent_external_id) ??
            hashExternalItemId(accountId, item.parent_external_id))
          : null;
        const convId = item.conversation_external_id
          ? await resolveConvId(tx, item.conversation_external_id)
          : null;
        const people: { readonly person_id: string; readonly role: ItemPersonRole }[] = [];
        let senderId: string | null = null;
        if (item.sender) {
          const res = await resolveSenderPeople(
            tx,
            item.sender,
            source,
            Boolean(item.conversation_external_id || item.recipients?.length),
          );
          senderId = res.identityId;
          if (res.personId) people.push({ person_id: res.personId, role: 'sender' });
        }
        for (const r of item.recipients ?? []) {
          const res = await resolveIdentityPerson(tx, r, source, true);
          if (res.personId) people.push({ person_id: res.personId, role: 'recipient' });
        }
        const missingLocal = localCheck.missingLocalItems.has(item);
        if (missingLocal) {
          console.error(
            `[olympus-ingest] missing local attachment for ${source} ${item.external_id}: ${item.attachment_ref?.local_path ?? '(unknown)'} (continuing without missing file)`,
          );
        }
        const original = isNamesOnly || missingLocal ? undefined : buildItemOriginal(item);
        const bodyText = isNamesOnly ? null : item.body_text;
        const extractStatus: ExtractStatus = isNamesOnly
          ? 'skipped'
          : missingLocal
            ? bodyText != null
              ? 'ready'
              : 'skipped'
            : inferExtractStatus(item);
        const extractError: ExtractErrorCode | undefined = isNamesOnly
          ? 'names_only'
          : missingLocal && bodyText == null
            ? 'no_file'
            : undefined;
        try {
          const res = await tx.upsertItem({
            account_id: accountId,
            source,
            part: item.part || opts.defaultPart,
            external_id: item.external_id,
            parent_item_id: parentItemId,
            conversation_id: convId,
            media_kind: item.media_kind,
            message_kind: item.message_kind,
            title: item.title,
            sender_identity_id: senderId,
            is_from_me: item.sender?.is_from_me,
            forwarded_from: item.sender?.forwarded_from,
            quoted_author: item.sender?.quoted_author,
            canonical_url: item.canonical_url,
            body_text: bodyText,
            authored_at: item.authored_at,
            saved_at: item.saved_at,
            saved_at_estimated: item.saved_at_estimated,
            status: item.status,
            superseded_by: item.superseded_by_external_id
              ? (itemMap.get(item.superseded_by_external_id) ??
                hashExternalItemId(accountId, item.superseded_by_external_id))
              : null,
            extract_status: extractStatus,
            ...(extractError !== undefined ? { extract_error: extractError } : {}),
            metadata_json: item.metadata ? JSON.stringify(item.metadata) : undefined,
            ...(folderIds && folderIds.length > 0 ? { folder_ids: folderIds } : {}),
            people: people.length > 0 ? people : undefined,
            reply_to_external_ids: item.reply_to_external_ids,
            ...(original !== undefined ? { original } : {}),
          });
          itemMap.set(item.external_id, res.item_id);
          const helperRel = localCheck.helperRels.get(item);
          if (res.original === 'local' && helperRel !== undefined) {
            keptLocalPlacements.push({ itemId: res.item_id, helperRel });
          } else if (
            res.original === 'local' &&
            item.attachment_ref?.inline_bytes_base64 !== undefined
          ) {
            keptInlinePlacements.push({
              itemId: res.item_id,
              bytes: Buffer.from(item.attachment_ref.inline_bytes_base64.trim(), 'base64'),
            });
          }
          if (res.created) {
            accepted += 1;
            created += 1;
          } else if (res.body_changed) {
            accepted += 1;
            updated += 1;
          }
        } catch (err) {
          if (err instanceof ParentItemNotFoundError) {
            rejected += 1;
            errors.push({ external_id: item.external_id, message: 'parent_external_id not found' });
            continue;
          }
          throw err;
        }
      }

      for (const page of batch.folder_members ?? []) {
        await tx.applyFolderMembers({
          account_id: accountId,
          folder_external_id: page.folder_external_id,
          part: page.part,
          item_external_ids: page.item_external_ids,
          listing: page.listing,
          last: page.last,
        });
      }
    });

    for (const { itemId, helperRel } of keptLocalPlacements) {
      const outcome = await store.placeOriginal({ item_id: itemId, helper_rel: helperRel });
      if (outcome !== 'placed' && outcome !== 'not_wanted') {
        throw new Error(`Failed to place local original for item ${itemId}`);
      }
    }
    if (keptInlinePlacements.length > 0 && store.placeOriginalBytes) {
      for (const { itemId, bytes } of keptInlinePlacements) {
        const outcome = await store.placeOriginalBytes({ item_id: itemId, bytes });
        if (outcome !== 'placed' && outcome !== 'not_wanted') {
          throw new Error(`Failed to place inline original for item ${itemId}`);
        }
      }
    }

    if (rejected === 0) {
      if (nonEmpty) recordCommittedPayload(store, accountId, payloadHash);
      await advanceCursorIfNeeded();
    }
    if (accepted > 0) opts.onEmit?.();
    return {
      accepted,
      created,
      updated,
      rejected,
      ...(filtered > 0 ? { filtered } : {}),
      ...(errors.length > 0 ? { errors } : {}),
      validationFailed: false,
    };
  };

  return runWrites();
}

export function createIngestHandler(deps: {
  readonly store: Store;
  readonly limits: Limits;
  readonly onEmit?: () => void;
  readonly onSuccess?: () => void;
  readonly nowMs?: () => number;
}): IngestHandler {
  return Object.freeze({
    async ingest(
      envelope: IngestEnvelope,
      batch: unknown,
      _token: SurfaceTokenRecord,
    ): Promise<IngestResponse> {
      const { validationFailed, ...reply } = await commitNormalizedBatch(batch, {
        store: deps.store,
        limits: deps.limits,
        accountId: envelope.account_id,
        source: envelope.source,
        defaultPart: envelope.part,
        mode: 'push',
        onEmit: deps.onEmit,
      });
      if (!validationFailed && reply.rejected === 0) {
        const existing = await deps.store.getAccount(envelope.account_id);
        if (existing) {
          const now = (deps.nowMs ?? Date.now)();
          await deps.store.updateAccountHealth(envelope.account_id, {
            status: existing.status === 'paused' ? 'paused' : 'active',
            last_success_at: now,
            last_attempt_at: now,
            next_attempt_at: null,
            consecutive_failures: 0,
            last_error: null,
          });
        }
        deps.onSuccess?.();
      }
      return reply;
    },
  });
}
