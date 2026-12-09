// Single NormalizedBatch validator shared by connector emit, user sources, and /v1/ingest
// (Plan 9, R31, Amendments 11, 17, 18). Refuses invalid batches before any store write occurs.

import type { NormalizedBatch, SourceDescriptor, SourceLocalSpec } from '../contracts/connector.ts';
import type { Limits } from '../limits.ts';
import type { HelperTable } from './helpers.ts';
import { checkLocalRelPath, localRelInside } from './local-path.ts';

export interface BatchValidationError {
  readonly external_id: string;
  readonly message: string;
}

export type BatchValidationResult =
  | { readonly ok: true; readonly batch: NormalizedBatch }
  | { readonly ok: false; readonly errors: readonly BatchValidationError[] };

const MEDIA = new Set(['text', 'audio', 'image', 'document', 'bookmark', 'email', 'video']);
const MSG_KIND = new Set(['message', 'reaction', 'edit', 'system']);
const STATUS = new Set(['live', 'superseded', 'deleted']);
const CONV_KIND = new Set(['dm', 'group', 'channel', 'thread', 'topic']);
const GROUP_KIND = new Set(['folder', 'label', 'tag', 'notebook']);
const NAME_SRC = new Set(['contact', 'profile', 'raw']);
const OPT_STR_FIELDS = [
  'parent_external_id',
  'conversation_external_id',
  'title',
  'canonical_url',
  'body_text',
  'superseded_by_external_id',
] as const;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const inSet = (v: unknown, s: ReadonlySet<string>): boolean => typeof v === 'string' && s.has(v);

function checkIdentity(raw: unknown, id: string, field: string, err: BatchValidationError[]): void {
  const add = (m: string): void => {
    err.push({ external_id: id, message: `${field}${m}` });
  };
  if (!isObj(raw)) return add(' must be an object');
  if (!isStr(raw.kind)) add('.kind must be a non-empty string');
  if (!isStr(raw.value_norm)) add('.value_norm must be a non-empty string');
  if (raw.display_name != null && typeof raw.display_name !== 'string')
    add('.display_name invalid');
  if (!inSet(raw.name_source, NAME_SRC)) add('.name_source is invalid');
  if (raw.is_shared !== undefined && typeof raw.is_shared !== 'boolean') add('.is_shared invalid');
  if (raw.link_reason !== undefined && typeof raw.link_reason !== 'string')
    add('.link_reason invalid');
}

function checkItem(
  raw: unknown,
  idx: number,
  mode: 'connector' | 'push',
  localSpec: SourceLocalSpec | undefined,
  maxItems: number,
  err: BatchValidationError[],
): void {
  const fb = `items[${idx}]`;
  if (!isObj(raw)) {
    err.push({ external_id: fb, message: 'item must be an object' });
    return;
  }
  const id = isStr(raw.external_id) ? raw.external_id : fb;
  const add = (message: string): void => {
    err.push({ external_id: id, message });
  };
  if (!isStr(raw.external_id)) add('external_id must be a non-empty string');
  if (!isStr(raw.part)) add('part must be a non-empty string');
  if (!inSet(raw.media_kind, MEDIA)) add('media_kind is invalid');
  if (raw.message_kind !== undefined && !inSet(raw.message_kind, MSG_KIND))
    add('message_kind is invalid');
  if (
    (raw.message_kind === 'reaction' || raw.message_kind === 'edit') &&
    raw.parent_external_id != null
  ) {
    add('parent_external_id is not allowed on reaction or edit items');
  }
  if (!isInt(raw.saved_at)) add('saved_at must be a finite integer');
  if (raw.authored_at != null && !isInt(raw.authored_at))
    add('authored_at must be an integer or null');
  if (raw.status !== undefined && !inSet(raw.status, STATUS)) add('status is invalid');
  for (const f of OPT_STR_FIELDS) {
    if (raw[f] != null && typeof raw[f] !== 'string') add(`${f} must be a string or null`);
  }
  if (raw.saved_at_estimated !== undefined && typeof raw.saved_at_estimated !== 'boolean') {
    add('saved_at_estimated must be a boolean');
  }
  for (const f of ['folder_external_ids', 'reply_to_external_ids'] as const) {
    if (raw[f] !== undefined) {
      if (!Array.isArray(raw[f])) {
        add(`${f} must be an array of non-empty strings`);
      } else if (raw[f].length > maxItems) {
        add(`${f} exceeds PUSH_BATCH_MAX_ITEMS`);
      } else if (raw[f].some((v: unknown) => !isStr(v))) {
        add(`${f} must be an array of non-empty strings`);
      }
    }
  }
  if (raw.sender != null) {
    if (!isObj(raw.sender)) add('sender must be an object or null');
    else {
      if (typeof raw.sender.is_from_me !== 'boolean') add('sender.is_from_me must be a boolean');
      if (raw.sender.forwarded_from != null && typeof raw.sender.forwarded_from !== 'string') {
        add('sender.forwarded_from must be a string or null');
      }
      if (raw.sender.quoted_author != null && typeof raw.sender.quoted_author !== 'string') {
        add('sender.quoted_author must be a string or null');
      }
      if (!Array.isArray(raw.sender.identities)) add('sender.identities must be an array');
      else if (raw.sender.identities.length > maxItems) {
        add('sender.identities exceeds PUSH_BATCH_MAX_ITEMS');
      } else {
        raw.sender.identities.forEach((x, i) =>
          checkIdentity(x, id, `sender.identities[${i}]`, err),
        );
      }
    }
  }
  if (raw.recipients !== undefined) {
    if (!Array.isArray(raw.recipients)) add('recipients must be an array');
    else if (raw.recipients.length > maxItems) add('recipients exceeds PUSH_BATCH_MAX_ITEMS');
    else raw.recipients.forEach((x, i) => checkIdentity(x, id, `recipients[${i}]`, err));
  }
  if (raw.attachment_ref !== undefined) {
    const a = raw.attachment_ref;
    if (!isObj(a)) add('attachment_ref must be an object');
    else {
      if (!isStr(a.mime_type)) add('attachment_ref.mime_type invalid');
      if (a.url !== undefined && (!isStr(a.url) || /^file:/i.test(a.url.trim()))) {
        add('attachment_ref.url invalid');
      }
      if (a.local_path !== undefined) {
        if (mode === 'push') {
          add('attachment_ref.local_path is not allowed on pushed batches');
        } else if (!isStr(a.local_path)) {
          add('attachment_ref.local_path invalid');
        } else if (localSpec) {
          const pathErr = checkLocalRelPath(a.local_path, false);
          if (pathErr !== null) add(`attachment_ref.local_path invalid: ${pathErr}`);
          else if (!localRelInside(a.local_path, localSpec.handover)) {
            add('attachment_ref.local_path must lie inside handover');
          }
        } else {
          add('attachment_ref.local_path is not allowed for sources without local');
        }
      }
      if (a.filename !== undefined && typeof a.filename !== 'string') {
        add('attachment_ref.filename invalid');
      }
      if (a.size_bytes !== undefined && (!isInt(a.size_bytes) || a.size_bytes < 0)) {
        add('attachment_ref.size_bytes invalid');
      }
    }
  }
  if (raw.metadata !== undefined && !isObj(raw.metadata)) add('metadata must be an object');
}

export function validateSourceLocalDescriptors(
  descriptors: readonly SourceDescriptor[],
  helpers?: HelperTable,
): void {
  const table = helpers ?? {};
  for (const descriptor of descriptors) {
    const local = descriptor.local;
    if (!local) continue;
    const helper = typeof local.helper === 'string' ? local.helper.trim() : '';
    if (!helper) {
      throw new Error(`SourceDescriptor "${descriptor.sourceId}" has empty local.helper`);
    }
    const handoverErr = checkLocalRelPath(local.handover, false);
    if (handoverErr !== null) {
      throw new Error(
        `SourceDescriptor "${descriptor.sourceId}" has invalid local.handover: ${handoverErr}`,
      );
    }
    if (local.helper !== helper || !Object.hasOwn(table, helper)) {
      throw new Error(
        `SourceDescriptor "${descriptor.sourceId}" references unknown helper "${local.helper}"`,
      );
    }
  }
}

export function validateNormalizedBatch(
  raw: unknown,
  options: {
    readonly limits: Limits;
    readonly mode: 'connector' | 'push';
    readonly localSpec?: SourceLocalSpec;
  },
): BatchValidationResult {
  const err: BatchValidationError[] = [];
  if (!isObj(raw)) {
    return { ok: false, errors: [{ external_id: 'batch', message: 'batch must be an object' }] };
  }
  if (!Array.isArray(raw.items)) {
    return { ok: false, errors: [{ external_id: 'batch', message: 'items must be an array' }] };
  }
  const maxItems = options.limits.PUSH_BATCH_MAX_ITEMS;
  const itemsOversized = raw.items.length > maxItems;
  if (itemsOversized) {
    err.push({ external_id: 'batch', message: 'items exceeds PUSH_BATCH_MAX_ITEMS' });
  }
  const checkList = (
    val: unknown,
    name: string,
    fn: (entry: Record<string, unknown>, id: string) => void,
  ): void => {
    if (val === undefined) return;
    if (!Array.isArray(val)) {
      err.push({ external_id: 'batch', message: `${name} must be an array` });
      return;
    }
    if (val.length > maxItems) {
      err.push({ external_id: 'batch', message: `${name} exceeds PUSH_BATCH_MAX_ITEMS` });
      return;
    }
    val.forEach((row, i) => {
      const id = isObj(row) && isStr(row.external_id) ? row.external_id : `${name}[${i}]`;
      if (!isObj(row)) err.push({ external_id: id, message: `${name} entry must be an object` });
      else fn(row, id);
    });
  };
  checkList(raw.conversations, 'conversations', (c, cid) => {
    if (!isStr(c.external_id))
      err.push({ external_id: cid, message: 'conversations.external_id invalid' });
    if (c.alias_external_ids !== undefined) {
      if (!Array.isArray(c.alias_external_ids)) {
        err.push({
          external_id: cid,
          message: 'conversations.alias_external_ids must be an array of non-empty strings',
        });
      } else if (c.alias_external_ids.length > maxItems) {
        err.push({
          external_id: cid,
          message: 'conversations.alias_external_ids exceeds PUSH_BATCH_MAX_ITEMS',
        });
      } else {
        const seen = new Set<string>();
        for (const alias of c.alias_external_ids) {
          if (!isStr(alias)) {
            err.push({
              external_id: cid,
              message: 'conversations.alias_external_ids must be an array of non-empty strings',
            });
            break;
          }
          if (alias === c.external_id) {
            err.push({
              external_id: cid,
              message: 'conversations.alias_external_ids must not include external_id',
            });
            break;
          }
          if (seen.has(alias)) {
            err.push({
              external_id: cid,
              message: 'conversations.alias_external_ids must not contain duplicates',
            });
            break;
          }
          seen.add(alias);
        }
      }
    }
    if (c.parent_external_id != null && typeof c.parent_external_id !== 'string') {
      err.push({
        external_id: cid,
        message: 'conversations.parent_external_id must be a string or null',
      });
    }
    if (!inSet(c.kind, CONV_KIND))
      err.push({ external_id: cid, message: 'conversations.kind invalid' });
    if (typeof c.title !== 'string')
      err.push({ external_id: cid, message: 'conversations.title invalid' });
    if (c.last_item_at != null && !isInt(c.last_item_at)) {
      err.push({
        external_id: cid,
        message: 'conversations.last_item_at must be an integer or null',
      });
    }
    if (c.participants !== undefined) {
      if (!Array.isArray(c.participants))
        err.push({ external_id: cid, message: 'participants must be an array' });
      else if (c.participants.length > maxItems) {
        err.push({ external_id: cid, message: 'participants exceeds PUSH_BATCH_MAX_ITEMS' });
      } else c.participants.forEach((p, j) => checkIdentity(p, cid, `participants[${j}]`, err));
    }
    if (c.metadata !== undefined && !isObj(c.metadata)) {
      err.push({ external_id: cid, message: 'conversations.metadata must be an object' });
    }
  });
  checkList(raw.folders, 'folders', (f, fid) => {
    if (!isStr(f.external_id))
      err.push({ external_id: fid, message: 'folders.external_id invalid' });
    if (!inSet(f.grouping_kind, GROUP_KIND))
      err.push({ external_id: fid, message: 'folders.grouping_kind invalid' });
    if (!isStr(f.name)) err.push({ external_id: fid, message: 'folders.name invalid' });
    if (f.parent_external_id != null && typeof f.parent_external_id !== 'string') {
      err.push({
        external_id: fid,
        message: 'folders.parent_external_id must be a string or null',
      });
    }
    if (f.path != null && typeof f.path !== 'string') {
      err.push({ external_id: fid, message: 'folders.path must be a string or null' });
    }
    if (f.metadata !== undefined && !isObj(f.metadata)) {
      err.push({ external_id: fid, message: 'folders.metadata must be an object' });
    }
  });
  if (raw.folder_members !== undefined) {
    if (!Array.isArray(raw.folder_members)) {
      err.push({ external_id: 'batch', message: 'folder_members must be an array' });
    } else if (raw.folder_members.length > maxItems) {
      err.push({ external_id: 'batch', message: 'folder_members exceeds PUSH_BATCH_MAX_ITEMS' });
    } else {
      raw.folder_members.forEach((entry, i) => {
        const fid =
          isObj(entry) && isStr(entry.folder_external_id)
            ? entry.folder_external_id
            : `folder_members[${i}]`;
        if (!isObj(entry)) {
          err.push({ external_id: fid, message: 'folder_members entry must be an object' });
          return;
        }
        if (!isStr(entry.folder_external_id)) {
          err.push({ external_id: fid, message: 'folder_members.folder_external_id invalid' });
        }
        if (!isStr(entry.part)) {
          err.push({ external_id: fid, message: 'folder_members.part invalid' });
        }
        if (!isStr(entry.listing)) {
          err.push({ external_id: fid, message: 'folder_members.listing invalid' });
        }
        if (typeof entry.last !== 'boolean') {
          err.push({ external_id: fid, message: 'folder_members.last must be a boolean' });
        }
        if (!Array.isArray(entry.item_external_ids)) {
          err.push({
            external_id: fid,
            message: 'folder_members.item_external_ids must be an array of non-empty strings',
          });
        } else if (entry.item_external_ids.length > maxItems) {
          err.push({
            external_id: fid,
            message: 'folder_members.item_external_ids exceeds PUSH_BATCH_MAX_ITEMS',
          });
        } else if (entry.item_external_ids.some((v: unknown) => !isStr(v))) {
          err.push({
            external_id: fid,
            message: 'folder_members.item_external_ids must be an array of non-empty strings',
          });
        }
      });
    }
  }
  if (!itemsOversized) {
    raw.items.forEach((item, idx) =>
      checkItem(item, idx, options.mode, options.localSpec, maxItems, err),
    );
  }
  if (raw.cursor !== undefined && !isObj(raw.cursor))
    err.push({ external_id: 'batch', message: 'cursor must be an object' });
  if (raw.done !== undefined && typeof raw.done !== 'boolean')
    err.push({ external_id: 'batch', message: 'done must be a boolean' });
  return err.length > 0
    ? { ok: false, errors: err }
    : { ok: true, batch: raw as unknown as NormalizedBatch };
}
