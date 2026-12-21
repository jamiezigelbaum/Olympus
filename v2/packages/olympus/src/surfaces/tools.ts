// Single Arm B tool table for all Olympus surfaces (Plan 5.1, 5.2; M0 test 6; Amendment 15).
// Plain data and lookup only: zero transport code, zero hardcoded source IDs, zero bare limits.

import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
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
  readonly sourceIds?: readonly string[];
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
const MANAGE_ACTIONS: readonly ManageAction[] = [
  'status',
  'doctor',
  'setup',
  'privacy',
  'people',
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
const strArray = (description?: string, maxItems?: number): JsonSchema => ({
  type: 'array',
  items: { type: 'string' },
  ...(description && { description }),
  ...(maxItems !== undefined && { maxItems }),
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
  doctor: Object.freeze({ requiresOp: false, fields: fieldSpec([], ['fix', 'ingestion']) }),
  setup: Object.freeze({
    requiresOp: true,
    ops: Object.freeze({
      connect_source: fieldSpec(['source'], ['source', 'account_id']),
      disconnect_source: fieldSpec([], ['source', 'account_id']),
      delete_source: fieldSpec([], ['source', 'account_id', 'remove_accounts']),
      rename_source: fieldSpec(['account_id', 'display_name']),
      set_folder_sync_mode: fieldSpec(
        ['sync_mode'],
        ['folder_id', 'folder', 'account_id', 'source', 'sync_mode'],
      ),
      list_folder_tree: fieldSpec(['account_id'], ['account_id', 'parent_folder_id', 'limit']),
      prune_filtered: fieldSpec(
        [],
        [
          'source',
          'account_id',
          'folder_id',
          'include_junk',
          'include_skipped_folders',
          'dry_run',
          'max_items',
        ],
      ),
      sync_now: fieldSpec([], ['source', 'account_id']),
      open_dashboard_link: fieldSpec([]),
      set_limit: fieldSpec(['limit_name', 'limit_value']),
      set_policy: fieldSpec([], ['policy_prompt', 'secure_send_mode']),
      continue_spending_cap: fieldSpec(['bucket'], ['bucket', 'new_daily_cap_microusd']),
      check_update: fieldSpec([]),
      update_now: fieldSpec([]),
      backup: fieldSpec(
        ['output_path', 'passphrase'],
        ['output_path', 'passphrase', 'include_media', 'include_credentials'],
      ),
      export_all: fieldSpec(
        ['out_dir'],
        [
          'out_dir',
          'conversation_id',
          'conversation',
          'source',
          'account_id',
          'folder_id',
          'folder',
          'after',
          'before',
          'top_level_only',
        ],
        [pair('conversation', 'conversation_id', false), pair('folder', 'folder_id', false)],
      ),
      prioritize_judge: fieldSpec(
        [],
        ['conversation_id', 'conversation', 'source', 'account_id', 'clear'],
        [pair('conversation', 'conversation_id', false)],
      ),
      tunnel_info: fieldSpec(['ssh_host'], ['ssh_host', 'local_port']),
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
      list_rules: fieldSpec(
        [],
        ['target_kind', 'target', 'target_id', 'exclude_source_origin', 'limit', 'cursor'],
        [pair('target', 'target_id', false)],
      ),
    }),
  }),
  people: Object.freeze({
    requiresOp: true,
    ops: Object.freeze({
      list: fieldSpec([], ['limit', 'person', 'person_id'], [pair('person', 'person_id', false)]),
      rename: fieldSpec(
        ['display_name'],
        ['person', 'person_id', 'display_name'],
        [pair('person', 'person_id')],
      ),
      merge: fieldSpec(
        [],
        ['person', 'person_id', 'other_person', 'other_person_id', 'display_name'],
        [pair('person', 'person_id'), pair('other_person', 'other_person_id')],
      ),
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
    'Targets (target, item) take a name; ' +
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
    top_level_only: bool('Match only top-level messages/items (excludes child attachment rows).'),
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
    ingestion: bool('For doctor: include ingestion completeness audit.'),
    source: str(sourceDescription(sourceIds, false)),
    account_id: str(),
    conversation_id: priorId('conversation', 'conversation'),
    conversation: str('Chat or conversation name for export_all or prioritize_judge.'),
    display_name: str('New display name.'),
    remove_accounts: bool('Remove account rows as well when deleting source data.'),
    limit_name: str(),
    limit_value: int(undefined, 0),
    policy_prompt: str(),
    secure_send_mode: strEnum(['send_it', 'ask_me_first']),
    bucket: str(),
    new_daily_cap_microusd: int(undefined, 0),
    output_path: str('Absolute destination path for encrypted backup file.'),
    out_dir: str(
      'Absolute destination directory for streaming JSONL export (full or scoped by conversation/source/folder/date).',
    ),
    passphrase: str('Passphrase (min 8 chars) for encrypted backup.'),
    include_media: bool('Include media-cache images in encrypted backup.'),
    include_credentials: bool('Include encrypted credentials file in backup.'),
    ssh_host: str('SSH host name for server tunnel command.'),
    local_port: int('Local loopback port for SSH tunnel.', 1024), // number-ok: unprivileged TCP port floor
    folder_id: str('Folder or label ID for set_folder_sync_mode or prune_filtered.'),
    parent_folder_id: str('Parent folder ID for list_folder_tree (omit for root level).'),
    folder: str('Folder path, label ID, or name for set_folder_sync_mode.'),
    sync_mode: strEnum(
      ['full', 'names_only', 'skip', 'inherit'],
      'Folder or label sync mode (inherit clears explicit override).',
    ),
    include_junk: bool('For prune_filtered: include machine-junk files (default true).'),
    include_skipped_folders: bool(
      'For prune_filtered: include items under skip-mode folders/labels (default true).',
    ),
    dry_run: bool('For prune_filtered: count matched items without deleting.'),
    max_items: int('For prune_filtered: max items to prune in one call.', 1),
    after: num('Epoch ms lower bound for scoped export_all.'),
    before: num('Epoch ms upper bound for scoped export_all.'),
    top_level_only: bool('For export_all: exclude child attachment rows.'),
    clear: bool('For prioritize_judge: clear active judge priority targets.'),
    item: str('Item title.'),
    item_id: priorId('item', 'item'),
    level: {
      type: 'integer',
      enum: [...LEVEL_VALUES],
      description: `${LEVEL_PRIVATE}=Private, ${LEVEL_SECURE}=Secure, ${LEVEL_SECRET}=Secret.`,
    },
    target_kind: strEnum(RULE_TARGET_KINDS, 'Rule target kind.'),
    target: str('Target name.'),
    target_id: priorId('target', 'target'),
    person: str('Person name.'),
    person_id: priorId('person', 'person'),
    other_person: str('Second person name for merge.'),
    other_person_id: priorId('second person', 'other_person'),
    rule_id: str(),
    exclude_source_origin: str('Exclude rules with this source_origin.'),
    limit: int('Page size for list_rules.', 1),
    cursor: str('Next page cursor for list_rules.'),
    change_id: str('For undo.'),
    call_id: CALL_ID,
  };
}

export function createToolTable(options: ToolTableOptions): readonly OlympusToolDefinition[] {
  const limitMap = toLimitMap(options?.limits);
  const lim = (name: LimitName): number => requireLimit(limitMap, name);
  const sourceIds = options.registry
    ? [...options.registry.listSourceIds()]
    : options.sourceIds
      ? [...options.sourceIds]
      : [];
  const filterProps = buildItemFilterProperties(sourceIds);
  const filter = obj<ItemFilter>(filterProps);

  return Object.freeze([
    tool(
      'olympus_list',
      ENGINE_V1_ROUTES.verbList,
      'Browse metadata, chats, folders, or exact counts without a model. Use for recent items, ' +
        'counts, or any ask naming a chat, folder, sender, person, source, media kind, ' +
        'attachments, or date range without a topic query — never olympus_search. ' +
        'Filter fields (source, folder, person, after, before, etc.) go at the top level; ' +
        'sort must be "newest_saved", "newest_authored", or "oldest_authored". ' +
        'Not for full text (olympus_read) or synthesis (olympus_answer).',
      obj<ListInput>({
        ...filterProps,
        kind: strEnum(['items', 'conversations', 'participants', 'folders', 'count']),
        group_by: strEnum(['source', 'folder', 'chat', 'person', 'year']),
        sort: strEnum(['newest_saved', 'newest_authored', 'oldest_authored']),
        include_participants: bool(
          'For kind="conversations", include up to 50 roster members inline (use kind="participants" with cursor to page larger rosters cleanly without truncation).',
        ),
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
        'Provide exactly one of item_ids, span, conversation_id, or filter (never combine ' +
        'conversation_id with filter — put conversation_id inside filter when combining with ' +
        'person/date/source). Use order: "newest_first"|"oldest_first" and last_n (not limit). ' +
        'Not for browsing/counts (olympus_list) or synthesis (olympus_answer).',
      obj<ReadInput>({
        item_ids: strArray(
          `Item IDs to read verbatim (max ${lim('READ_MAX_ITEMS')}; mutually exclusive with span, conversation_id, filter).`,
          lim('READ_MAX_ITEMS'),
        ),
        conversation_id: str(
          'Unfiltered chat ID to read in order (mutually exclusive with filter; put conversation_id inside filter to filter a chat).',
        ),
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
        'put source, folder, person, media_kind, or date filters inside filter: { ... } (never top-level "source"/"sources"), ' +
        'and use sort: "relevance"|"newest". Never use olympus_search for a named chat, folder, ' +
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
        'a secure model, reporting coverage gaps. Pass the prompt in "question" (not "query"), ' +
        'and put source/folder/person/date constraints inside filter: { ... }. ' +
        'For recent-activity, inbox, or "waiting on me" reviews, always pass filter.after ' +
        '(e.g. last 7-14 days) or list/read recent items first — without a date constraint, ' +
        'olympus_answer searches all history by keyword relevance. ' +
        'Not for browsing/counts (olympus_list), exact text (olympus_read), or lookup (olympus_search).',
      obj<AnswerInput>(
        {
          question: str('Question to answer with citations.'),
          item_ids: strArray(
            `Item IDs to answer from (max ${lim('READ_MAX_ITEMS')}; not with conversation_id or filter).`,
            lim('READ_MAX_ITEMS'),
          ),
          filter,
          conversation_id: str(),
          deep_read: bool(
            'Read a single long doc, thread, or small scoped folder in sections (leave false on broad cross-source queries).',
          ),
          call_id: CALL_ID,
        },
        ['question'],
      ),
    ),
    tool(
      'olympus_manage',
      ENGINE_V1_ROUTES.manage,
      'Manage Olympus on owner turns: status, doctor, setup, privacy, or undo. ' +
        'Pass op and fields for setup and privacy. Give targets by name directly ' +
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
