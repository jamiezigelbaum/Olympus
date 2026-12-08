// Strict HTTP boundary validation for POST /v1/ingest batches (Round 2 #5).
// Reconstructs every NormalizedItem, conversation, and folder; rejects malformed batches whole.
import type {
  ConversationKind,
  GroupingKind,
  IdentityNameSource,
  ItemStatus,
  MediaKind,
  MessageKind,
  NormalizedAttachmentRef,
  NormalizedBatch,
  NormalizedConversation,
  NormalizedFolder,
  NormalizedItem,
  NormalizedSenderFact,
  NormalizedSenderIdentity,
} from '@olympus/memory-core';
import type { IngestRequest } from './api-types.ts';
import { UnlockError } from './unlock.ts';

const MEDIA_KINDS = new Set<MediaKind>([
  'text', 'audio', 'image', 'document', 'bookmark', 'email', 'video',
]);
const MESSAGE_KINDS = new Set<MessageKind>(['message', 'reaction', 'edit', 'system']);
const ITEM_STATUSES = new Set<ItemStatus>(['live', 'superseded', 'deleted']);
const CONV_KINDS = new Set<ConversationKind>(['dm', 'group', 'channel', 'thread', 'topic']);
const GROUP_KINDS = new Set<GroupingKind>(['folder', 'label', 'tag', 'notebook']);
const NAME_SOURCES = new Set<IdentityNameSource>(['contact', 'profile', 'raw']);

function bad(message: string): never {
  throw new UnlockError('bad_request', message);
}
const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const reqStr = (v: unknown, field: string): string =>
  typeof v === 'string' ? v : bad(`Invalid ${field}`);
const reqNonEmpty = (v: unknown, field: string): string =>
  typeof v === 'string' && v.trim().length > 0 ? v : bad(`Invalid ${field}`);
const optStr = (v: unknown, field: string): string | undefined =>
  v === undefined ? undefined : reqStr(v, field);
const optNullStr = (v: unknown, field: string): string | null | undefined =>
  v === undefined || v === null ? v : reqStr(v, field);
const optBool = (v: unknown, field: string): boolean | undefined =>
  v === undefined ? undefined : typeof v === 'boolean' ? v : bad(`Invalid ${field}`);
const reqNum = (v: unknown, field: string): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : bad(`Invalid ${field}`);
const optNullNum = (v: unknown, field: string): number | null | undefined =>
  v === undefined || v === null ? v : reqNum(v, field);
const optNonNegInt = (v: unknown, field: string): number | undefined =>
  v === undefined
    ? undefined
    : typeof v === 'number' && Number.isInteger(v) && v >= 0
      ? v
      : bad(`Invalid ${field}`);

function reqStrArr(v: unknown, field: string): string[] {
  if (!Array.isArray(v)) bad(`Invalid ${field}`);
  const out: string[] = [];
  for (const el of v as unknown[]) out.push(reqStr(el, `${field}[]`));
  return out;
}

function reqEnum<T extends string>(v: unknown, allowed: ReadonlySet<T>, field: string): T {
  if (typeof v !== 'string' || !allowed.has(v as T)) bad(`Invalid ${field}`);
  return v as T;
}

function optEnum<T extends string>(
  v: unknown,
  allowed: ReadonlySet<T>,
  field: string,
): T | undefined {
  return v === undefined ? undefined : reqEnum(v, allowed, field);
}

function validateSenderIdentity(raw: unknown, prefix: string): NormalizedSenderIdentity {
  if (!isRec(raw)) bad(`Invalid ${prefix}`);
  const kind = reqStr(raw.kind, `${prefix}.kind`);
  const value_norm = reqStr(raw.value_norm, `${prefix}.value_norm`);
  const name_source = reqEnum(raw.name_source, NAME_SOURCES, `${prefix}.name_source`);
  const display_name = optNullStr(raw.display_name, `${prefix}.display_name`);
  const is_shared = optBool(raw.is_shared, `${prefix}.is_shared`);
  const link_reason = optStr(raw.link_reason, `${prefix}.link_reason`);
  return {
    kind,
    value_norm,
    name_source,
    ...(display_name !== undefined ? { display_name } : {}),
    ...(is_shared !== undefined ? { is_shared } : {}),
    ...(link_reason !== undefined ? { link_reason } : {}),
  };
}

function validateSenderFact(raw: unknown, prefix: string): NormalizedSenderFact {
  if (!isRec(raw) || !Array.isArray(raw.identities)) bad(`Invalid ${prefix}`);
  if (typeof raw.is_from_me !== 'boolean') bad(`Invalid ${prefix}.is_from_me`);
  const identities = raw.identities.map((id, i) =>
    validateSenderIdentity(id, `${prefix}.identities[${i}]`),
  );
  const forwarded_from = optNullStr(raw.forwarded_from, `${prefix}.forwarded_from`);
  const quoted_author = optNullStr(raw.quoted_author, `${prefix}.quoted_author`);
  return {
    identities,
    is_from_me: raw.is_from_me,
    ...(forwarded_from !== undefined ? { forwarded_from } : {}),
    ...(quoted_author !== undefined ? { quoted_author } : {}),
  };
}

function validateAttachmentRef(raw: unknown, prefix: string): NormalizedAttachmentRef {
  if (!isRec(raw)) bad(`Invalid ${prefix}`);
  const mime_type = reqStr(raw.mime_type, `${prefix}.mime_type`);
  const url = optStr(raw.url, `${prefix}.url`);
  const local_path = optStr(raw.local_path, `${prefix}.local_path`);
  const filename = optStr(raw.filename, `${prefix}.filename`);
  const size_bytes = optNonNegInt(raw.size_bytes, `${prefix}.size_bytes`);
  return {
    mime_type,
    ...(url !== undefined ? { url } : {}),
    ...(local_path !== undefined ? { local_path } : {}),
    ...(filename !== undefined ? { filename } : {}),
    ...(size_bytes !== undefined ? { size_bytes } : {}),
  };
}

function validateNormalizedItem(raw: unknown, idx: number): NormalizedItem {
  const p = `batch.items[${idx}]`;
  if (!isRec(raw)) bad(`Invalid ${p}`);
  const part = reqStr(raw.part, `${p}.part`);
  const external_id = reqStr(raw.external_id, `${p}.external_id`);
  const media_kind = reqEnum(raw.media_kind, MEDIA_KINDS, `${p}.media_kind`);
  const saved_at = reqNum(raw.saved_at, `${p}.saved_at`);
  const parent_external_id = optNullStr(raw.parent_external_id, `${p}.parent_external_id`);
  const conversation_external_id = optNullStr(
    raw.conversation_external_id,
    `${p}.conversation_external_id`,
  );
  const folder_external_ids =
    raw.folder_external_ids !== undefined
      ? reqStrArr(raw.folder_external_ids, `${p}.folder_external_ids`)
      : undefined;
  const reply_to_external_ids =
    raw.reply_to_external_ids !== undefined
      ? reqStrArr(raw.reply_to_external_ids, `${p}.reply_to_external_ids`)
      : undefined;
  const message_kind = optEnum(raw.message_kind, MESSAGE_KINDS, `${p}.message_kind`);
  const title = optNullStr(raw.title, `${p}.title`);
  const sender =
    raw.sender === undefined || raw.sender === null
      ? raw.sender
      : validateSenderFact(raw.sender, `${p}.sender`);
  let recipients: NormalizedSenderIdentity[] | undefined;
  if (raw.recipients !== undefined) {
    if (!Array.isArray(raw.recipients)) bad(`Invalid ${p}.recipients`);
    recipients = raw.recipients.map((r, i) =>
      validateSenderIdentity(r, `${p}.recipients[${i}]`),
    );
  }
  const canonical_url = optNullStr(raw.canonical_url, `${p}.canonical_url`);
  const body_text = optNullStr(raw.body_text, `${p}.body_text`);
  const authored_at = optNullNum(raw.authored_at, `${p}.authored_at`);
  const saved_at_estimated = optBool(raw.saved_at_estimated, `${p}.saved_at_estimated`);
  const status = optEnum(raw.status, ITEM_STATUSES, `${p}.status`);
  const superseded_by_external_id = optNullStr(
    raw.superseded_by_external_id,
    `${p}.superseded_by_external_id`,
  );
  const attachment_ref =
    raw.attachment_ref !== undefined
      ? validateAttachmentRef(raw.attachment_ref, `${p}.attachment_ref`)
      : undefined;
  let metadata: Record<string, unknown> | undefined;
  if (raw.metadata !== undefined) {
    if (!isRec(raw.metadata)) bad(`Invalid ${p}.metadata`);
    metadata = { ...raw.metadata };
  }
  return {
    part,
    external_id,
    media_kind,
    saved_at,
    ...(parent_external_id !== undefined ? { parent_external_id } : {}),
    ...(conversation_external_id !== undefined ? { conversation_external_id } : {}),
    ...(folder_external_ids !== undefined ? { folder_external_ids } : {}),
    ...(reply_to_external_ids !== undefined ? { reply_to_external_ids } : {}),
    ...(message_kind !== undefined ? { message_kind } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(sender !== undefined ? { sender } : {}),
    ...(recipients !== undefined ? { recipients } : {}),
    ...(canonical_url !== undefined ? { canonical_url } : {}),
    ...(body_text !== undefined ? { body_text } : {}),
    ...(authored_at !== undefined ? { authored_at } : {}),
    ...(saved_at_estimated !== undefined ? { saved_at_estimated } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(superseded_by_external_id !== undefined ? { superseded_by_external_id } : {}),
    ...(attachment_ref !== undefined ? { attachment_ref } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

function validateConversation(raw: unknown, idx: number): NormalizedConversation {
  const p = `batch.conversations[${idx}]`;
  if (!isRec(raw)) bad(`Invalid ${p}`);
  const external_id = reqStr(raw.external_id, `${p}.external_id`);
  const kind = reqEnum(raw.kind, CONV_KINDS, `${p}.kind`);
  const title = reqStr(raw.title, `${p}.title`);
  const parent_external_id = optNullStr(raw.parent_external_id, `${p}.parent_external_id`);
  const last_item_at = optNullNum(raw.last_item_at, `${p}.last_item_at`);
  let participants: NormalizedSenderIdentity[] | undefined;
  if (raw.participants !== undefined) {
    if (!Array.isArray(raw.participants)) bad(`Invalid ${p}.participants`);
    participants = raw.participants.map((x, i) =>
      validateSenderIdentity(x, `${p}.participants[${i}]`),
    );
  }
  let metadata: Record<string, unknown> | undefined;
  if (raw.metadata !== undefined) {
    if (!isRec(raw.metadata)) bad(`Invalid ${p}.metadata`);
    metadata = { ...raw.metadata };
  }
  return {
    external_id,
    kind,
    title,
    ...(parent_external_id !== undefined ? { parent_external_id } : {}),
    ...(last_item_at !== undefined ? { last_item_at } : {}),
    ...(participants !== undefined ? { participants } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

function validateFolder(raw: unknown, idx: number): NormalizedFolder {
  const p = `batch.folders[${idx}]`;
  if (!isRec(raw)) bad(`Invalid ${p}`);
  const external_id = reqStr(raw.external_id, `${p}.external_id`);
  const grouping_kind = reqEnum(raw.grouping_kind, GROUP_KINDS, `${p}.grouping_kind`);
  const name = reqStr(raw.name, `${p}.name`);
  const parent_external_id = optNullStr(raw.parent_external_id, `${p}.parent_external_id`);
  const path = optNullStr(raw.path, `${p}.path`);
  let metadata: Record<string, unknown> | undefined;
  if (raw.metadata !== undefined) {
    if (!isRec(raw.metadata)) bad(`Invalid ${p}.metadata`);
    metadata = { ...raw.metadata };
  }
  return {
    external_id,
    grouping_kind,
    name,
    ...(parent_external_id !== undefined ? { parent_external_id } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

export function validateIngestRequest(raw: unknown, maxBatchItems: number): IngestRequest {
  if (!isRec(raw)) bad('Invalid ingest request');
  const account_id = reqNonEmpty(raw.account_id, 'account_id');
  const source = reqNonEmpty(raw.source, 'source');
  const part = reqNonEmpty(raw.part, 'part');
  if (!isRec(raw.batch) || !Array.isArray(raw.batch.items)) bad('Invalid ingest batch');
  if (raw.batch.items.length > maxBatchItems) bad('Ingest batch exceeds PUSH_BATCH_MAX_ITEMS');
  const items = raw.batch.items.map((item, idx) => validateNormalizedItem(item, idx));
  let conversations: NormalizedConversation[] | undefined;
  if (raw.batch.conversations !== undefined) {
    if (!Array.isArray(raw.batch.conversations)) bad('Invalid batch.conversations');
    conversations = raw.batch.conversations.map((c, idx) => validateConversation(c, idx));
  }
  let folders: NormalizedFolder[] | undefined;
  if (raw.batch.folders !== undefined) {
    if (!Array.isArray(raw.batch.folders)) bad('Invalid batch.folders');
    folders = raw.batch.folders.map((f, idx) => validateFolder(f, idx));
  }
  let cursor: Record<string, unknown> | undefined;
  if (raw.batch.cursor !== undefined) {
    if (!isRec(raw.batch.cursor)) bad('Invalid batch.cursor');
    cursor = { ...raw.batch.cursor };
  }
  const done = optBool(raw.batch.done, 'batch.done');
  const batch: NormalizedBatch = {
    items,
    ...(conversations !== undefined ? { conversations } : {}),
    ...(folders !== undefined ? { folders } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(done !== undefined ? { done } : {}),
  };
  return { account_id, source, part, batch };
}
