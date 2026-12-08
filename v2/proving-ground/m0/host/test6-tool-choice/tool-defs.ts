/**
 * Olympus 2.0 Agent Tool Surface definitions for M0 Test 6 (Plan Sections 5.1 & 5.2).
 *
 * Single source of truth used by:
 *   - stub-mcp-server.ts (Claude Code & MCP clients)
 *   - openclaw-plugin/index.ts (proving ground OpenClaw gateway)
 *   - run-openai-compat.ts (OpenAI-compatible runner)
 *
 * Arm A (11 tools): list, read, search, answer + 7 separate management tools.
 * Arm B (5 tools):  list, read, search, answer + 1 multiplexed `olympus_manage`.
 * Arm C (5 tools):  the real 2.0 table (olympus_list/read/search/answer/manage), generated
 *                   from a pinned lane commit into arm-c-tool-table.ts. Names are always prefixed.
 */

import type { McpToolDefinition } from '../common/mcp-stdio-http.ts';
import { ARM_C_TOOL_TABLE } from './arm-c-tool-table.ts';

export type ToolArm = 'A' | 'B' | 'C';

export function parseToolArm(raw: string | undefined): ToolArm | null {
  const v = (raw ?? '').trim().toUpperCase();
  return v === 'A' || v === 'B' || v === 'C' ? v : null;
}

export const ARM_C_TOOLS: readonly McpToolDefinition[] = ARM_C_TOOL_TABLE.tools.map((t) => ({
  name: t.name,
  description: t.description,
  inputSchema: t.inputSchema,
}));

const MEDIA_KINDS = ['text', 'audio', 'image', 'document', 'bookmark', 'email', 'video'] as const;

export const ITEM_FILTER_PROPERTIES: Record<string, unknown> = {
  source: {
    oneOf: [
      { type: 'string' },
      { type: 'array', items: { type: 'string' } },
    ],
    description: 'Source ID(s), e.g. "x", "whatsapp", "telegram", "gmail", "gdrive", "dropbox", "readwise", "evernote", "local-files", "apple-messages".',
  },
  account_id: {
    type: 'string',
    description: 'Specific connected account ID.',
  },
  conversation_id: {
    type: 'string',
    description: 'Exact conversation or chat ID.',
  },
  conversation_query: {
    type: 'string',
    description: 'Chat or conversation name (case/accent-insensitive; returns candidates if ambiguous).',
  },
  folder: {
    type: 'string',
    description: 'Folder, label, tag, or notebook name or path.',
  },
  person: {
    type: 'string',
    description: 'Person name, handle, phone, or email across all sources (includes document mentions).',
  },
  author: {
    type: 'string',
    description: 'Sender or author only (excludes recipients and mentions).',
  },
  media_kind: {
    oneOf: [
      { type: 'string', enum: [...MEDIA_KINDS] },
      { type: 'array', items: { type: 'string', enum: [...MEDIA_KINDS] } },
    ],
    description: 'Item media kind(s): text, audio (voice notes), image (photos), document, bookmark, email, video.',
  },
  date_field: {
    type: 'string',
    enum: ['authored_at', 'saved_at'],
    description: 'Which timestamp after/before filters on.',
  },
  after: {
    oneOf: [{ type: 'number' }, { type: 'string' }],
    description: 'Include items on or after this timestamp (ISO-8601 string or epoch ms).',
  },
  before: {
    oneOf: [{ type: 'number' }, { type: 'string' }],
    description: 'Include items on or before this timestamp (ISO-8601 string or epoch ms).',
  },
};

const ITEM_FILTER_OBJECT = {
  type: 'object',
  additionalProperties: false,
  properties: ITEM_FILTER_PROPERTIES,
};

export const CORE_VERBS: readonly McpToolDefinition[] = [
  {
    name: 'list',
    description: 'Browse or count items, conversations, or folders without calling a model. Use for newest/recent items, everything in a folder or source, listing chats/folders, or exact counts (by source, folder, chat, person, or year).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...ITEM_FILTER_PROPERTIES,
        kind: {
          type: 'string',
          enum: ['items', 'conversations', 'folders', 'count'],
          description: 'What to list: items (default), conversations, folders, or exact counts.',
        },
        group_by: {
          type: 'string',
          enum: ['source', 'folder', 'chat', 'person', 'year'],
          description: 'When kind="count", group counts by this dimension.',
        },
        sort: {
          type: 'string',
          enum: ['newest_saved', 'newest_authored', 'oldest_authored'],
          description: 'Sort order for returned items.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum rows to return (default 20, max 100).',
        },
        cursor: {
          type: 'string',
          description: 'Pagination cursor from a previous list call.',
        },
        call_id: {
          type: 'string',
          description: 'Async call_id to collect a running result.',
        },
      },
    },
  },
  {
    name: 'read',
    description: 'Read exact verbatim stored text of specific items, a character span of an item, or the last N messages of a conversation in chronological order without a model. Use for exact quotes, transcripts, whole chats in order, or direct send to owner.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        item_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Item IDs to read verbatim (max 10 per call).',
        },
        conversation_id: {
          type: 'string',
          description: 'Conversation ID whose messages should be read in chronological order.',
        },
        last_n: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Number of most recent messages to read from conversation_id.',
        },
        span: {
          type: 'object',
          additionalProperties: false,
          required: ['item_id', 'start_char', 'end_char'],
          properties: {
            item_id: { type: 'string' },
            start_char: { type: 'integer', minimum: 0 },
            end_char: { type: 'integer', minimum: 0 },
            widen: { type: 'string', enum: ['none', 'section'] },
          },
          description: 'Exact character span to slice from an item.',
        },
        send_to_owner: {
          type: 'boolean',
          description: 'If true, send exact verbatim text directly to the owner chat without paraphrasing.',
        },
        call_id: {
          type: 'string',
          description: 'Async call_id to collect a running result.',
        },
      },
    },
  },
  {
    name: 'search',
    description: 'Find items by keywords and meaning across all connected sources without synthesis. Returns matching items, 1-hop reply context, match facets (by source, year, person), and mentions/possibly_about tags for person filters.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: {
          type: 'string',
          description: 'Search query (words, phrase, filename, or concept).',
        },
        filter: ITEM_FILTER_OBJECT,
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Maximum search hits to return (default 20, max 50).',
        },
        call_id: {
          type: 'string',
          description: 'Async call_id to collect a running result.',
        },
      },
    },
  },
  {
    name: 'answer',
    description: 'Synthesize a cited answer to a question using a secure model over matching items, specific item_ids, or a conversation. Reports coverage gaps and model_used. Set deep_read=true for long documents, whole chats, or large folders.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['question'],
      properties: {
        question: {
          type: 'string',
          description: 'Question to answer from the archive with citations.',
        },
        item_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional explicit item IDs to reason over.',
        },
        filter: ITEM_FILTER_OBJECT,
        conversation_id: {
          type: 'string',
          description: 'Optional conversation ID to answer over.',
        },
        deep_read: {
          type: 'boolean',
          description: 'Read a long document, whole chat, or folder in sections.',
        },
        call_id: {
          type: 'string',
          description: 'Async call_id to collect a running result.',
        },
      },
    },
  },
];

export const ARM_A_MANAGEMENT_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'olympus_status',
    description: 'Show Olympus status: connected sources, freshness, Needs-you items, daily spending, active models, and indexing ETA/cost.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        source: { type: 'string', description: 'Optional source ID to focus status on.' },
      },
    },
  },
  {
    name: 'olympus_doctor',
    description: 'Diagnose Olympus problems (stale or failed sources, auth errors, engine health, storage, models) and report the fix.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        source: { type: 'string', description: 'Optional source ID to diagnose.' },
      },
    },
  },
  {
    name: 'olympus_setup',
    description: 'Manage source connections and setup: connect, disconnect, sync_now, pick folders/chats, import an archive file, or open a one-time dashboard link.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['operation'],
      properties: {
        operation: {
          type: 'string',
          enum: ['connect', 'disconnect', 'sync_now', 'pick_scope', 'import_archive', 'open_dashboard'],
        },
        source: { type: 'string', description: 'Target source ID (e.g. "dropbox", "gmail", "whatsapp").' },
        archive_path: { type: 'string', description: 'Local path to an archive export file for import_archive.' },
        archive_format: { type: 'string', description: 'Archive format (mbox, whatsapp, telegram, reflect, roam, evernote, ai-chats).' },
        target_page: { type: 'string', description: 'Optional dashboard screen name for open_dashboard.' },
      },
    },
  },
  {
    name: 'olympus_privacy',
    description: 'Inspect or change privacy settings: set an item level (Private or Secure), set/remove a grouping or person rule, inspect why an item has its level, or sample recently labelled items.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['operation'],
      properties: {
        operation: {
          type: 'string',
          enum: ['set_item_level', 'set_rule', 'remove_rule', 'inspect_why', 'sample_labels'],
        },
        item_id: { type: 'string', description: 'Item ID for set_item_level or inspect_why.' },
        item_query: { type: 'string', description: 'Title or description identifying the item when item_id is unknown.' },
        target_kind: {
          type: 'string',
          enum: ['source', 'account', 'folder', 'conversation', 'label', 'tag', 'notebook', 'person', 'item'],
        },
        target_name: { type: 'string', description: 'Name or ID of the person, folder, chat, or source for a rule.' },
        level: { type: 'string', enum: ['Private', 'Secure'] },
      },
    },
  },
  {
    name: 'olympus_people',
    description: 'Fix people and identities: merge two people, split a person, rename a person, mark two people as not-the-same, or tag a document/folder as about a person.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['operation'],
      properties: {
        operation: {
          type: 'string',
          enum: ['merge', 'split', 'rename', 'not_the_same', 'tag_about'],
        },
        person_a: { type: 'string', description: 'First person name, handle, phone, email, or ID.' },
        person_b: { type: 'string', description: 'Second person name, handle, phone, email, or ID.' },
        new_name: { type: 'string', description: 'New display name for rename.' },
        target_kind: { type: 'string', enum: ['folder', 'item'], description: 'Target kind for tag_about.' },
        target_name: { type: 'string', description: 'Folder or document name/ID for tag_about.' },
      },
    },
  },
  {
    name: 'olympus_models',
    description: 'Show which secure model handles each of the 6 Olympus jobs (sort, answer, embed, rerank, transcribe, see) or update a job model after running its job test.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['show', 'update_job'] },
        job: { type: 'string', enum: ['sort', 'answer', 'embed', 'rerank', 'transcribe', 'see'] },
        model: { type: 'string', description: 'Target model short name or provider preference.' },
      },
    },
  },
  {
    name: 'olympus_undo',
    description: 'Undo a previous Olympus change (privacy rule, item level, people correction, or model update) by change_id or revert the latest change.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        change_id: { type: 'string', description: 'Specific change_id to revert; omit to undo the latest change.' },
      },
    },
  },
];

export const ARM_B_MANAGEMENT_TOOL: McpToolDefinition = {
  name: 'olympus_manage',
  description: 'Manage Olympus: status, doctor diagnostics, setup (connect/disconnect/sync/pick/import archive/open dashboard), privacy (set level, set/remove rules, inspect why, sample labels), people (merge/split/rename/not_the_same/tag_about), models (show/update job), and undo.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['action'],
    properties: {
      action: {
        type: 'string',
        enum: ['status', 'doctor', 'setup', 'privacy', 'people', 'models', 'undo'],
        description: 'Management domain to invoke.',
      },
      operation: {
        type: 'string',
        description: 'Sub-operation for setup/privacy/people/models (e.g. sync_now, import_archive, open_dashboard, set_item_level, set_rule, inspect_why, sample_labels, merge, split, rename, not_the_same, tag_about, show, update_job).',
      },
      source: { type: 'string' },
      archive_path: { type: 'string' },
      archive_format: { type: 'string' },
      target_page: { type: 'string' },
      item_id: { type: 'string' },
      item_query: { type: 'string' },
      target_kind: {
        type: 'string',
        enum: ['source', 'account', 'folder', 'conversation', 'label', 'tag', 'notebook', 'person', 'item'],
      },
      target_name: { type: 'string' },
      level: { type: 'string', enum: ['Private', 'Secure'] },
      person_a: { type: 'string' },
      person_b: { type: 'string' },
      new_name: { type: 'string' },
      job: { type: 'string', enum: ['sort', 'answer', 'embed', 'rerank', 'transcribe', 'see'] },
      model: { type: 'string' },
      change_id: { type: 'string' },
    },
  },
};

/**
 * Optional name prefix (`--tool-prefix olympus_`). OpenClaw's Codex runtime
 * refuses a plugin tool named `read` (it clashes with the host's own), so the
 * shipped names are olympus_list / olympus_read / olympus_search /
 * olympus_answer / olympus_manage. A name that already carries the prefix is
 * left alone. Default off: the unprefixed runs are unchanged.
 */
export const OLYMPUS_TOOL_PREFIX = 'olympus_';

const CORE_VERB_NAMES: ReadonlySet<string> = new Set(['list', 'read', 'search', 'answer']);

export function prefixToolName(name: string, prefix?: string): string {
  if (!prefix || name.startsWith(prefix)) return name;
  return prefix + name;
}

/** Maps a prefixed core verb (olympus_list) back to the rubric's name (list). */
export function canonicalToolName(name: string): string {
  if (name.startsWith(OLYMPUS_TOOL_PREFIX)) {
    const rest = name.slice(OLYMPUS_TOOL_PREFIX.length);
    if (CORE_VERB_NAMES.has(rest)) return rest;
  }
  return name;
}

export function toolsForArm(arm: ToolArm, toolPrefix?: string): readonly McpToolDefinition[] {
  if (arm === 'C') return ARM_C_TOOLS;
  const tools = arm === 'A'
    ? [...CORE_VERBS, ...ARM_A_MANAGEMENT_TOOLS]
    : [...CORE_VERBS, ARM_B_MANAGEMENT_TOOL];
  return toolPrefix ? tools.map((t) => ({ ...t, name: prefixToolName(t.name, toolPrefix) })) : tools;
}

export function toOpenAiTools(arm: ToolArm, toolPrefix?: string): Array<{
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}> {
  return toolsForArm(arm, toolPrefix).map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    },
  }));
}
