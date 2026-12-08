// Single tool table for all Olympus surfaces (Plan 5.1, 5.2; M0 test 6 Arm B).
// Plain data + lookup only — zero transport code, zero hardcoded source IDs, zero bare limits.

import {
  DEFAULT_LIMITS, LEVEL_PRIVATE, LEVEL_RESERVED_LOCAL, LEVEL_SECRET, LEVEL_SECURE, MODEL_JOBS,
  type AnswerInput, type ConnectorRegistryView, type ItemFilter, type ListInput,
  type MediaKind, type OwnerRuleTargetKind, type ReadInput, type ReadSpan,
  type SearchInput, type SyncMode,
} from '@olympus/memory-core';
import {
  ENGINE_V1_ROUTES,
  type ManageAction, type ManageDoctorOp, type ManageModelsOp, type ManagePeopleOp,
  type ManagePrivacyOp, type ManageRequest, type ManageSetupOp, type ManageStatusOp,
  type ManageUndoOp,
} from '../engine/api-types.ts';

export type JsonSchema = Readonly<Record<string, unknown>>;
export type OlympusToolName = 'olympus_list' | 'olympus_read' | 'olympus_search' | 'olympus_answer' | 'olympus_manage';
export type OlympusToolRoute =
  (typeof ENGINE_V1_ROUTES)['verbList' | 'verbRead' | 'verbSearch' | 'verbAnswer' | 'manage'];

export interface OlympusToolDefinition {
  readonly name: OlympusToolName;
  readonly route: OlympusToolRoute;
  readonly description: string;
  readonly inputSchema: JsonSchema;
}

export interface ToolTableOptions {
  readonly registry?: Pick<ConnectorRegistryView, 'listSourceIds'>;
  readonly sourceIds?: readonly string[];
}

const MEDIA_KINDS: readonly MediaKind[] = ['text', 'audio', 'image', 'document', 'bookmark', 'email', 'video'];
const RULE_TARGET_KINDS: readonly OwnerRuleTargetKind[] = [
  'source', 'account', 'folder', 'conversation', 'label', 'tag', 'notebook', 'person', 'item',
];
const SYNC_MODES: readonly SyncMode[] = ['full', 'names_only', 'skip'];
const LEVEL_VALUES = [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_RESERVED_LOCAL, LEVEL_SECRET] as const;
const LIMIT_NAMES = Object.keys(DEFAULT_LIMITS);
const FILTER_NAMES =
  'source, account_id, conversation_id, conversation_query, folder, person, author, from_me, parent_item_id, has_attachment, media_kind, date_field, after, before';

const str = (description?: string): JsonSchema => (description ? { type: 'string', description } : { type: 'string' });
const bool = (description: string): JsonSchema => ({ type: 'boolean', description });
const num = (description: string): JsonSchema => ({ type: 'number', description });
const int = (description: string, minimum?: number, maximum?: number): JsonSchema => ({
  type: 'integer', description, ...(minimum !== undefined && { minimum }), ...(maximum !== undefined && { maximum }),
});
const strEnum = (values: readonly string[], description?: string): JsonSchema => ({
  type: 'string', enum: [...values], ...(description && { description }),
});
const strArray = (description: string, maxItems?: number): JsonSchema => ({
  type: 'array', items: { type: 'string' }, description, ...(maxItems !== undefined && { maxItems }),
});
const oneOf = (variants: readonly JsonSchema[], description?: string): JsonSchema => ({
  oneOf: [...variants], ...(description && { description }),
});
const obj = <T extends object>(
  properties: Record<keyof T, JsonSchema>,
  required?: readonly (keyof T & string)[],
  description?: string,
): JsonSchema => ({
  type: 'object', additionalProperties: false,
  ...(description && { description }), ...(required && { required: [...required] }), properties,
});
const tool = (
  name: OlympusToolName, route: OlympusToolRoute, description: string, inputSchema: JsonSchema,
): OlympusToolDefinition => Object.freeze({ name, route, description, inputSchema });

const CALL_ID = str('Async call_id returned by a previous running result.');
const CALL_ID_KEY: keyof ManageRequest & string = 'call_id';

const actionObj = <T extends { readonly action: ManageAction }>(
  action: T['action'],
  props: Record<Exclude<keyof T, 'action'>, JsonSchema>,
  extraRequired: readonly (Exclude<keyof T, 'action'> & string)[] = [],
): JsonSchema => ({
  type: 'object',
  additionalProperties: false,
  required: ['action', ...extraRequired],
  properties: { action: strEnum([action]), ...props, [CALL_ID_KEY]: CALL_ID },
});

function sourceDescription(sourceIds: readonly string[], multi: boolean): string {
  const head = multi ? 'Source ID(s)' : 'Source ID';
  return sourceIds.length > 0
    ? `${head} from registered sources: ${sourceIds.join(', ')}.`
    : `${head} from the connected source registry.`;
}

function buildItemFilterProperties(sourceIds: readonly string[]): Record<keyof ItemFilter, JsonSchema> {
  return {
    source: oneOf([str(), { type: 'array', items: str() }], sourceDescription(sourceIds, true)),
    account_id: str('Specific connected account ID.'),
    conversation_id: str('Exact chat or conversation ID.'),
    conversation_query: str('Chat or conversation name (case/accent-insensitive; returns candidates if ambiguous).'),
    folder: str('Folder, label, tag, or notebook name or path.'),
    person: str('Person name, handle, phone, or email across all sources (includes document mentions).'),
    author: str('Sender or author only (excludes recipients and mentions).'),
    from_me: bool('Filter by whether the item was sent by the owner.'),
    parent_item_id: str('Match child items attached to this parent item ID (e.g., attachments of an email).'),
    has_attachment: bool('When true, match items with at least one attachment; when false, match items with none.'),
    media_kind: oneOf(
      [strEnum(MEDIA_KINDS), { type: 'array', items: strEnum(MEDIA_KINDS) }],
      'Media kind(s): text, audio, image, document, bookmark, email, or video.',
    ),
    date_field: strEnum(['authored_at', 'saved_at'], 'Timestamp field used by after and before.'),
    after: num('Include items on or after this epoch-ms timestamp.'),
    before: num('Include items on or before this epoch-ms timestamp.'),
  };
}

function buildManageVariants(sourceIds: readonly string[]): Record<ManageAction, JsonSchema> {
  return {
    status: actionObj<ManageStatusOp>('status', {
      detail: strEnum(['summary', 'full'], 'Summary or full status payload.'),
    }),
    doctor: actionObj<ManageDoctorOp>('doctor', {
      fix: bool('Attempt safe automatic repairs when true.'),
    }),
    setup: actionObj<ManageSetupOp>('setup', {
      op: strEnum([
        'connect_source', 'disconnect_source', 'sync_now', 'set_folder_sync_mode',
        'import_archive', 'open_dashboard_link', 'set_limit', 'set_policy',
        'continue_spending_cap', 'register_secure_agent', 'revoke_secure_agent',
      ], 'Setup operation to perform.'),
      source: str(sourceDescription(sourceIds, false)),
      account_id: str('Target account ID.'),
      folder_id: str('Target folder ID for set_folder_sync_mode.'),
      sync_mode: oneOf([strEnum(SYNC_MODES), { type: 'null' }], 'Folder sync mode (full, names_only, skip, or null).'),
      archive_path: str('Local path to an archive export for import_archive.'),
      limit_name: strEnum(LIMIT_NAMES, 'Named limit for set_limit.'),
      limit_value: int('Integer value for set_limit.', 0),
      policy_prompt: str('Sorting policy instructions for set_policy.'),
      secure_send_mode: strEnum(['send_it', 'ask_me_first'], 'Setting for sending Secure content to a private model.'),
      bucket: str('Spending bucket for continue_spending_cap.'),
      new_daily_cap_microusd: int('New daily cap in micro-USD for continue_spending_cap.', 0),
      agent_name: str('Secure-model agent name to register or revoke.'),
    }, ['op']),
    privacy: actionObj<ManagePrivacyOp>('privacy', {
      op: strEnum(
        ['set_item_level', 'set_rule', 'remove_rule', 'inspect_item', 'sample_labelled', 'list_rules'],
        'Privacy operation to perform.',
      ),
      item_id: str('Item ID for set_item_level or inspect_item.'),
      level: {
        type: 'integer', enum: [...LEVEL_VALUES],
        description: `Numeric level (${LEVEL_PRIVATE}=Private, ${LEVEL_SECURE}=Secure, ${LEVEL_SECRET}=Secret).`,
      },
      target_kind: strEnum(RULE_TARGET_KINDS, 'Target kind for set_rule.'),
      target_id: str('Target ID for set_rule.'),
      rule_id: str('Rule ID for remove_rule.'),
      sample_size: int('Sample count for sample_labelled.', 1),
    }, ['op']),
    people: actionObj<ManagePeopleOp>('people', {
      op: strEnum(['list', 'merge', 'split', 'rename', 'not_the_same', 'tag_about'], 'People operation to perform.'),
      person_id: str('Primary person ID.'),
      other_person_id: str('Second person ID for merge or not_the_same.'),
      identity_id: str('Identity ID to split out of a person.'),
      display_name: str('New display name for rename.'),
      target_kind: strEnum(['item', 'folder'], 'Target kind for tag_about.'),
      target_id: str('Item or folder ID for tag_about.'),
    }, ['op']),
    models: actionObj<ManageModelsOp>('models', {
      op: strEnum(['show', 'set_job_models'], 'Show job assignments or update a job model list.'),
      job: strEnum(MODEL_JOBS, 'Job to update for set_job_models.'),
      model_short_names: strArray('Ordered model short names for set_job_models.'),
    }, ['op']),
    undo: actionObj<ManageUndoOp>('undo', {
      change_id: str('Specific change_id to undo; omit for latest change.'),
    }),
  };
}

export function createToolTable(options?: ToolTableOptions): readonly OlympusToolDefinition[] {
  const sourceIds = options?.sourceIds ?? options?.registry?.listSourceIds() ?? [];
  const filterProps = buildItemFilterProperties(sourceIds);
  const filter = obj<ItemFilter>(filterProps, undefined, `Filter by ${FILTER_NAMES}.`);

  return Object.freeze([
    tool('olympus_list', ENGINE_V1_ROUTES.verbList,
      `Browse metadata or exact counts for items, conversations, or folders without calling a model. Use for asks that name a chat, folder, sender, person, source, media_kind, from_me, has_attachment, parent_item_id, or date range without a topic query, or ask for newest/recent items or counts (kind="count", group_by) — always use olympus_list or olympus_read, never olympus_search, for those. Pass parent_item_id to list an item's attachments in one call, or has_attachment=true with sender/date filters; every card returns parent_item_id, parent_title, and attachment_count (and attachments inherit their parent's sender, conversation, folder, and dates). Check total_matching and next_cursor and say honestly when results were cut short. Always pass matching filters (${FILTER_NAMES}). Not for exact full text (use olympus_read) or multi-item synthesis (use olympus_answer).`,
      obj<ListInput>({
        ...filterProps,
        kind: strEnum(['items', 'conversations', 'folders', 'count'], 'What to list (default items).'),
        group_by: strEnum(['source', 'folder', 'chat', 'person', 'year'], 'Grouping dimension when kind="count".'),
        sort: strEnum(['newest_saved', 'newest_authored', 'oldest_authored'], 'Item sort order.'),
        limit: int(`Max rows (default ${DEFAULT_LIMITS.LIST_DEFAULT_LIMIT}, max ${DEFAULT_LIMITS.LIST_MAX_LIMIT}).`, 1, DEFAULT_LIMITS.LIST_MAX_LIMIT),
        cursor: str('Pagination cursor from a previous list call.'),
        call_id: CALL_ID,
      }),
    ),
    tool('olympus_read', ENGINE_V1_ROUTES.verbRead,
      `Read the exact verbatim stored text of one item or up to ${DEFAULT_LIMITS.READ_MAX_ITEMS} item_ids, a character span, last_n messages of a conversation_id, or paged messages by filter (${FILTER_NAMES}) with order and cursor without calling a model. Use for the exact text of one item, quotes, transcripts, chats, or filtered sender/person/date ranges — always use olympus_list or olympus_read, never olympus_search, when a chat, folder, sender, person, or date range is named without a topic query. Each read item includes parent_item_id, parent_title, and attachments (so reading a parent lists its attachments in one call, and passing item_ids=[parent_item_id] reads an attachment's parent in one call). Not for browsing/counts (use olympus_list) or summarizing a whole thread or multi-item synthesis (use olympus_answer).`,
      obj<ReadInput>({
        item_ids: strArray(`Item IDs to read verbatim (max ${DEFAULT_LIMITS.READ_MAX_ITEMS}).`, DEFAULT_LIMITS.READ_MAX_ITEMS),
        conversation_id: str('Conversation ID to read in order.'),
        last_n: int(`Recent messages from conversation_id (default ${DEFAULT_LIMITS.READ_DEFAULT_WINDOW_MESSAGES}, max ${DEFAULT_LIMITS.READ_MAX_WINDOW_MESSAGES}).`, 1, DEFAULT_LIMITS.READ_MAX_WINDOW_MESSAGES),
        filter,
        order: strEnum(['newest_first', 'oldest_first'], 'Order for filtered message reads.'),
        cursor: str('Continuation cursor for filtered message reads.'),
        span: obj<ReadSpan>({
          item_id: str(), start_char: int('Inclusive start offset.', 0), end_char: int('Exclusive end offset.', 0),
          widen: strEnum(['none', 'section']),
        }, ['item_id', 'start_char', 'end_char'], 'Exact character span (optionally widened to its section).'),
        send_to_owner: bool('Send exact verbatim text directly to the owner chat.'),
        call_id: CALL_ID,
      }),
    ),
    tool('olympus_search', ENGINE_V1_ROUTES.verbSearch,
      `Find items by words, phrases, filenames, description, or meaning without synthesis. Use to find one thing by description and a rough date (combine query with filter after/before, media_kind, has_attachment, parent_item_id, person, or author) or to find everything about a subject (page with next_cursor and check pool_capped and total_matching, saying honestly when results were cut short). Every hit returns parent_item_id, parent_title, and attachment_count, and attachments inherit their parent's filters so finding an attachment or its parent item takes one call. Never use olympus_search for asks that name a chat, folder, sender, person, source, or date range without a topic or description query — use olympus_list or olympus_read with filters instead. Narrow with filter (${FILTER_NAMES}), sort ("relevance" or "newest"), and cursor. Not for exact full item text (use olympus_read) or synthesizing/summarizing across many items (use olympus_answer).`,
      obj<SearchInput>({
        query: str('Words, phrase, filename, description, or concept to search for.'),
        filter,
        sort: strEnum(['relevance', 'newest'], 'Hit ordering (default relevance).'),
        limit: int(`Max hits (default ${DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT}, max ${DEFAULT_LIMITS.SEARCH_MAX_LIMIT}).`, 1, DEFAULT_LIMITS.SEARCH_MAX_LIMIT),
        cursor: str('Continuation cursor from a previous search call.'),
        call_id: CALL_ID,
      }, ['query']),
    ),
    tool('olympus_answer', ENGINE_V1_ROUTES.verbAnswer,
      `Synthesize a cited answer across many items using a secure model, reporting coverage gaps and model_used. To summarize a whole chat or email thread, pass conversation_id with deep_read=true; also set deep_read=true for long documents or large folders. Use to gather and synthesize everything about a subject, and say honestly when the result was cut short or incomplete by reporting coverage gaps, deep_read_truncated, truncated_at_turn_cap, and omitted_secure_count. Narrow with item_ids, conversation_id, or filter (${FILTER_NAMES}) whenever a chat, folder, sender, person, source, attachment filter, or rough date range is named. Not for browsing/counts (use olympus_list), the exact verbatim text of one item (use olympus_read), or simple lookup by words or description (use olympus_search).`,
      obj<AnswerInput>({
        question: str('Question to answer from stored evidence with citations.'),
        item_ids: strArray('Optional explicit item IDs to reason over.'),
        filter,
        conversation_id: str('Optional conversation ID to summarize or answer over.'),
        deep_read: bool('Read long documents, whole chats, email threads, or folders in sections.'),
        call_id: CALL_ID,
      }, ['question']),
    ),
    tool('olympus_manage', ENGINE_V1_ROUTES.manage,
      'Manage Olympus on owner turns by action: status (detail), doctor (fix), setup (op plus source, account_id, folder_id, sync_mode, archive_path, limit_name, limit_value, policy_prompt, secure_send_mode, bucket, new_daily_cap_microusd, agent_name), privacy (op plus item_id, level, target_kind, target_id, rule_id, sample_size), people (op plus person_id, other_person_id, identity_id, display_name, target_kind, target_id), models (op="show" or op="set_job_models" with job and model_short_names), or undo (change_id). Always include action and, for setup/privacy/people/models, op with its fields.',
      { type: 'object', required: ['action'], oneOf: Object.values(buildManageVariants(sourceIds)) },
    ),
  ]);
}

export const TOOL_DEFINITIONS: readonly OlympusToolDefinition[] = createToolTable();

export function getToolDefinition(
  name: string,
  tools: readonly OlympusToolDefinition[] = TOOL_DEFINITIONS,
): OlympusToolDefinition | undefined {
  return tools.find((entry) => entry.name === name);
}
