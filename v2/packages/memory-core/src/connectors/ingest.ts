// Shared batch commit (parents before children, people resolution, local original moves, cursor)
// and /v1/ingest handler (Plan 9, R31, Amendments 5, 7, 11, 17, 18, 26).

import { createHash } from 'node:crypto';
import type { NormalizedBatch, NormalizedItem, SourceLocalSpec } from '../contracts/connector.ts';
import type { Store } from '../contracts/store.ts';
import type { SurfaceTokenRecord } from '../contracts/surface-client.ts';
import type { Limits } from '../limits.ts';
import { resolveIdentityPerson, resolveSenderPeople } from '../people/index.ts';
import {
  type ConversationCard,
  createPrivateReadScope,
  type ExtractStatus,
  type FolderCard,
  type ItemPersonRole,
  type ReadScope,
} from '../types.ts';
import {
  buildItemOriginal,
  moveKeptLocalOriginals,
  validateBatchLocalAttachments,
} from './local-files.ts';
import { type BatchValidationError, validateNormalizedBatch } from './validate.ts';

export interface IngestEnvelope {
  readonly account_id: string;
  readonly source: string;
  readonly part: string;
}

export interface IngestResponse {
  readonly accepted: number;
  readonly created: number;
  readonly updated: number;
  readonly rejected: number;
  readonly errors?: readonly BatchValidationError[];
}

export interface BatchCommitOptions {
  readonly store: Store;
  readonly limits: Limits;
  readonly accountId: string;
  readonly source: string;
  readonly defaultPart: string;
  readonly mode: 'connector' | 'push';
  readonly readScope?: ReadScope;
  readonly trackedWrite?: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly onEmit?: () => void;
  readonly dataDir?: string;
  readonly localRoot?: string;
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
  if (item.attachment_ref && !hasBody) return 'pending';
  return hasBody || !EXTRACT_MEDIA.has(item.media_kind) ? 'ready' : 'pending';
}

function recordCommittedPayload(store: Store, accountId: string, payloadHash: string): void {
  let byAccount = lastCommittedPayload.get(store);
  if (!byAccount) {
    byAccount = new Map<string, string>();
    lastCommittedPayload.set(store, byAccount);
  }
  byAccount.set(accountId, payloadHash);
}

const failBatch = (errors: readonly BatchValidationError[]) => ({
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
  const localCheck = await validateBatchLocalAttachments({
    items: batch.items,
    accountId: opts.accountId,
    hashItemId: hashExternalItemId,
    dataDir: opts.dataDir,
    localRoot: opts.localRoot,
    localSpec: opts.localSpec,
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

  const findConversationCard = async (externalId: string): Promise<ConversationCard | null> => {
    const candidate =
      convMap.get(externalId) ?? hashExternalEntityId('conv', accountId, externalId);
    const res = await store.listConversations(scope, {
      filter: { account_id: accountId, conversation_id: candidate },
      limit: 1,
    });
    const rows = Array.isArray(res) ? (res as readonly ConversationCard[]) : res.conversations;
    return rows[0] ?? null;
  };

  const resolveConvId = async (externalId: string): Promise<string | null> => {
    const cached = convMap.get(externalId);
    if (cached !== undefined) return cached;
    const found = (await findConversationCard(externalId))?.conversation_id ?? null;
    if (found) convMap.set(externalId, found);
    return found;
  };

  const resolveFolderId = async (externalId: string): Promise<string | null> => {
    const cached = folderMap.get(externalId);
    if (cached !== undefined) return cached;
    const candidate = hashExternalEntityId('folder', accountId, externalId);
    const res = await store.listFolders(scope, {
      filter: { account_id: accountId, folder: candidate },
      limit: 1,
    });
    const rows = Array.isArray(res) ? (res as readonly FolderCard[]) : res.folders;
    const found = rows.find((row) => row.folder_id === candidate)?.folder_id ?? null;
    if (found) folderMap.set(externalId, found);
    return found;
  };

  const runWrites = async () => {
    if (lastCommittedPayload.get(store)?.get(accountId) === payloadHash) {
      await advanceCursorIfNeeded();
      return { accepted: 0, created: 0, updated: 0, rejected: 0, validationFailed: false };
    }
    for (const c of orderExternal(batch.conversations)) {
      const parentConvId = c.parent_external_id ? await resolveConvId(c.parent_external_id) : null;
      let title = c.title;
      if (title.trim().length === 0) {
        const existing = await findConversationCard(c.external_id);
        if (existing?.title) {
          title = existing.title;
        } else {
          for (const alias of c.alias_external_ids ?? []) {
            const aliasCard = await findConversationCard(alias);
            if (aliasCard?.title) {
              title = aliasCard.title;
              break;
            }
          }
        }
      }
      const saved = await store.upsertConversation({
        id: hashExternalEntityId('conv', accountId, c.external_id),
        account_id: accountId,
        external_id: c.external_id,
        ...(c.alias_external_ids ? { alias_external_ids: c.alias_external_ids } : {}),
        parent_conversation_id: parentConvId,
        kind: c.kind,
        title,
        last_item_at: c.last_item_at,
        metadata_json: c.metadata ? JSON.stringify(c.metadata) : undefined,
      });
      convMap.set(c.external_id, saved.id);
      for (const alias of c.alias_external_ids ?? []) convMap.set(alias, saved.id);
      for (const p of c.participants ?? []) await resolveIdentityPerson(store, p, source, true);
    }

    for (const f of orderExternal(batch.folders)) {
      const parentFolderId = f.parent_external_id
        ? await resolveFolderId(f.parent_external_id)
        : null;
      const saved = await store.upsertFolder({
        id: hashExternalEntityId('folder', accountId, f.external_id),
        account_id: accountId,
        external_id: f.external_id,
        grouping_kind: f.grouping_kind,
        name: f.name,
        parent_folder_id: parentFolderId,
        path: f.path,
        metadata_json: f.metadata ? JSON.stringify(f.metadata) : undefined,
      });
      folderMap.set(f.external_id, saved.id);
    }

    let accepted = 0;
    let created = 0;
    let updated = 0;
    let rejected = 0;
    const errors: BatchValidationError[] = [];
    const keptLocalMoves: { readonly itemId: string; readonly srcPath: string }[] = [];

    for (const item of orderExternal(batch.items)) {
      const parentItemId = item.parent_external_id
        ? (itemMap.get(item.parent_external_id) ??
          hashExternalItemId(accountId, item.parent_external_id))
        : null;
      const convId = item.conversation_external_id
        ? await resolveConvId(item.conversation_external_id)
        : null;
      let folderIds: string[] | undefined;
      if (item.folder_external_ids) {
        folderIds = [];
        for (const ext of item.folder_external_ids) {
          const fid = await resolveFolderId(ext);
          if (fid !== null) folderIds.push(fid);
        }
      }
      const people: { readonly person_id: string; readonly role: ItemPersonRole }[] = [];
      let senderId: string | null = null;
      if (item.sender) {
        const res = await resolveSenderPeople(
          store,
          item.sender,
          source,
          Boolean(item.conversation_external_id || item.recipients?.length),
        );
        senderId = res.identityId;
        if (res.personId) people.push({ person_id: res.personId, role: 'sender' });
      }
      for (const r of item.recipients ?? []) {
        const res = await resolveIdentityPerson(store, r, source, true);
        if (res.personId) people.push({ person_id: res.personId, role: 'recipient' });
      }
      const original = buildItemOriginal(item);
      try {
        const res = await store.upsertItem({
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
          body_text: item.body_text,
          authored_at: item.authored_at,
          saved_at: item.saved_at,
          saved_at_estimated: item.saved_at_estimated,
          status: item.status,
          superseded_by: item.superseded_by_external_id
            ? (itemMap.get(item.superseded_by_external_id) ??
              hashExternalItemId(accountId, item.superseded_by_external_id))
            : null,
          extract_status: inferExtractStatus(item),
          metadata_json: item.metadata ? JSON.stringify(item.metadata) : undefined,
          folder_ids: folderIds,
          people: people.length > 0 ? people : undefined,
          reply_to_external_ids: item.reply_to_external_ids,
          ...(original !== undefined ? { original } : {}),
        });
        itemMap.set(item.external_id, res.item_id);
        const srcPath = localCheck.sources.get(item);
        if (res.original === 'local' && srcPath !== undefined) {
          keptLocalMoves.push({ itemId: res.item_id, srcPath });
        }
        if (res.created) {
          accepted += 1;
          created += 1;
        } else if (res.body_changed) {
          accepted += 1;
          updated += 1;
        }
      } catch (err) {
        if (err instanceof Error && /parent item not found/i.test(err.message)) {
          rejected += 1;
          errors.push({ external_id: item.external_id, message: 'parent_external_id not found' });
          continue;
        }
        throw err;
      }
    }

    if (rejected === 0) {
      if (keptLocalMoves.length === 0) recordCommittedPayload(store, accountId, payloadHash);
      await advanceCursorIfNeeded();
    }
    if (keptLocalMoves.length > 0 && opts.dataDir) {
      await moveKeptLocalOriginals(opts.dataDir, accountId, keptLocalMoves);
      if (rejected === 0) recordCommittedPayload(store, accountId, payloadHash);
    }
    if (accepted > 0) opts.onEmit?.();
    return {
      accepted,
      created,
      updated,
      rejected,
      ...(errors.length > 0 ? { errors } : {}),
      validationFailed: false,
    };
  };

  return opts.trackedWrite ? opts.trackedWrite(runWrites) : runWrites();
}

export function createIngestHandler(deps: {
  readonly store: Store;
  readonly limits: Limits;
  readonly onEmit?: () => void;
}) {
  return Object.freeze({
    async ingest(
      envelope: IngestEnvelope,
      batch: unknown,
      _token: SurfaceTokenRecord,
    ): Promise<IngestResponse> {
      const { validationFailed: _, ...reply } = await commitNormalizedBatch(batch, {
        store: deps.store,
        limits: deps.limits,
        accountId: envelope.account_id,
        source: envelope.source,
        defaultPart: envelope.part,
        mode: 'push',
        onEmit: deps.onEmit,
      });
      return reply;
    },
  });
}
