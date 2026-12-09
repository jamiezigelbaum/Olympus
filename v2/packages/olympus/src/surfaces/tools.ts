// Single Arm B tool table for all Olympus surfaces (Plan 5.1, 5.2; M0 test 6; Amendment 15).
// Plain data and lookup only: zero transport code, zero hardcoded source IDs, zero bare limits.

import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  MODEL_JOBS,
  type AnswerInput,
  type ConnectorRegistryView,
  type ItemFilter,
  type LimitName,
  type Limits,
  type ListInput,
  type MediaKind,
  type OwnerRuleTargetKind,
  type ReadInput,
  type ReadSpan,
  type ResolvedLimitEntry,
  type SearchInput,
  type SyncMode,
} from '@olympus/memory-core';
import {
  ENGINE_V1_ROUTES,
  type ManageAction,
  type ManageOperation,
  type ManageRequest,
} from '../engine/api-types.ts';

export type JsonSchema = Readonly<Record<string, unknown>>;
export type OlympusToolName =
  | 'olympus_list'
  | 'olympus_read'
  | 'olympus_search'
  | 'olympus_answer'
  | 'olympus_manage';
export type OlympusToolRoute = (typeof ENGINE_V1_ROUTES)[
  | 'verbList'
  | 'verbRead'
  | 'verbSearch'
  | 'verbAnswer'
  | 'manage'];

export interface OlympusToolDefinition {
  readonly name: OlympusToolName;
  readonly route: OlympusToolRoute;
  readonly description: string;
  readonly inputSchema: JsonSchema;
}

export type ToolTableLimits = Limits | readonly ResolvedLimitEntry[];

export interface ToolTableOptions {
  readonly limits: ToolTableLimits;
  readonly registry?: Pick<ConnectorRegistryView, 'listSourceIds'>;
}

type KeysOfUnion<T> = T extends unknown ? keyof T : never;
type ManageFlatKeys = KeysOfUnion<ManageOperation> | (keyof ManageRequest & 'call_id');
type OpOf<A extends ManageAction> = Extract<ManageOperation, { action: A }>;
type OpFields<A extends ManageAction> = Exclude<keyof OpOf<A> & string, 'action' | 'op'>;

export interface ManageTargetFieldPair<F extends string = string> {
  readonly name: F;
  readonly id: F;
  readonly required: boolean;
}

export interface ManageFieldSpec<F extends string = string> {
  readonly required: readonly F[];
  readonly allowed: readonly F[];
  readonly targetPairs?: readonly ManageTargetFieldPair<F>[];
}

export type ManageActionSpec<A extends ManageAction = ManageAction> = A extends ManageAction
  ? OpOf<A> extends { readonly op: infer Op extends string }
    ? {
        readonly requiresOp: true;
        readonly ops: Readonly<Record<Op, ManageFieldSpec<OpFields<A>>>>;
      }
    : {
        readonly requiresOp: false;
        readonly fields: ManageFieldSpec<OpFields<A>>;
      }
  : never;

export type ManageOpFieldTable = {
  readonly [A in ManageAction]: ManageActionSpec<A>;
};

const MEDIA_KINDS: readonly MediaKind[] = [
  'text',
  'audio',
  'image',
  'document',
  'bookmark',
  'email',
  'video',
];
const RULE_TARGET_KINDS: readonly OwnerRuleTargetKind[] = [
  'source',
  'account',
  'folder',
  'conversation',
  'label',
  'tag',
  'notebook',
  'person',
  'item',
];
const SYNC_MODES: readonly SyncMode[] = ['full', 'names_only', 'skip'];
const MANAGE_ACTIONS: readonly ManageAction[] = [
  'status',
  'doctor',
  'setup',
  'privacy',
  'people',
  'models',
  'undo',
];
const LEVEL_VALUES = [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_SECRET] as const;

const scalar =
  (type: string) =>
  (description?: string): JsonSchema =>
    description ? { type, description } : { type };
const str = scalar('string');
const bool = scalar('boolean');
const num = scalar('number');
const int = (description?: string, minimum?: number): JsonSchema => ({
  type: 'integer',
  ...(description && { description }),
  ...(minimum !== undefined && { minimum }),
});
const strEnum = (values: readonly string[], description?: string): JsonSchema => ({
  type: 'string',
  enum: [...values],
  ...(description && { description }),
});
const strArray = (description?: string): JsonSchema => ({
  type: 'array',
  items: { type: 'string' },
  ...(description && { description }),
});
const oneOf = (variants: readonly JsonSchema[], description?: string): JsonSchema => ({
  oneOf: [...variants],
  ...(description && { description }),
});
const obj = <T extends object>(
  properties: Record<keyof T, JsonSchema>,
  required?: readonly (keyof T & string)[],
): JsonSchema => ({
  type: 'object',
  additionalProperties: false,
  ...(required && { required: [...required] }),
  properties,
});
const tool = (
  name: OlympusToolName,
  route: OlympusToolRoute,
  description: string,
  inputSchema: JsonSchema,
): OlympusToolDefinition => Object.freeze({ name, route, description, inputSchema });

const CALL_ID = str('Prior call_id.');
const pair = <F extends string>(name: F, id: F, required = true): ManageTargetFieldPair<F> =>
  Object.freeze({ name, id, required });

function fieldSpec<F extends string>(
  required: readonly F[],
  allowed: readonly F[] = required,
  targetPairs?: readonly ManageTargetFieldPair<F>[],
): ManageFieldSpec<F> {
  return Object.freeze({
    required: Object.freeze([...required]),
    allowed: Object.freeze([...allowed]),
    ...(targetPairs && { targetPairs: Object.freeze([...targetPairs]) }),
  });
}

// Per-action and per-op field table for olympus_manage (engine L4 validation & op description).
export const MANAGE_OP_FIELDS: ManageOpFieldTable = Object.freeze({
  status: Object.freeze({ requiresOp: false, fields: fieldSpec([], ['detail']) }),
  doctor: Object.freeze({ requiresOp: false, fields: fieldSpec([], ['fix']) }),
  setup: Object.freeze({
    requiresOp: true,
    ops: Object.freeze({
      connect_source: fieldSpec(['source'], ['source', 'account_id']),
      disconnect_source: fieldSpec([], ['source', 'account_id']),
      sync_now: fieldSpec([], ['source', 'account_id']),
      set_folder_sync_mode: fieldSpec(
        ['sync_mode'],
        ['folder', 'folder_id', 'sync_mode'],
        [pair('folder', 'folder_id')],
      ),
      import_archive: fieldSpec(['archive_path'], ['archive_path', 'source']),
      open_dashboard_link: fieldSpec([]),
      set_limit: fieldSpec(['limit_name', 'limit_value']),
      set_policy: fieldSpec([], ['policy_prompt', 'secure_send_mode']),
      continue_spending_cap: fieldSpec(['bucket'], ['bucket', 'new_daily_cap_microusd']),
      register_secure_agent: fieldSpec(['agent_name']),
      revoke_secure_agent: fieldSpec(['agent_name']),
    }),
  }),
  privacy: Object.freeze({
    requiresOp: true,
    ops: Object.freeze({
      set_item_level: fieldSpec(['level'], ['item', 'item_id', 'level'], [pair('item', 'item_id')]),
      set_rule: fieldSpec(
        ['target_kind', 'level'],
        ['target_kind', 'target', 'target_id', 'level'],
        [pair('target', 'target_id')],
      ),
      remove_rule: fieldSpec(['rule_id']),
      inspect_item: fieldSpec([], ['item', 'item_id'], [pair('item', 'item_id')]),
      sample_labelled: fieldSpec([], ['sample_size']),
      list_rules: fieldSpec(
        [],
        ['target_kind', 'target', 'target_id', 'limit', 'cursor'],
        [pair('target', 'target_id', false)],
      ),
    }),
  }),
  people: Object.freeze({
    requiresOp: true,
    ops: Object.freeze({
      list: fieldSpec([], ['limit', 'cursor']),
      merge: fieldSpec(
        [],
        ['person', 'person_id', 'other_person', 'other_person_id'],
        [pair('person', 'person_id'), pair('other_person', 'other_person_id')],
      ),
      split: fieldSpec(
        ['identity_id'],
        ['person', 'person_id', 'identity_id', 'display_name'],
        [pair('person', 'person_id')],
      ),
      rename: fieldSpec(
        ['display_name'],
        ['person', 'person_id', 'display_name'],
        [pair('person', 'person_id')],
      ),
      not_the_same: fieldSpec(
        [],
        ['person', 'person_id', 'other_person', 'other_person_id'],
        [pair('person', 'person_id'), pair('other_person', 'other_person_id')],
      ),
      tag_about: fieldSpec(
        ['target_kind'],
        ['person', 'person_id', 'target_kind', 'target', 'target_id'],
        [pair('person', 'person_id'), pair('target', 'target_id')],
      ),
    }),
  }),
  models: Object.freeze({
    requiresOp: true,
    ops: Object.freeze({
      show: fieldSpec([]),
      set_job_models: fieldSpec(['job', 'model_short_names']),
    }),
  }),
  undo: Object.freeze({ requiresOp: false, fields: fieldSpec([], ['change_id']) }),
});

function formatOpArgs(spec: ManageFieldSpec): string {
  const pairByName = new Map((spec.targetPairs ?? []).map((p) => [p.name, p]));
  const pairIds = new Set((spec.targetPairs ?? []).map((p) => p.id));
  const reqSet = new Set(spec.required);
  const shown: string[] = [];
  for (const field of spec.allowed) {
    if (pairIds.has(field)) continue;
    const target = pairByName.get(field);
    const optional = target ? !target.required : !reqSet.has(field);
    shown.push(optional ? `${field}?` : field);
  }
  return shown.length > 0 ? `(${shown.join(', ')})` : '';
}

function formatManageOpDescription(): string {
  const groups: string[] = [];
  for (const action of MANAGE_ACTIONS) {
    const spec = MANAGE_OP_FIELDS[action];
    if (!spec.requiresOp) continue;
    const ops = Object.entries(spec.ops as Record<string, ManageFieldSpec>).map(
      ([op, opSpec]) => `${op}${formatOpArgs(opSpec)}`,
    );
    groups.push(`${action}: ${ops.join(', ')}`);
  }
  return (
    `${groups.join('; ')}. ` +
    'Targets (person, other_person, folder, target, item) take a name; ' +
    'an earlier *_id works instead (never both); multiple matches return candidates unchanged.'
  );
}

const MANAGE_OP_DESCRIPTION = formatManageOpDescription();

function toLimitMap(limits: ToolTableLimits): Readonly<Record<string, number>> {
  if (!limits || typeof limits !== 'object') {
    throw new Error('createToolTable requires limits');
  }
  if (!Array.isArray(limits)) {
    return limits as Readonly<Record<string, number>>;
  }
  const map: Record<string, number> = {};
  for (const entry of limits) {
    map[entry.name] = entry.value;
  }
  return map;
}

function requireLimit(map: Readonly<Record<string, number>>, name: LimitName): number {
  const value = map[name];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`Missing or invalid limit "${name}"`);
  }
  return value;
}

function sourceDescription(sourceIds: readonly string[], multi: boolean): string {
  const head = multi ? 'Source ID(s)' : 'Source ID';
  if (sourceIds.length === 0) {
    return `${head}: no sources registered.`;
  }
  const listed = sourceIds.map((id) => `"${id}"`).join(', ');
  return `${head}: ${listed}.`;
}

function buildItemFilterProperties(
  sourceIds: readonly string[],
): Record<keyof ItemFilter, JsonSchema> {
  return {
    source: oneOf([str(), { type: 'array', items: str() }], sourceDescription(sourceIds, true)),
    account_id: str(),
    conversation_id: str(),
    conversation_query: str('Chat name.'),
    folder: str('Folder, label, tag, or notebook.'),
    person: str('Person name/handle/phone/email (incl. doc mentions).'),
    author: str('Sender/author only.'),
    from_me: bool(),
    parent_item_id: str('Parent item ID (attachments).'),
    has_attachment: bool(),
    media_kind: oneOf(
      [strEnum(MEDIA_KINDS), { type: 'array', items: strEnum(MEDIA_KINDS) }],
      'audio=voice notes, image=photos.',
    ),
    date_field: strEnum(['authored_at', 'saved_at']),
    after: num('Epoch ms.'),
    before: num('Epoch ms.'),
  };
}

const priorId = (label: string, nameField: string): JsonSchema =>
  str(`Prior ${label} ID (not with ${nameField}).`);

function buildManageProperties(sourceIds: readonly string[]): Record<ManageFlatKeys, JsonSchema> {
  return {
    action: strEnum(MANAGE_ACTIONS),
    op: str(MANAGE_OP_DESCRIPTION),
    detail: strEnum(['summary', 'full'], 'For status.'),
    fix: bool('For doctor.'),
    source: str(sourceDescription(sourceIds, false)),
    account_id: str(),
    folder: str('Folder name or path.'),
    folder_id: priorId('folder', 'folder'),
    sync_mode: oneOf([strEnum(SYNC_MODES), { type: 'null' }]),
    archive_path: str(),
    limit_name: str(),
    limit_value: int(undefined, 0),
    policy_prompt: str(),
    secure_send_mode: strEnum(['send_it', 'ask_me_first']),
    bucket: str(),
    new_daily_cap_microusd: int(undefined, 0),
    agent_name: str(),
    item: str('Item title.'),
    item_id: priorId('item', 'item'),
    level: {
      type: 'integer',
      enum: [...LEVEL_VALUES],
      description: `${LEVEL_PRIVATE}=Private, ${LEVEL_SECURE}=Secure, ${LEVEL_SECRET}=Secret.`,
    },
    target_kind: strEnum(RULE_TARGET_KINDS, 'Rule target kind (tag_about: folder or item).'),
    target: str('Target name.'),
    target_id: priorId('target', 'target'),
    rule_id: str(),
    sample_size: int(undefined, 1),
    person: str('Person name.'),
    person_id: priorId('person', 'person'),
    other_person: str('Other person name.'),
    other_person_id: priorId('other person', 'other_person'),
    identity_id: str(),
    display_name: str(),
    limit: int('Page size for people list.', 1),
    cursor: str('Next page cursor for people list.'),
    job: strEnum(MODEL_JOBS, 'For set_job_models.'),
    model_short_names: strArray('Ordered names for set_job_models.'),
    change_id: str('For undo.'),
    call_id: CALL_ID,
  };
}

export function createToolTable(options: ToolTableOptions): readonly OlympusToolDefinition[] {
  const limitMap = toLimitMap(options?.limits);
  const lim = (name: LimitName): number => requireLimit(limitMap, name);
  const sourceIds = options.registry ? [...options.registry.listSourceIds()] : [];
  const filterProps = buildItemFilterProperties(sourceIds);
  const filter = obj<ItemFilter>(filterProps);

  return Object.freeze([
    tool(
      'olympus_list',
      ENGINE_V1_ROUTES.verbList,
      'Browse metadata, chats, folders, or exact counts without a model. Use for recent items, ' +
        'counts, or any ask naming a chat, folder, sender, person, source, media kind, ' +
        'attachments, or date range without a topic query — never olympus_search. Not for full ' +
        'text (olympus_read) or synthesis (olympus_answer).',
      obj<ListInput>({
        ...filterProps,
        kind: strEnum(['items', 'conversations', 'folders', 'count']),
        group_by: strEnum(['source', 'folder', 'chat', 'person', 'year']),
        sort: strEnum(['newest_saved', 'newest_authored', 'oldest_authored']),
        limit: int(
          `Max rows (default ${lim('LIST_DEFAULT_LIMIT')}, max ${lim('LIST_MAX_LIMIT')}).`,
          1,
        ),
        cursor: str(),
        call_id: CALL_ID,
      }),
    ),
    tool(
      'olympus_read',
      ENGINE_V1_ROUTES.verbRead,
      'Read exact verbatim text of items, a span, a chat, or filtered messages without a model, ' +
        'or send exact text to the owner. Use for exact quotes, transcripts, or a named chat, ' +
        'folder, sender, person, or date range without a topic query — never olympus_search. ' +
        'Not for browsing/counts (olympus_list) or synthesis (olympus_answer).',
      obj<ReadInput>({
        item_ids: strArray(`Item IDs to read verbatim (max ${lim('READ_MAX_ITEMS')}).`),
        conversation_id: str('Chat ID to read in order.'),
        last_n: int(
          `Recent messages (default ${lim('READ_DEFAULT_WINDOW_MESSAGES')}, ` +
            `max ${lim('READ_MAX_WINDOW_MESSAGES')}).`,
          1,
        ),
        filter,
        order: strEnum(['newest_first', 'oldest_first']),
        cursor: str(),
        span: obj<ReadSpan>(
          {
            item_id: str(),
            start_char: int(undefined, 0),
            end_char: int(undefined, 0),
            widen: strEnum(['none', 'section']),
          },
          ['item_id', 'start_char', 'end_char'],
        ),
        send_to_owner: bool('Send exact text directly to owner.'),
        call_id: CALL_ID,
      }),
    ),
    tool(
      'olympus_search',
      ENGINE_V1_ROUTES.verbSearch,
      'Find items by words, phrases, filenames, description, or meaning without synthesis; ' +
        'combine with filters when named. Never use olympus_search for a named chat, folder, ' +
        'sender, person, or date range without a topic query — use olympus_list or ' +
        'olympus_read instead. Not for full text (olympus_read) or synthesis (olympus_answer).',
      obj<SearchInput>(
        {
          query: str('Words, phrase, filename, description, or concept.'),
          filter,
          sort: strEnum(['relevance', 'newest']),
          limit: int(
            `Max hits (default ${lim('SEARCH_DEFAULT_LIMIT')}, max ${lim('SEARCH_MAX_LIMIT')}).`,
            1,
          ),
          cursor: str(),
          call_id: CALL_ID,
        },
        ['query'],
      ),
    ),
    tool(
      'olympus_answer',
      ENGINE_V1_ROUTES.verbAnswer,
      'Synthesize a cited answer across many items, a whole chat/thread, or a long document with ' +
        'a secure model, reporting coverage gaps. Narrow with filters whenever a chat, folder, ' +
        'sender, person, source, or date range is named. Not for browsing/counts (olympus_list), ' +
        'exact text (olympus_read), or lookup (olympus_search).',
      obj<AnswerInput>(
        {
          question: str('Question to answer with citations.'),
          item_ids: strArray(
            `Item IDs to answer from (max ${lim('READ_MAX_ITEMS')}; not with conversation_id or filter).`,
          ),
          filter,
          conversation_id: str(),
          deep_read: bool('Read long docs, threads, or folders in sections.'),
          call_id: CALL_ID,
        },
        ['question'],
      ),
    ),
    tool(
      'olympus_manage',
      ENGINE_V1_ROUTES.manage,
      'Manage Olympus on owner turns: status, doctor, setup, privacy, people, models, or undo. ' +
        'Pass op and fields for setup, privacy, people, and models. Give targets by name directly ' +
        '(no lookup first); an ID from an earlier result is accepted instead (never both), and ' +
        "several matches return candidates with nothing changed. Some changes need the owner's " +
        'tap; the result says when.',
      obj<Record<ManageFlatKeys, JsonSchema>>(buildManageProperties(sourceIds), ['action']),
    ),
  ]);
}

export function getToolDefinition(
  name: string,
  tools: readonly OlympusToolDefinition[],
): OlympusToolDefinition | undefined {
  return tools.find((entry) => entry.name === name);
}
