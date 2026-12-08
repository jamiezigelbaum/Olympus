// Strict HTTP boundary validation against api-types.ts and memory-core types (Rule 5, Round 2 #5).
// Every field is validated and reconstructed into a typed object; nothing is forwarded via cast.
import type {
  AnswerInput,
  ApprovalChannel,
  ApprovalDecisionChannel,
  ItemFilter,
  Level,
  LimitName,
  ListGroupBy,
  ListInput,
  ListKind,
  ListSort,
  MediaKind,
  ModelJob,
  OwnerRuleTargetKind,
  ReadInput,
  ReadOrder,
  ReadSpan,
  SearchInput,
  SearchSort,
  SessionKind,
  SyncMode,
  TurnFacts,
} from '@olympus/memory-core';
import { isLevel, MODEL_JOBS } from '@olympus/memory-core';
import type {
  DecideApprovalRequest,
  DeliveryAckRequest,
  ManageOperation,
  ManagePeopleOp,
  ManagePrivacyOp,
  ManageSetupOp,
  RedeemOneTimeLinkRequest,
  SecureSendMode,
  UnlockChallengeRequest,
  UnlockRevokeRequest,
  UnlockVerifyPasskeyRequest,
  UnlockVerifyPhraseRequest,
} from './api-types.ts';
import type { AuthenticatedToken } from './tokens.ts';
import { UnlockError } from './unlock.ts';

export { validateIngestRequest } from './validate-ingest.ts';

const SESSIONS = new Set<SessionKind>([
  'owner_dm', 'group', 'channel', 'cron', 'subagent', 'acp',
  'hook', 'heartbeat', 'local_mcp', 'cli', 'dashboard',
]);
const APPROVAL_CH = new Set<ApprovalChannel>([
  'openclaw_card', 'mcp_elicitation', 'approval_page',
]);
const DECISION_CH = new Set<ApprovalDecisionChannel>([
  'openclaw', 'mcp_elicitation', 'dashboard_touch',
]);
const MEDIA_KINDS = new Set<MediaKind>([
  'text', 'audio', 'image', 'document', 'bookmark', 'email', 'video',
]);
const LIST_KINDS = new Set<ListKind>(['items', 'conversations', 'folders', 'count']);
const LIST_GROUPS = new Set<ListGroupBy>(['source', 'folder', 'chat', 'person', 'year']);
const LIST_SORTS = new Set<ListSort>(['newest_saved', 'newest_authored', 'oldest_authored']);
const READ_ORDERS = new Set<ReadOrder>(['newest_first', 'oldest_first']);
const SEARCH_SORTS = new Set<SearchSort>(['relevance', 'newest']);
const SYNC_MODES = new Set<SyncMode>(['full', 'names_only', 'skip']);
const MODEL_JOB_SET = new Set<ModelJob>(MODEL_JOBS);
const RULE_TARGETS = new Set<OwnerRuleTargetKind>([
  'source', 'account', 'folder', 'conversation', 'label', 'tag', 'notebook', 'person', 'item',
]);
const SETUP_OPS = new Set<ManageSetupOp['op']>([
  'connect_source', 'disconnect_source', 'sync_now', 'set_folder_sync_mode', 'import_archive',
  'open_dashboard_link', 'set_limit', 'set_policy', 'continue_spending_cap',
  'register_secure_agent', 'revoke_secure_agent',
]);
const PRIVACY_OPS = new Set<ManagePrivacyOp['op']>([
  'set_item_level', 'set_rule', 'remove_rule', 'inspect_item', 'sample_labelled', 'list_rules',
]);
const PEOPLE_OPS = new Set<ManagePeopleOp['op']>([
  'list', 'merge', 'split', 'rename', 'not_the_same', 'tag_about',
]);
const FORBIDDEN_TURN = [
  'surface', 'surface_token_id', 'is_secure_model_agent', 'unlock_session_id',
] as const;

function bad(message: string): never {
  throw new UnlockError('bad_request', message);
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const reqStr = (v: unknown, field: string): string =>
  typeof v === 'string' ? v : bad(`Invalid ${field}`);

const reqNonEmptyStr = (v: unknown, field: string): string =>
  typeof v === 'string' && v.trim().length > 0 ? v : bad(`Invalid ${field}`);

const optStr = (v: unknown, field: string): string | undefined =>
  v === undefined ? undefined : reqStr(v, field);

const optBool = (v: unknown, field: string): boolean | undefined =>
  v === undefined ? undefined : typeof v === 'boolean' ? v : bad(`Invalid ${field}`);

const optFiniteNum = (v: unknown, field: string): number | undefined =>
  v === undefined
    ? undefined
    : typeof v === 'number' && Number.isFinite(v)
      ? v
      : bad(`Invalid ${field}`);

const reqNonNegInt = (v: unknown, field: string): number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : bad(`Invalid ${field}`);

const optNonNegInt = (v: unknown, field: string): number | undefined =>
  v === undefined ? undefined : reqNonNegInt(v, field);

function reqStrArray(v: unknown, field: string): string[] {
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

export function decodePathParam(raw: string, label: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return bad(`Malformed ${label} path parameter`);
  }
}

export function validateTurn(raw: unknown, token: AuthenticatedToken): TurnFacts {
  if (!isRecord(raw)) bad('Missing or invalid turn');
  for (const f of FORBIDDEN_TURN) {
    if (f in raw) bad(`Field "${f}" is not allowed in turn`);
  }
  const session_id = reqNonEmptyStr(raw.session_id, 'turn.session_id');
  const session_kind = reqEnum(raw.session_kind, SESSIONS, 'turn.session_kind');
  if (typeof raw.sender_is_owner !== 'boolean' || typeof raw.supports_direct_send !== 'boolean') {
    bad('Invalid turn booleans');
  }
  const approval_channel = reqEnum(raw.approval_channel, APPROVAL_CH, 'turn.approval_channel');
  const turn_id = optStr(raw.turn_id, 'turn.turn_id');
  let scheduled_job: TurnFacts['scheduled_job'];
  if (raw.scheduled_job === null) {
    scheduled_job = null;
  } else if (raw.scheduled_job !== undefined) {
    if (!isRecord(raw.scheduled_job)) bad('Invalid turn.scheduled_job');
    const job_id = reqStr(raw.scheduled_job.job_id, 'turn.scheduled_job.job_id');
    const instructions_hash = reqStr(
      raw.scheduled_job.instructions_hash,
      'turn.scheduled_job.instructions_hash',
    );
    scheduled_job = { job_id, instructions_hash };
  }
  const sender_is_owner = token.record.may_vouch_owner_turn
    ? (raw.sender_is_owner as boolean)
    : false;
  return {
    session_id,
    ...(turn_id !== undefined ? { turn_id } : {}),
    session_kind,
    sender_is_owner,
    ...(raw.scheduled_job !== undefined ? { scheduled_job } : {}),
    supports_direct_send: raw.supports_direct_send as boolean,
    approval_channel,
  };
}

export function validateItemFilter(raw: unknown, prefix = 'filter'): ItemFilter {
  if (!isRecord(raw)) bad(`Invalid ${prefix}`);
  const out: ItemFilter = {};
  if (raw.source !== undefined) {
    if (typeof raw.source === 'string') out.source = raw.source;
    else if (Array.isArray(raw.source)) out.source = reqStrArray(raw.source, `${prefix}.source`);
    else bad(`Invalid ${prefix}.source`);
  }
  const account_id = optStr(raw.account_id, `${prefix}.account_id`);
  if (account_id !== undefined) out.account_id = account_id;
  const conversation_id = optStr(raw.conversation_id, `${prefix}.conversation_id`);
  if (conversation_id !== undefined) out.conversation_id = conversation_id;
  const conversation_query = optStr(raw.conversation_query, `${prefix}.conversation_query`);
  if (conversation_query !== undefined) out.conversation_query = conversation_query;
  const folder = optStr(raw.folder, `${prefix}.folder`);
  if (folder !== undefined) out.folder = folder;
  const person = optStr(raw.person, `${prefix}.person`);
  if (person !== undefined) out.person = person;
  const author = optStr(raw.author, `${prefix}.author`);
  if (author !== undefined) out.author = author;
  const from_me = optBool(raw.from_me, `${prefix}.from_me`);
  if (from_me !== undefined) out.from_me = from_me;
  const parent_item_id = optStr(raw.parent_item_id, `${prefix}.parent_item_id`);
  if (parent_item_id !== undefined) out.parent_item_id = parent_item_id;
  const has_attachment = optBool(raw.has_attachment, `${prefix}.has_attachment`);
  if (has_attachment !== undefined) out.has_attachment = has_attachment;
  if (raw.media_kind !== undefined) {
    if (typeof raw.media_kind === 'string') {
      out.media_kind = reqEnum(raw.media_kind, MEDIA_KINDS, `${prefix}.media_kind`);
    } else if (Array.isArray(raw.media_kind)) {
      out.media_kind = raw.media_kind.map((k) => reqEnum(k, MEDIA_KINDS, `${prefix}.media_kind[]`));
    } else {
      bad(`Invalid ${prefix}.media_kind`);
    }
  }
  if (raw.date_field !== undefined) {
    if (raw.date_field !== 'authored_at' && raw.date_field !== 'saved_at') {
      bad(`Invalid ${prefix}.date_field`);
    }
    out.date_field = raw.date_field;
  }
  const after = optFiniteNum(raw.after, `${prefix}.after`);
  if (after !== undefined) out.after = after;
  const before = optFiniteNum(raw.before, `${prefix}.before`);
  if (before !== undefined) out.before = before;
  return out;
}

export function validateListInput(raw: unknown): ListInput {
  if (!isRecord(raw)) bad('Invalid list input');
  const out: ListInput = validateItemFilter(raw, 'input');
  const kind = optEnum(raw.kind, LIST_KINDS, 'input.kind');
  if (kind !== undefined) out.kind = kind;
  const group_by = optEnum(raw.group_by, LIST_GROUPS, 'input.group_by');
  if (group_by !== undefined) out.group_by = group_by;
  const sort = optEnum(raw.sort, LIST_SORTS, 'input.sort');
  if (sort !== undefined) out.sort = sort;
  const limit = optNonNegInt(raw.limit, 'input.limit');
  if (limit !== undefined) out.limit = limit;
  const cursor = optStr(raw.cursor, 'input.cursor');
  if (cursor !== undefined) out.cursor = cursor;
  const call_id = optStr(raw.call_id, 'input.call_id');
  if (call_id !== undefined) out.call_id = call_id;
  return out;
}

function validateReadSpan(raw: unknown): ReadSpan {
  if (!isRecord(raw)) bad('Invalid input.span');
  const item_id = reqStr(raw.item_id, 'input.span.item_id');
  const start_char = reqNonNegInt(raw.start_char, 'input.span.start_char');
  const end_char = reqNonNegInt(raw.end_char, 'input.span.end_char');
  if (end_char < start_char) bad('Invalid input.span range');
  let widen: 'none' | 'section' | undefined;
  if (raw.widen !== undefined) {
    if (raw.widen !== 'none' && raw.widen !== 'section') bad('Invalid input.span.widen');
    widen = raw.widen;
  }
  return { item_id, start_char, end_char, ...(widen !== undefined ? { widen } : {}) };
}

export function validateReadInput(raw: unknown): ReadInput {
  if (!isRecord(raw)) bad('Invalid read input');
  const out: ReadInput = {};
  if (raw.item_ids !== undefined) out.item_ids = reqStrArray(raw.item_ids, 'input.item_ids');
  const conversation_id = optStr(raw.conversation_id, 'input.conversation_id');
  if (conversation_id !== undefined) out.conversation_id = conversation_id;
  const last_n = optNonNegInt(raw.last_n, 'input.last_n');
  if (last_n !== undefined) out.last_n = last_n;
  if (raw.filter !== undefined) out.filter = validateItemFilter(raw.filter, 'input.filter');
  const order = optEnum(raw.order, READ_ORDERS, 'input.order');
  if (order !== undefined) out.order = order;
  const cursor = optStr(raw.cursor, 'input.cursor');
  if (cursor !== undefined) out.cursor = cursor;
  if (raw.span !== undefined) out.span = validateReadSpan(raw.span);
  const send_to_owner = optBool(raw.send_to_owner, 'input.send_to_owner');
  if (send_to_owner !== undefined) out.send_to_owner = send_to_owner;
  const call_id = optStr(raw.call_id, 'input.call_id');
  if (call_id !== undefined) out.call_id = call_id;
  return out;
}

export function validateSearchInput(raw: unknown): SearchInput {
  if (!isRecord(raw)) bad('Invalid search input');
  const out: SearchInput = { query: reqStr(raw.query, 'input.query') };
  if (raw.filter !== undefined) out.filter = validateItemFilter(raw.filter, 'input.filter');
  const sort = optEnum(raw.sort, SEARCH_SORTS, 'input.sort');
  if (sort !== undefined) out.sort = sort;
  const limit = optNonNegInt(raw.limit, 'input.limit');
  if (limit !== undefined) out.limit = limit;
  const cursor = optStr(raw.cursor, 'input.cursor');
  if (cursor !== undefined) out.cursor = cursor;
  const call_id = optStr(raw.call_id, 'input.call_id');
  if (call_id !== undefined) out.call_id = call_id;
  return out;
}

export function validateAnswerInput(raw: unknown): AnswerInput {
  if (!isRecord(raw)) bad('Invalid answer input');
  const out: AnswerInput = { question: reqStr(raw.question, 'input.question') };
  if (raw.item_ids !== undefined) out.item_ids = reqStrArray(raw.item_ids, 'input.item_ids');
  if (raw.filter !== undefined) out.filter = validateItemFilter(raw.filter, 'input.filter');
  const conversation_id = optStr(raw.conversation_id, 'input.conversation_id');
  if (conversation_id !== undefined) out.conversation_id = conversation_id;
  const deep_read = optBool(raw.deep_read, 'input.deep_read');
  if (deep_read !== undefined) out.deep_read = deep_read;
  const call_id = optStr(raw.call_id, 'input.call_id');
  if (call_id !== undefined) out.call_id = call_id;
  return out;
}

export function validateManageOperation(raw: unknown): ManageOperation {
  if (!isRecord(raw) || typeof raw.action !== 'string') bad('Invalid manage operation');
  if (raw.action === 'status') {
    if (raw.detail !== undefined && raw.detail !== 'summary' && raw.detail !== 'full') {
      bad('Invalid status.detail');
    }
    return { action: 'status', ...(raw.detail !== undefined ? { detail: raw.detail } : {}) };
  }
  if (raw.action === 'doctor') {
    const fix = optBool(raw.fix, 'doctor.fix');
    return { action: 'doctor', ...(fix !== undefined ? { fix } : {}) };
  }
  if (raw.action === 'setup') {
    const op = reqEnum(raw.op, SETUP_OPS, 'setup.op');
    const sync_mode =
      raw.sync_mode === null
        ? null
        : raw.sync_mode === undefined
          ? undefined
          : reqEnum(raw.sync_mode, SYNC_MODES, 'setup.sync_mode');
    let secure_send_mode: SecureSendMode | undefined;
    if (raw.secure_send_mode !== undefined) {
      if (raw.secure_send_mode !== 'send_it' && raw.secure_send_mode !== 'ask_me_first') {
        bad('Invalid setup.secure_send_mode');
      }
      secure_send_mode = raw.secure_send_mode;
    }
    const source = optStr(raw.source, 'setup.source');
    const account_id = optStr(raw.account_id, 'setup.account_id');
    const folder_id = optStr(raw.folder_id, 'setup.folder_id');
    const archive_path = optStr(raw.archive_path, 'setup.archive_path');
    const limit_name = optStr(raw.limit_name, 'setup.limit_name') as LimitName | undefined;
    const limit_value = optNonNegInt(raw.limit_value, 'setup.limit_value');
    const policy_prompt = optStr(raw.policy_prompt, 'setup.policy_prompt');
    const bucket = optStr(raw.bucket, 'setup.bucket');
    const new_daily_cap_microusd = optNonNegInt(
      raw.new_daily_cap_microusd,
      'setup.new_daily_cap_microusd',
    );
    const agent_name = optStr(raw.agent_name, 'setup.agent_name');
    return {
      action: 'setup',
      op,
      ...(source !== undefined ? { source } : {}),
      ...(account_id !== undefined ? { account_id } : {}),
      ...(folder_id !== undefined ? { folder_id } : {}),
      ...(sync_mode !== undefined ? { sync_mode } : {}),
      ...(archive_path !== undefined ? { archive_path } : {}),
      ...(limit_name !== undefined ? { limit_name } : {}),
      ...(limit_value !== undefined ? { limit_value } : {}),
      ...(policy_prompt !== undefined ? { policy_prompt } : {}),
      ...(secure_send_mode !== undefined ? { secure_send_mode } : {}),
      ...(bucket !== undefined ? { bucket } : {}),
      ...(new_daily_cap_microusd !== undefined ? { new_daily_cap_microusd } : {}),
      ...(agent_name !== undefined ? { agent_name } : {}),
    };
  }
  if (raw.action === 'privacy') {
    const op = reqEnum(raw.op, PRIVACY_OPS, 'privacy.op');
    let level: Level | undefined;
    if (raw.level !== undefined) {
      if (!isLevel(raw.level)) bad('Invalid privacy.level');
      level = raw.level;
    }
    const item_id = optStr(raw.item_id, 'privacy.item_id');
    const target_kind = optEnum(raw.target_kind, RULE_TARGETS, 'privacy.target_kind');
    const target_id = optStr(raw.target_id, 'privacy.target_id');
    const rule_id = optStr(raw.rule_id, 'privacy.rule_id');
    const sample_size = optNonNegInt(raw.sample_size, 'privacy.sample_size');
    return {
      action: 'privacy',
      op,
      ...(item_id !== undefined ? { item_id } : {}),
      ...(level !== undefined ? { level } : {}),
      ...(target_kind !== undefined ? { target_kind } : {}),
      ...(target_id !== undefined ? { target_id } : {}),
      ...(rule_id !== undefined ? { rule_id } : {}),
      ...(sample_size !== undefined ? { sample_size } : {}),
    };
  }
  if (raw.action === 'people') {
    const op = reqEnum(raw.op, PEOPLE_OPS, 'people.op');
    let target_kind: 'item' | 'folder' | undefined;
    if (raw.target_kind !== undefined) {
      if (raw.target_kind !== 'item' && raw.target_kind !== 'folder') {
        bad('Invalid people.target_kind');
      }
      target_kind = raw.target_kind;
    }
    const person_id = optStr(raw.person_id, 'people.person_id');
    const other_person_id = optStr(raw.other_person_id, 'people.other_person_id');
    const identity_id = optStr(raw.identity_id, 'people.identity_id');
    const display_name = optStr(raw.display_name, 'people.display_name');
    const target_id = optStr(raw.target_id, 'people.target_id');
    return {
      action: 'people',
      op,
      ...(person_id !== undefined ? { person_id } : {}),
      ...(other_person_id !== undefined ? { other_person_id } : {}),
      ...(identity_id !== undefined ? { identity_id } : {}),
      ...(display_name !== undefined ? { display_name } : {}),
      ...(target_kind !== undefined ? { target_kind } : {}),
      ...(target_id !== undefined ? { target_id } : {}),
    };
  }
  if (raw.action === 'models') {
    if (raw.op !== 'show' && raw.op !== 'set_job_models') bad('Invalid models.op');
    const job = optEnum(raw.job, MODEL_JOB_SET, 'models.job');
    const model_short_names =
      raw.model_short_names !== undefined
        ? reqStrArray(raw.model_short_names, 'models.model_short_names')
        : undefined;
    return {
      action: 'models',
      op: raw.op,
      ...(job !== undefined ? { job } : {}),
      ...(model_short_names !== undefined ? { model_short_names } : {}),
    };
  }
  if (raw.action === 'undo') {
    const change_id = optStr(raw.change_id, 'undo.change_id');
    return { action: 'undo', ...(change_id !== undefined ? { change_id } : {}) };
  }
  return bad('Invalid manage operation');
}

export function validateDecideApproval(raw: unknown): DecideApprovalRequest {
  if (!isRecord(raw)) bad('Invalid approval decision');
  if ('unlock_session_id' in raw) bad('Unlock session must travel via cookie only');
  if (raw.decision !== 'approve' && raw.decision !== 'deny') bad('Invalid approval decision');
  const channel = reqEnum(raw.channel, DECISION_CH, 'channel');
  return { decision: raw.decision, channel };
}

export function validateDeliveryAck(raw: unknown): DeliveryAckRequest {
  if (!isRecord(raw)) bad('Invalid delivery ack');
  if (raw.status !== 'sent' && raw.status !== 'failed') bad('Invalid delivery ack status');
  const error = optStr(raw.error, 'error');
  const parts_sent = optNonNegInt(raw.parts_sent, 'parts_sent');
  return {
    status: raw.status,
    ...(error !== undefined ? { error } : {}),
    ...(parts_sent !== undefined ? { parts_sent } : {}),
  };
}

export function validateUnlockChallenge(raw: unknown): UnlockChallengeRequest {
  if (!isRecord(raw)) bad('Invalid challenge request');
  if ('rp_id' in raw) bad('rp_id cannot be supplied by caller');
  if (raw.purpose !== 'register' && raw.purpose !== 'authenticate' && raw.purpose !== 'fresh_touch') {
    bad('Invalid challenge purpose');
  }
  const origin = reqStr(raw.origin, 'origin');
  const label = optStr(raw.label, 'label');
  return { purpose: raw.purpose, origin, ...(label !== undefined ? { label } : {}) };
}

export function validateUnlockVerifyPasskey(raw: unknown): UnlockVerifyPasskeyRequest {
  if (!isRecord(raw)) bad('Invalid verify-passkey payload');
  if ('unlock_session_id' in raw) bad('Unlock session must travel via cookie only');
  const challenge_id = reqStr(raw.challenge_id, 'challenge_id');
  const response_json = reqStr(raw.response_json, 'response_json');
  const label = optStr(raw.label, 'label');
  return { challenge_id, response_json, ...(label !== undefined ? { label } : {}) };
}

export function validateUnlockVerifyPhrase(raw: unknown): UnlockVerifyPhraseRequest {
  if (!isRecord(raw)) bad('Invalid verify-phrase payload');
  if ('unlock_session_id' in raw) bad('Unlock session must travel via cookie only');
  if (raw.purpose !== 'setup' && raw.purpose !== 'authenticate' && raw.purpose !== 'fresh_touch') {
    bad('Invalid verify-phrase purpose');
  }
  const phrase = reqStr(raw.phrase, 'phrase');
  return { purpose: raw.purpose, phrase };
}

export function validateRedeemOneTimeLink(raw: unknown): RedeemOneTimeLinkRequest {
  if (!isRecord(raw)) bad('Invalid link payload');
  return { token: reqNonEmptyStr(raw.token, 'token') };
}

export function validateUnlockRevoke(raw: unknown): UnlockRevokeRequest {
  if (!isRecord(raw)) bad('Invalid revoke payload');
  const all = optBool(raw.all, 'all');
  return { ...(all !== undefined ? { all } : {}) };
}
