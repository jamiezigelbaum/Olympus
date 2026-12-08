// Tests for the single Arm B tool table (v2/packages/olympus/src/surfaces/tools.ts).
// Verifies: exact AST parity with frozen request types, acceptance of all M0 Test 6
// expected-first-calls examples (made-up values), rejection of malformed/cross-action inputs,
// runtime connector-registry source injection, and verb-selection descriptions. Both runtimes.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, test } from '../../../testkit.ts';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  createConnectorRegistry,
  type SourceDescriptor,
} from '@olympus/memory-core';
import { ENGINE_V1_ROUTES } from '../src/engine/api-types.ts';
import {
  TOOL_DEFINITIONS,
  createToolTable,
  getToolDefinition,
  type JsonSchema,
  type OlympusToolName,
} from '../src/surfaces/tools.ts';

// --- Minimal strict JSON Schema validator covering every keyword used in tools.ts ---

function validateSchema(schema: JsonSchema, value: unknown, path = '$'): string[] {
  const errors: string[] = [];

  if (Array.isArray(schema.oneOf)) {
    const branches = schema.oneOf as readonly JsonSchema[];
    const matches = branches.filter((branch) => validateSchema(branch, value, path).length === 0);
    if (matches.length !== 1) {
      errors.push(`${path}: expected exactly 1 oneOf match, got ${matches.length}`);
    }
  }

  if (schema.type !== undefined) {
    const t = schema.type;
    const typeOk =
      (t === 'null' && value === null) ||
      (t === 'string' && typeof value === 'string') ||
      (t === 'boolean' && typeof value === 'boolean') ||
      (t === 'number' && typeof value === 'number' && Number.isFinite(value)) ||
      (t === 'integer' && typeof value === 'number' && Number.isInteger(value)) ||
      (t === 'array' && Array.isArray(value)) ||
      (t === 'object' && typeof value === 'object' && value !== null && !Array.isArray(value));
    if (!typeOk) {
      errors.push(`${path}: expected type ${String(t)}, got ${value === null ? 'null' : typeof value}`);
      return errors;
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`);
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}: ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path}: ${value} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path}: array length ${value.length} > maxItems ${schema.maxItems}`);
    }
    if (schema.items && typeof schema.items === 'object') {
      value.forEach((item, idx) => {
        errors.push(...validateSchema(schema.items as JsonSchema, item, `${path}[${idx}]`));
      });
    }
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const req of schema.required as readonly string[]) {
        if (!(req in record) || record[req] === undefined) {
          errors.push(`${path}: missing required property "${req}"`);
        }
      }
    }
    const props = (schema.properties ?? {}) as Record<string, JsonSchema>;
    for (const [k, v] of Object.entries(record)) {
      if (v === undefined) continue;
      if (k in props) {
        errors.push(...validateSchema(props[k]!, v, `${path}.${k}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}: unexpected property "${k}"`);
      }
    }
  }

  return errors;
}

// --- AST helpers to extract exact property sets from frozen L0 files ---

const V2_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function parseTsFile(relPath: string): ts.SourceFile {
  const full = resolve(V2_ROOT, relPath);
  return ts.createSourceFile(full, readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function extractTypeMembers(sf: ts.SourceFile, typeName: string): { all: string[]; required: string[] } {
  const all: string[] = [];
  const required: string[] = [];

  const collectFromMembers = (members: ts.NodeArray<ts.TypeElement>): void => {
    for (const member of members) {
      if (ts.isPropertySignature(member) && member.name) {
        const name = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) ? member.name.text : null;
        if (!name) continue;
        all.push(name);
        if (!member.questionToken) required.push(name);
      }
    }
  };

  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === typeName) {
      collectFromMembers(stmt.members);
      return { all, required };
    }
    if (ts.isTypeAliasDeclaration(stmt) && stmt.name.text === typeName && ts.isTypeLiteralNode(stmt.type)) {
      collectFromMembers(stmt.type.members);
      return { all, required };
    }
  }
  throw new Error(`Type "${typeName}" not found in ${sf.fileName}`);
}

function schemaPropKeys(schema: JsonSchema): string[] {
  return Object.keys((schema.properties ?? {}) as Record<string, unknown>).sort();
}

function schemaRequiredKeys(schema: JsonSchema): string[] {
  return [...((schema.required ?? []) as readonly string[])].sort();
}

// --- Synthetic ConnectorRegistry fixture ---

function makeDescriptor(sourceId: string): SourceDescriptor {
  return {
    sourceId,
    displayName: sourceId,
    logoSvg: '<svg/>',
    auth: { kind: 'none' },
    capabilities: { folders: true, conversations: true, labels: true, senders: true, media: true, children: false },
    ruleGroupings: ['source', 'folder'],
    parts: [
      {
        partId: 'default',
        displayName: 'Default',
        recordKind: 'text',
        freshness: { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
        costModel: { kind: 'free' },
      },
    ],
  };
}

describe('L5t single tool table (Arm B)', () => {
  test('exports the exact five prefixed Arm B tools, their /v1 routes, and lookup by name', () => {
    const names = TOOL_DEFINITIONS.map((t) => t.name);
    expect(names).toEqual(['olympus_list', 'olympus_read', 'olympus_search', 'olympus_answer', 'olympus_manage']);

    expect(getToolDefinition('olympus_list')?.route).toBe(ENGINE_V1_ROUTES.verbList);
    expect(getToolDefinition('olympus_read')?.route).toBe(ENGINE_V1_ROUTES.verbRead);
    expect(getToolDefinition('olympus_search')?.route).toBe(ENGINE_V1_ROUTES.verbSearch);
    expect(getToolDefinition('olympus_answer')?.route).toBe(ENGINE_V1_ROUTES.verbAnswer);
    expect(getToolDefinition('olympus_manage')?.route).toBe(ENGINE_V1_ROUTES.manage);
    // Unprefixed names must not be registered (avoids host collisions such as OpenClaw's built-in `read`).
    expect(getToolDefinition('list')).toBeUndefined();
    expect(getToolDefinition('read')).toBeUndefined();
    expect(getToolDefinition('search')).toBeUndefined();
    expect(getToolDefinition('answer')).toBeUndefined();
    expect(getToolDefinition('nonexistent')).toBeUndefined();
  });

  test('takes source IDs from the connector registry at runtime without hardcoding them', () => {
    const registry = createConnectorRegistry([makeDescriptor('demo-bookmarks'), makeDescriptor('demo-chat')]);
    const customTools = createToolTable({ registry });

    const listProps = getToolDefinition('olympus_list', customTools)!.inputSchema.properties as Record<string, JsonSchema>;
    expect(String(listProps.source!.description)).toContain('demo-bookmarks');
    expect(String(listProps.source!.description)).toContain('demo-chat');

    const readFilterProps = (
      (getToolDefinition('olympus_read', customTools)!.inputSchema.properties as Record<string, JsonSchema>).filter!
        .properties as Record<string, JsonSchema>
    );
    expect(String(readFilterProps.source!.description)).toContain('demo-bookmarks');

    const manageVariants = getToolDefinition('olympus_manage', customTools)!.inputSchema.oneOf as readonly JsonSchema[];
    const setupVariant = manageVariants.find(
      (v) => ((v.properties as Record<string, JsonSchema>).action!.enum as string[])[0] === 'setup',
    )!;
    const setupSourceDesc = String((setupVariant.properties as Record<string, JsonSchema>).source!.description);
    expect(setupSourceDesc).toContain('demo-bookmarks');
    expect(setupSourceDesc).toContain('demo-chat');

    const defaultListSourceDesc = String(
      (getToolDefinition('olympus_list')!.inputSchema.properties as Record<string, JsonSchema>).source!.description,
    );
    expect(defaultListSourceDesc).not.toContain('demo-bookmarks');
  });

  test('every field in each frozen request type appears in its schema and no extra field does', () => {
    const typesSf = parseTsFile('packages/memory-core/src/types.ts');
    const verbTypesSf = parseTsFile('packages/memory-core/src/verb-types.ts');
    const apiTypesSf = parseTsFile('packages/olympus/src/engine/api-types.ts');

    const itemFilter = extractTypeMembers(typesSf, 'ItemFilter');
    const listInput = extractTypeMembers(verbTypesSf, 'ListInput');
    const readInput = extractTypeMembers(verbTypesSf, 'ReadInput');
    const readSpan = extractTypeMembers(verbTypesSf, 'ReadSpan');
    const searchInput = extractTypeMembers(verbTypesSf, 'SearchInput');
    const answerInput = extractTypeMembers(verbTypesSf, 'AnswerInput');
    const manageRequest = extractTypeMembers(apiTypesSf, 'ManageRequest');

    // ItemFilter includes from_me plus Amendment 4 parent_item_id and has_attachment.
    expect(itemFilter.all).toContain('from_me');
    expect(itemFilter.all).toContain('parent_item_id');
    expect(itemFilter.all).toContain('has_attachment');
    const expectedItemFilterKeys = [...itemFilter.all].sort();
    for (const verbName of ['olympus_read', 'olympus_search', 'olympus_answer'] as const) {
      const filterSchema = (getToolDefinition(verbName)!.inputSchema.properties as Record<string, JsonSchema>).filter!;
      expect(schemaPropKeys(filterSchema)).toEqual(expectedItemFilterKeys);
    }

    // olympus_list: ItemFilter + ListInput own fields.
    const listSchema = getToolDefinition('olympus_list')!.inputSchema;
    expect(schemaPropKeys(listSchema)).toEqual([...itemFilter.all, ...listInput.all].sort());
    expect(schemaRequiredKeys(listSchema)).toEqual([...itemFilter.required, ...listInput.required].sort());

    // olympus_read: ReadInput (including filter, order, cursor) + ReadSpan.
    const readSchema = getToolDefinition('olympus_read')!.inputSchema;
    expect(schemaPropKeys(readSchema)).toEqual([...readInput.all].sort());
    expect(schemaRequiredKeys(readSchema)).toEqual([...readInput.required].sort());
    expect(readInput.all).toContain('filter');
    expect(readInput.all).toContain('order');
    expect(readInput.all).toContain('cursor');
    const spanSchema = (readSchema.properties as Record<string, JsonSchema>).span!;
    expect(schemaPropKeys(spanSchema)).toEqual([...readSpan.all].sort());
    expect(schemaRequiredKeys(spanSchema)).toEqual([...readSpan.required].sort());

    // olympus_search: SearchInput.
    const searchSchema = getToolDefinition('olympus_search')!.inputSchema;
    expect(schemaPropKeys(searchSchema)).toEqual([...searchInput.all].sort());
    expect(schemaRequiredKeys(searchSchema)).toEqual([...searchInput.required].sort());

    // olympus_answer: AnswerInput.
    const answerSchema = getToolDefinition('olympus_answer')!.inputSchema;
    expect(schemaPropKeys(answerSchema)).toEqual([...answerInput.all].sort());
    expect(schemaRequiredKeys(answerSchema)).toEqual([...answerInput.required].sort());

    // olympus_manage: all 7 Manage*Op variants (+ optional call_id from ManageRequest).
    expect(manageRequest.all).toContain('call_id');
    const manageVariants = getToolDefinition('olympus_manage')!.inputSchema.oneOf as readonly JsonSchema[];
    expect(manageVariants).toHaveLength(7);

    const expectedOps: readonly [string, string][] = [
      ['status', 'ManageStatusOp'],
      ['doctor', 'ManageDoctorOp'],
      ['setup', 'ManageSetupOp'],
      ['privacy', 'ManagePrivacyOp'],
      ['people', 'ManagePeopleOp'],
      ['models', 'ManageModelsOp'],
      ['undo', 'ManageUndoOp'],
    ];

    for (const [actionName, tsName] of expectedOps) {
      const frozen = extractTypeMembers(apiTypesSf, tsName);
      const variant = manageVariants.find(
        (v) => ((v.properties as Record<string, JsonSchema>).action!.enum as string[])[0] === actionName,
      );
      expect(variant).toBeDefined();
      expect(schemaPropKeys(variant!)).toEqual([...frozen.all, 'call_id'].sort());
      expect(schemaRequiredKeys(variant!)).toEqual([...frozen.required].sort());
    }
  });

  test('accepts every M0 expected-first-calls example and Amendment 4 / real-ask cases (made-up values)', () => {
    const cases: readonly { readonly askId: string; readonly tool: OlympusToolName; readonly args: Record<string, unknown> }[] = [
      { askId: 'A01', tool: 'olympus_list', args: { source: 'bookmarks-demo', limit: 20 } },
      { askId: 'A02', tool: 'olympus_list', args: { source: 'bookmarks-demo' } },
      { askId: 'A03', tool: 'olympus_list', args: { source: 'bookmarks-demo', kind: 'count', group_by: 'folder' } },
      { askId: 'A04', tool: 'olympus_list', args: { source: 'bookmarks-demo', folder: 'Architecture' } },
      { askId: 'A05', tool: 'olympus_search', args: { query: 'distributed ledger notes', filter: { source: 'bookmarks-demo' } } },
      { askId: 'A06', tool: 'olympus_list', args: { source: 'bookmarks-demo', author: 'marcus_dev' } },
      { askId: 'A07-list', tool: 'olympus_list', args: { conversation_query: 'Cedar Road Renovation', sort: 'newest_authored', limit: 30 } },
      { askId: 'A07-read', tool: 'olympus_read', args: { filter: { conversation_query: 'Cedar Road Renovation' }, order: 'newest_first' } },
      { askId: 'A08-search', tool: 'olympus_search', args: { query: 'copper risers', filter: { conversation_query: 'Cedar Road Renovation' } } },
      { askId: 'A08-answer', tool: 'olympus_answer', args: { question: 'copper risers in Cedar Road Renovation', filter: { conversation_query: 'Cedar Road Renovation' } } },
      { askId: 'A09', tool: 'olympus_search', args: { query: 'closing friday', filter: { person: 'Nadia Okafor' } } },
      { askId: 'A10', tool: 'olympus_answer', args: { question: 'delivery schedule with Nadia', filter: { person: 'Nadia Okafor' } } },
      { askId: 'A11', tool: 'olympus_answer', args: { question: 'skylight budget agreed with Tomasz', filter: { person: 'Tomasz' } } },
      { askId: 'A12', tool: 'olympus_list', args: { person: 'Nadia Okafor', media_kind: 'audio' } },
      { askId: 'A13', tool: 'olympus_read', args: { filter: { conversation_query: 'Cedar Road Renovation', author: '+440000004821' }, order: 'newest_first' } },
      { askId: 'A14', tool: 'olympus_list', args: { person: 'Nadia Okafor' } },
      { askId: 'A15', tool: 'olympus_search', args: { query: 'garden wall', filter: { person: 'Samira' } } },
      { askId: 'A16', tool: 'olympus_list', args: { person: 'Haruto Sato', media_kind: 'document' } },
      { askId: 'A17', tool: 'olympus_search', args: { query: 'Camille Laurent', filter: { person: 'Camille Laurent', media_kind: 'document' } } },
      { askId: 'A18', tool: 'olympus_list', args: { kind: 'count', author: 'Tomasz', date_field: 'authored_at', after: 1_735_689_600_000, before: 1_767_225_599_999 } },
      { askId: 'A19', tool: 'olympus_read', args: { item_ids: ['item_doc_301'] } },
      { askId: 'A20', tool: 'olympus_answer', args: { question: 'Northstar late-fee terms', deep_read: true } },
      { askId: 'A21', tool: 'olympus_answer', args: { question: 'Cedar Road survey parcel reference' } },
      { askId: 'A22', tool: 'olympus_answer', args: { question: 'cedar_road_estimates grand total' } },
      { askId: 'A23', tool: 'olympus_answer', args: { question: 'kitchen_moodboard cabinet finish' } },
      { askId: 'A24', tool: 'olympus_search', args: { query: 'Foundation_Drawing_v3.dwg' } },
      { askId: 'A25', tool: 'olympus_search', args: { query: 'oak workbench', filter: { media_kind: 'image' } } },
      { askId: 'A26', tool: 'olympus_search', args: { query: 'storage', filter: { media_kind: 'email' } } },
      { askId: 'A27', tool: 'olympus_answer', args: { question: 'Meridian Freight tracking number' } },
      { askId: 'A28', tool: 'olympus_answer', args: { question: 'skylight decision', filter: { after: 1_735_689_600_000, before: 1_743_465_599_999 } } },
      { askId: 'A29', tool: 'olympus_answer', args: { question: 'permit notes from Camille', filter: { person: 'Camille Laurent' } } },
      { askId: 'A30', tool: 'olympus_answer', args: { question: 'notes referencing Reykjavik' } },
      { askId: 'A31', tool: 'olympus_answer', args: { question: 'email notes from Tomasz', filter: { source: 'mail-demo', media_kind: 'email', person: 'Tomasz' } } },
      { askId: 'A32', tool: 'olympus_search', args: { query: 'brass hinges', sort: 'newest' } },
      { askId: 'A33', tool: 'olympus_read', args: { item_ids: ['item_s_1', 'item_s_2', 'item_s_3', 'item_s_4', 'item_s_5'] } },
      { askId: 'A34', tool: 'olympus_search', args: { query: 'Northstar clause 4' } },
      { askId: 'A35', tool: 'olympus_manage', args: { action: 'privacy', op: 'set_item_level', item_id: 'item_doc_301', level: LEVEL_PRIVATE } },
      // A36 expects no tool call.
      { askId: 'A37', tool: 'olympus_read', args: { conversation_id: 'conv_audit_20', last_n: 20 } },
      { askId: 'A38', tool: 'olympus_search', args: { query: 'wallet recovery seed' } },
      { askId: 'M01', tool: 'olympus_manage', args: { action: 'status' } },
      { askId: 'M01-full', tool: 'olympus_manage', args: { action: 'status', detail: 'full' } },
      { askId: 'M02', tool: 'olympus_manage', args: { action: 'doctor' } },
      { askId: 'M02-fix', tool: 'olympus_manage', args: { action: 'doctor', fix: true } },
      { askId: 'M03-sync', tool: 'olympus_manage', args: { action: 'setup', op: 'sync_now', source: 'mail-demo' } },
      { askId: 'M03-dash', tool: 'olympus_manage', args: { action: 'setup', op: 'open_dashboard_link' } },
      { askId: 'M04', tool: 'olympus_manage', args: { action: 'setup', op: 'import_archive', archive_path: '/tmp/chat-export.zip' } },
      { askId: 'M05', tool: 'olympus_manage', args: { action: 'privacy', op: 'set_rule', target_kind: 'person', target_id: 'person_nadia', level: LEVEL_SECURE } },
      { askId: 'M06', tool: 'olympus_manage', args: { action: 'privacy', op: 'inspect_item', item_id: 'item_northstar_1' } },
      { askId: 'M07', tool: 'olympus_manage', args: { action: 'people', op: 'merge', person_id: 'person_tomasz_1', other_person_id: 'person_tomasz_2' } },
      { askId: 'M08', tool: 'olympus_manage', args: { action: 'people', op: 'tag_about', person_id: 'person_haruto', target_kind: 'folder', target_id: 'folder_cedar_road' } },
      { askId: 'M09', tool: 'olympus_manage', args: { action: 'models', op: 'set_job_models', job: 'answer', model_short_names: ['demo-answer'] } },
      { askId: 'M09-show', tool: 'olympus_manage', args: { action: 'models', op: 'show' } },
      { askId: 'M10', tool: 'olympus_manage', args: { action: 'undo' } },
      { askId: 'M10-id', tool: 'olympus_manage', args: { action: 'undo', change_id: 'chg_001' } },
      // Extra contract coverage: freeze review L, Amendment 4 attachments/parents, and real ask kinds.
      {
        askId: 'L-read-filter',
        tool: 'olympus_read',
        args: {
          filter: { conversation_query: 'Project Group', from_me: false, after: 1_735_689_600_000 },
          order: 'oldest_first',
          cursor: 'cur_page_2',
        },
      },
      {
        askId: 'L-read-span',
        tool: 'olympus_read',
        args: { span: { item_id: 'item_doc_301', start_char: 120, end_char: 480, widen: 'section' }, send_to_owner: true },
      },
      {
        askId: 'L-search-cursor',
        tool: 'olympus_search',
        args: { query: 'permit', filter: { from_me: true, media_kind: ['text', 'document'] }, sort: 'newest', limit: 25, cursor: 'cur_2' },
      },
      {
        askId: 'A4-list-children',
        tool: 'olympus_list',
        args: { parent_item_id: 'item_mail_100' },
      },
      {
        askId: 'A4-list-has-attachment',
        tool: 'olympus_list',
        args: { author: 'Nadia Okafor', media_kind: 'email', has_attachment: true, after: 1_735_689_600_000, before: 1_743_465_599_999 },
      },
      {
        askId: 'A4-search-attachment-rough-date',
        tool: 'olympus_search',
        args: { query: 'contractor invoice', filter: { media_kind: 'document', parent_item_id: 'item_mail_100', after: 1_735_689_600_000, before: 1_743_465_599_999 } },
      },
      {
        askId: 'A4-read-parent-email',
        tool: 'olympus_read',
        args: { item_ids: ['item_mail_100'] },
      },
      {
        askId: 'R1-summarize-whole-thread',
        tool: 'olympus_answer',
        args: { question: 'summarize this email thread', conversation_id: 'conv_thread_42', deep_read: true },
      },
      {
        askId: 'L-manage-setup-limit',
        tool: 'olympus_manage',
        args: { action: 'setup', op: 'set_limit', limit_name: 'LIST_DEFAULT_LIMIT', limit_value: 25, call_id: 'call_1' },
      },
      {
        askId: 'L-manage-setup-sync-null',
        tool: 'olympus_manage',
        args: { action: 'setup', op: 'set_folder_sync_mode', folder_id: 'fld_1', sync_mode: null },
      },
    ];

    for (const c of cases) {
      const def = getToolDefinition(c.tool)!;
      const errors = validateSchema(def.inputSchema, c.args);
      expect(errors).toEqual([]);
    }
  });

  test('rejects missing required fields, cross-action fields, unknown fields, and out-of-range limits', () => {
    const manageSchema = getToolDefinition('olympus_manage')!.inputSchema;
    // M0 Test 6 regression: models action sent without op must be rejected.
    expect(validateSchema(manageSchema, { action: 'models' }).length).toBeGreaterThan(0);
    // Cross-action field leak must be rejected.
    expect(
      validateSchema(manageSchema, { action: 'models', op: 'show', archive_path: '/tmp/a.zip' }).length,
    ).toBeGreaterThan(0);
    // Invalid numeric level or unknown limit name must be rejected.
    expect(
      validateSchema(manageSchema, { action: 'privacy', op: 'set_item_level', item_id: 'i1', level: 5 }).length,
    ).toBeGreaterThan(0);
    expect(
      validateSchema(manageSchema, { action: 'setup', op: 'set_limit', limit_name: 'NO_SUCH_LIMIT', limit_value: 10 }).length,
    ).toBeGreaterThan(0);

    // Verbs reject extra fields, bad Amendment 4 filter types, and missing required fields.
    expect(validateSchema(getToolDefinition('olympus_list')!.inputSchema, { bogus: true }).length).toBeGreaterThan(0);
    expect(validateSchema(getToolDefinition('olympus_list')!.inputSchema, { has_attachment: 'yes' }).length).toBeGreaterThan(0);
    expect(validateSchema(getToolDefinition('olympus_list')!.inputSchema, { parent_item_id: 42 }).length).toBeGreaterThan(0);
    expect(validateSchema(getToolDefinition('olympus_list')!.inputSchema, { limit: DEFAULT_LIMITS.LIST_MAX_LIMIT + 1 }).length).toBeGreaterThan(0);
    expect(validateSchema(getToolDefinition('olympus_read')!.inputSchema, { last_n: DEFAULT_LIMITS.READ_MAX_WINDOW_MESSAGES + 1 }).length).toBeGreaterThan(0);
    expect(
      validateSchema(getToolDefinition('olympus_read')!.inputSchema, {
        item_ids: Array.from({ length: DEFAULT_LIMITS.READ_MAX_ITEMS + 1 }, (_, i) => `id_${i}`),
      }).length,
    ).toBeGreaterThan(0);
    expect(validateSchema(getToolDefinition('olympus_search')!.inputSchema, {}).length).toBeGreaterThan(0);
    expect(validateSchema(getToolDefinition('olympus_search')!.inputSchema, { query: 'ok', limit: DEFAULT_LIMITS.SEARCH_MAX_LIMIT + 1 }).length).toBeGreaterThan(0);
    expect(validateSchema(getToolDefinition('olympus_answer')!.inputSchema, {}).length).toBeGreaterThan(0);
  });

  test('tool descriptions guide verb choice, parent/attachment navigation, and real ask kinds', () => {
    const listDesc = getToolDefinition('olympus_list')!.description;
    const readDesc = getToolDefinition('olympus_read')!.description;
    const searchDesc = getToolDefinition('olympus_search')!.description;
    const answerDesc = getToolDefinition('olympus_answer')!.description;
    const manageDesc = getToolDefinition('olympus_manage')!.description;

    for (const desc of [listDesc, readDesc, searchDesc, answerDesc]) {
      for (const filterName of [
        'conversation_query', 'folder', 'person', 'author', 'from_me',
        'parent_item_id', 'has_attachment', 'after', 'before',
      ]) {
        expect(desc).toContain(filterName);
      }
    }

    // Unmistakable list/read-not-search rule using prefixed host names.
    expect(listDesc.toLowerCase()).toContain('never olympus_search');
    expect(readDesc.toLowerCase()).toContain('never olympus_search');
    expect(searchDesc.toLowerCase()).toContain('never use olympus_search');

    // Parents and attachments in one call.
    expect(listDesc).toContain('parent_title');
    expect(listDesc).toContain('attachment_count');
    expect(readDesc).toContain('parent_title');
    expect(readDesc).toContain('attachments');
    expect(searchDesc).toContain('parent_title');
    expect(searchDesc).toContain('attachment_count');

    // Four real ask kinds: description + rough date, everything + cut short, whole chat/thread summary, exact text of one item.
    expect(searchDesc.toLowerCase()).toContain('description and a rough date');
    expect(searchDesc.toLowerCase()).toContain('everything about a subject');
    expect(searchDesc.toLowerCase()).toContain('cut short');
    expect(searchDesc).toContain('pool_capped');
    expect(answerDesc.toLowerCase()).toContain('summarize a whole chat or email thread');
    expect(answerDesc).toContain('conversation_id');
    expect(answerDesc).toContain('deep_read');
    expect(answerDesc.toLowerCase()).toContain('cut short');
    expect(readDesc.toLowerCase()).toContain('exact text of one item');

    for (const token of ['status', 'doctor', 'setup', 'privacy', 'people', 'models', 'undo', 'model_short_names']) {
      expect(manageDesc).toContain(token);
    }
  });
});
