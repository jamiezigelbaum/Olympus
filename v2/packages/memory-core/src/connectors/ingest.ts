// Shared batch commit (parents before children, people resolution, cursor advancement)
// and /v1/ingest handler (Plan 9, R31, Amendments 5, 7, 11).

import { createHash } from 'node:crypto';
import type { NormalizedItem } from '../contracts/connector.ts';
import type { Store } from '../contracts/store.ts';
import type { SurfaceTokenRecord } from '../contracts/surface-client.ts';
import type { Limits } from '../limits.ts';
import { resolveIdentityPerson, resolveSenderPeople } from '../people/index.ts';
import type { ExtractStatus, ItemPersonRole } from '../types.ts';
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
  readonly convCache?: Map<string, string>;
  readonly folderCache?: Map<string, string>;
  readonly onEmit?: () => void;
}

export const hashExternalItemId = (accountId: string, externalId: string): string =>
  createHash('sha256').update(accountId).update('\0').update(externalId).digest('hex');

const EXTRACT_MEDIA = new Set(['audio', 'image', 'document', 'video']);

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

export async function commitNormalizedBatch(
  rawBatch: unknown,
  opts: BatchCommitOptions,
): Promise<IngestResponse & { readonly validationFailed: boolean }> {
  const check = validateNormalizedBatch(rawBatch, { limits: opts.limits, mode: opts.mode });
  if (!check.ok) {
    return {
      accepted: 0,
      created: 0,
      updated: 0,
      rejected: check.errors.length,
      errors: check.errors,
      validationFailed: true,
    };
  }
  const { batch } = check;
  const { store, accountId, source } = opts;
  const convMap = opts.convCache ?? new Map<string, string>();
  const folderMap = opts.folderCache ?? new Map<string, string>();
  const itemMap = new Map<string, string>();

  for (const c of orderExternal(batch.conversations)) {
    const saved = await store.upsertConversation({
      account_id: accountId,
      external_id: c.external_id,
      parent_conversation_id: c.parent_external_id
        ? (convMap.get(c.parent_external_id) ?? null)
        : null,
      kind: c.kind,
      title: c.title,
      last_item_at: c.last_item_at,
      metadata_json: c.metadata ? JSON.stringify(c.metadata) : undefined,
    });
    convMap.set(c.external_id, saved.id);
    for (const p of c.participants ?? []) await resolveIdentityPerson(store, p, source, true);
  }

  for (const f of orderExternal(batch.folders)) {
    const saved = await store.upsertFolder({
      account_id: accountId,
      external_id: f.external_id,
      grouping_kind: f.grouping_kind,
      name: f.name,
      parent_folder_id: f.parent_external_id ? (folderMap.get(f.parent_external_id) ?? null) : null,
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

  for (const item of orderExternal(batch.items)) {
    const parentItemId = item.parent_external_id
      ? (itemMap.get(item.parent_external_id) ??
        hashExternalItemId(accountId, item.parent_external_id))
      : null;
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
    const meta = item.attachment_ref
      ? { ...(item.metadata ?? {}), attachment_ref: item.attachment_ref }
      : item.metadata;
    try {
      const res = await store.upsertItem({
        account_id: accountId,
        source,
        part: item.part || opts.defaultPart,
        external_id: item.external_id,
        parent_item_id: parentItemId,
        conversation_id: item.conversation_external_id
          ? (convMap.get(item.conversation_external_id) ?? null)
          : null,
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
        metadata_json: meta ? JSON.stringify(meta) : undefined,
        folder_ids: item.folder_external_ids
          ?.map((e) => folderMap.get(e))
          .filter((x): x is string => x !== undefined),
        people: people.length > 0 ? people : undefined,
        reply_to_external_ids: item.reply_to_external_ids,
      });
      itemMap.set(item.external_id, res.item_id);
      accepted += 1;
      created += res.created ? 1 : 0;
      updated += res.created ? 0 : 1;
    } catch (err) {
      if (err instanceof Error && /parent item not found/i.test(err.message)) {
        rejected += 1;
        errors.push({ external_id: item.external_id, message: 'parent_external_id not found' });
        continue;
      }
      throw err;
    }
  }

  if (rejected === 0 && batch.cursor !== undefined) {
    await store.updateAccountHealth(accountId, { cursor_json: JSON.stringify(batch.cursor) });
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
