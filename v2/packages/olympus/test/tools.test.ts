// Tests for the single Arm B tool table (v2/packages/olympus/src/surfaces/tools.ts).
// Verifies: exact AST parity with frozen request types, flat olympus_manage, levels 0/10/30 only,
// no shipped-default schema ceilings, registry-only source IDs, Amendment 8 required limits,
// acceptance of all M0 Test 6 expected-first-calls (including A17 search + list), and 10-source size.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, test } from '../../../testkit.ts';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createConnectorRegistry,
  mergeLimitsOverrides,
  type Limits,
  type SourceDescriptor,
} from '@olympus/memory-core';
import { ENGINE_V1_ROUTES, type ManageAction } from '../src/engine/api-types.ts';
import * as toolsModule from '../src/surfaces/tools.ts';
import {
  MANAGE_OP_FIELDS,
  createToolTable,
  getToolDefinition,
  type JsonSchema,
  type ManageActionSpec,
  type ManageFieldSpec,
  type OlympusToolName,
  type ToolTableOptions,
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

function extractStringLiterals(typeNode: ts.TypeNode): string[] {
  if (ts.isLiteralTypeNode(typeNode) && ts.isStringLiteral(typeNode.literal)) {
    return [typeNode.literal.text];
  }
  if (ts.isUnionTypeNode(typeNode)) {
    return typeNode.types.flatMap(extractStringLiterals);
  }
  throw new Error(`Expected string literal or union, got kind ${typeNode.kind}`);
}

interface FrozenManageActionAst {
  readonly action: string;
  readonly ops: readonly string[] | null;
  readonly payloadFields: readonly string[];
}

function extractFrozenManageActions(sf: ts.SourceFile): readonly FrozenManageActionAst[] {
  const memberTypeNames: string[] = [];
  for (const stmt of sf.statements) {
    if (ts.isTypeAliasDeclaration(stmt) && stmt.name.text === 'ManageOperation' && ts.isUnionTypeNode(stmt.type)) {
      for (const branch of stmt.type.types) {
        if (ts.isTypeReferenceNode(branch) && ts.isIdentifier(branch.typeName)) {
          memberTypeNames.push(branch.typeName.text);
        }
      }
    }
  }
  if (memberTypeNames.length === 0) {
    throw new Error('ManageOperation union not found');
  }

  return memberTypeNames.map((typeName) => {
    for (const stmt of sf.statements) {
      if (ts.isTypeAliasDeclaration(stmt) && stmt.name.text === typeName && ts.isTypeLiteralNode(stmt.type)) {
        let action: string | null = null;
        let ops: readonly string[] | null = null;
        const payloadFields: string[] = [];
        for (const member of stmt.type.members) {
          if (!ts.isPropertySignature(member) || !member.name || !member.type) continue;
          const name = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) ? member.name.text : null;
          if (!name) continue;
          if (name === 'action') {
            action = extractStringLiterals(member.type)[0] ?? null;
          } else if (name === 'op') {
            ops = extractStringLiterals(member.type);
          } else {
            payloadFields.push(name);
          }
        }
        if (!action) throw new Error(`Missing action literal on ${typeName}`);
        return { action, ops, payloadFields };
      }
    }
    throw new Error(`Type "${typeName}" not found`);
  });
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

function buildDefaultTable() {
  return createToolTable({ limits: DEFAULT_LIMITS } as ToolTableOptions);
}

describe('L5t single tool table (Arm B)', () => {
  test('exports the five prefixed Arm B tools via createToolTable, removes TOOL_DEFINITIONS, and looks up by name', () => {
    expect('TOOL_DEFINITIONS' in toolsModule).toBe(false);
    expect(() => createToolTable({} as unknown as ToolTableOptions)).toThrow();

    const tools = buildDefaultTable();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(['olympus_list', 'olympus_read', 'olympus_search', 'olympus_answer', 'olympus_manage']);

    expect(getToolDefinition('olympus_list', tools)?.route).toBe(ENGINE_V1_ROUTES.verbList);
    expect(getToolDefinition('olympus_read', tools)?.route).toBe(ENGINE_V1_ROUTES.verbRead);
    expect(getToolDefinition('olympus_search', tools)?.route).toBe(ENGINE_V1_ROUTES.verbSearch);
    expect(getToolDefinition('olympus_answer', tools)?.route).toBe(ENGINE_V1_ROUTES.verbAnswer);
    expect(getToolDefinition('olympus_manage', tools)?.route).toBe(ENGINE_V1_ROUTES.manage);
    // Unprefixed names must not be registered (avoids host collisions such as OpenClaw's built-in `read`).
    expect(getToolDefinition('list', tools)).toBeUndefined();
    expect(getToolDefinition('read', tools)).toBeUndefined();
    expect(getToolDefinition('search', tools)).toBeUndefined();
    expect(getToolDefinition('answer', tools)).toBeUndefined();
    expect(getToolDefinition('nonexistent', tools)).toBeUndefined();
  });

  test('takes limits from Limits or StatusResponse.limits and never reads DEFAULT_LIMITS in tools.ts', () => {
    const toolsSource = readFileSync(resolve(V2_ROOT, 'packages/olympus/src/surfaces/tools.ts'), 'utf8');
    expect(toolsSource).not.toContain('DEFAULT_LIMITS');

    const customLimits: Limits = {
      ...DEFAULT_LIMITS,
      LIST_DEFAULT_LIMIT: 15,
      LIST_MAX_LIMIT: 250,
      READ_MAX_ITEMS: 25,
      READ_DEFAULT_WINDOW_MESSAGES: 40,
      READ_MAX_WINDOW_MESSAGES: 400,
      SEARCH_DEFAULT_LIMIT: 15,
      SEARCH_MAX_LIMIT: 120,
    };
    const fromLimits = createToolTable({ limits: customLimits } as ToolTableOptions);
    const listProps = getToolDefinition('olympus_list', fromLimits)!.inputSchema.properties as Record<string, JsonSchema>;
    const readProps = getToolDefinition('olympus_read', fromLimits)!.inputSchema.properties as Record<string, JsonSchema>;
    const searchProps = getToolDefinition('olympus_search', fromLimits)!.inputSchema.properties as Record<string, JsonSchema>;

    expect(String(listProps.limit!.description)).toContain('250');
    expect(String(readProps.item_ids!.description)).toContain('25');
    expect(String(readProps.last_n!.description)).toContain('400');
    expect(String(searchProps.limit!.description)).toContain('120');

    // Surfaces build from StatusResponse.limits (`readonly ResolvedLimitEntry[]`).
    const resolved = mergeLimitsOverrides({ LIST_MAX_LIMIT: 310, SEARCH_MAX_LIMIT: 140 });
    const fromEntries = createToolTable({ limits: resolved.entries } as ToolTableOptions);
    const entryListProps = getToolDefinition('olympus_list', fromEntries)!.inputSchema.properties as Record<string, JsonSchema>;
    const entrySearchProps = getToolDefinition('olympus_search', fromEntries)!.inputSchema.properties as Record<string, JsonSchema>;
    expect(String(entryListProps.limit!.description)).toContain('310');
    expect(String(entrySearchProps.limit!.description)).toContain('140');

    // Incomplete ResolvedLimitEntry[] fails loudly instead of falling back to defaults.
    expect(() => createToolTable({ limits: [] } as ToolTableOptions)).toThrow();
  });

  test('uses the connector registry as the sole source list and never advertises an id absent from it', () => {
    const registry = createConnectorRegistry([makeDescriptor('demo-bookmarks'), makeDescriptor('demo-chat')]);
    const customTools = createToolTable({
      limits: DEFAULT_LIMITS,
      registry,
      sourceIds: ['rogue-source'],
    } as unknown as ToolTableOptions);

    const serialized = JSON.stringify(customTools);
    expect(serialized).toContain('demo-bookmarks');
    expect(serialized).toContain('demo-chat');
    expect(serialized).not.toContain('rogue-source');

    const emptyTools = createToolTable({
      limits: DEFAULT_LIMITS,
      registry: createConnectorRegistry([]),
    } as ToolTableOptions);
    const emptySerialized = JSON.stringify(emptyTools);
    expect(emptySerialized).not.toContain('demo-bookmarks');
    expect(emptySerialized).not.toContain('demo-chat');
    expect(emptySerialized).not.toContain('rogue-source');
  });

  test('every field in each frozen request type appears in its schema and no extra field does, with flat olympus_manage', () => {
    const tools = buildDefaultTable();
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
      const filterSchema = (getToolDefinition(verbName, tools)!.inputSchema.properties as Record<string, JsonSchema>).filter!;
      expect(schemaPropKeys(filterSchema)).toEqual(expectedItemFilterKeys);
    }

    // olympus_list: ItemFilter + ListInput own fields.
    const listSchema = getToolDefinition('olympus_list', tools)!.inputSchema;
    expect(schemaPropKeys(listSchema)).toEqual([...itemFilter.all, ...listInput.all].sort());
    expect(schemaRequiredKeys(listSchema)).toEqual([...itemFilter.required, ...listInput.required].sort());

    // olympus_read: ReadInput (including filter, order, cursor) + ReadSpan.
    const readSchema = getToolDefinition('olympus_read', tools)!.inputSchema;
    expect(schemaPropKeys(readSchema)).toEqual([...readInput.all].sort());
    expect(schemaRequiredKeys(readSchema)).toEqual([...readInput.required].sort());
    const spanSchema = (readSchema.properties as Record<string, JsonSchema>).span!;
    expect(schemaPropKeys(spanSchema)).toEqual([...readSpan.all].sort());
    expect(schemaRequiredKeys(spanSchema)).toEqual([...readSpan.required].sort());

    // olympus_search: SearchInput.
    const searchSchema = getToolDefinition('olympus_search', tools)!.inputSchema;
    expect(schemaPropKeys(searchSchema)).toEqual([...searchInput.all].sort());
    expect(schemaRequiredKeys(searchSchema)).toEqual([...searchInput.required].sort());

    // olympus_answer: AnswerInput.
    const answerSchema = getToolDefinition('olympus_answer', tools)!.inputSchema;
    expect(schemaPropKeys(answerSchema)).toEqual([...answerInput.all].sort());
    expect(schemaRequiredKeys(answerSchema)).toEqual([...answerInput.required].sort());

    // olympus_manage: flat object with action, op, and the exact union of all 7 Manage*Op fields + call_id.
    expect(manageRequest.all).toContain('call_id');
    const manageSchema = getToolDefinition('olympus_manage', tools)!.inputSchema;
    expect(manageSchema.oneOf).toBeUndefined();
    expect(manageSchema.type).toBe('object');
    expect(manageSchema.additionalProperties).toBe(false);
    expect(schemaRequiredKeys(manageSchema)).toEqual(['action']);

    const expectedManageKeys = new Set<string>(['call_id']);
    for (const tsName of [
      'ManageStatusOp',
      'ManageDoctorOp',
      'ManageSetupOp',
      'ManagePrivacyOp',
      'ManagePeopleOp',
      'ManageModelsOp',
      'ManageUndoOp',
    ]) {
      for (const key of extractTypeMembers(apiTypesSf, tsName).all) {
        expectedManageKeys.add(key);
      }
    }
    expect(schemaPropKeys(manageSchema)).toEqual([...expectedManageKeys].sort());

    // limit_name is a plain string, not an enum of all 66 limit names.
    const manageProps = manageSchema.properties as Record<string, JsonSchema>;
    expect(manageProps.limit_name!.type).toBe('string');
    expect(manageProps.limit_name!.enum).toBeUndefined();
  });

  test('privacy levels accept 0, 10, and 30 only and reject 20', () => {
    const tools = buildDefaultTable();
    const manageSchema = getToolDefinition('olympus_manage', tools)!.inputSchema;

    expect(
      validateSchema(manageSchema, { action: 'privacy', op: 'set_item_level', item_id: 'item_1', level: 20 }).length,
    ).toBeGreaterThan(0);
    expect(
      validateSchema(manageSchema, { action: 'privacy', op: 'set_item_level', item_id: 'item_1', level: 5 }).length,
    ).toBeGreaterThan(0);

    const manageProps = manageSchema.properties as Record<string, JsonSchema>;
    expect(manageProps.level!.enum).toEqual([LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_SECRET]);
    expect(manageProps.level!.enum).not.toContain(20);

    for (const level of [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_SECRET]) {
      expect(
        validateSchema(manageSchema, { action: 'privacy', op: 'set_item_level', item_id: 'item_1', level }),
      ).toEqual([]);
    }
  });

  test('does not enforce shipped defaults as schema ceilings across list, read, and search', () => {
    const tools = buildDefaultTable();
    const listSchema = getToolDefinition('olympus_list', tools)!.inputSchema;
    const readSchema = getToolDefinition('olympus_read', tools)!.inputSchema;
    const searchSchema = getToolDefinition('olympus_search', tools)!.inputSchema;

    // Values above the shipped defaults pass because the engine's resolved limits are authoritative.
    expect(validateSchema(listSchema, { limit: DEFAULT_LIMITS.LIST_MAX_LIMIT + 1 })).toEqual([]);
    expect(validateSchema(readSchema, { last_n: DEFAULT_LIMITS.READ_MAX_WINDOW_MESSAGES + 1 })).toEqual([]);
    expect(
      validateSchema(readSchema, {
        item_ids: Array.from({ length: DEFAULT_LIMITS.READ_MAX_ITEMS + 1 }, (_, i) => `id_${i}`),
      }),
    ).toEqual([]);
    expect(validateSchema(searchSchema, { query: 'notes', limit: DEFAULT_LIMITS.SEARCH_MAX_LIMIT + 1 })).toEqual([]);

    // Non-positive integers, bad types, unknown fields, and missing required fields are still rejected.
    expect(validateSchema(listSchema, { limit: 0 }).length).toBeGreaterThan(0);
    expect(validateSchema(readSchema, { last_n: 0 }).length).toBeGreaterThan(0);
    expect(validateSchema(searchSchema, { query: 'notes', limit: 0 }).length).toBeGreaterThan(0);
    expect(validateSchema(listSchema, { bogus: true }).length).toBeGreaterThan(0);
    expect(validateSchema(listSchema, { has_attachment: 'yes' }).length).toBeGreaterThan(0);
    expect(validateSchema(listSchema, { parent_item_id: 42 }).length).toBeGreaterThan(0);
    expect(validateSchema(searchSchema, {}).length).toBeGreaterThan(0);
    expect(validateSchema(getToolDefinition('olympus_answer', tools)!.inputSchema, {}).length).toBeGreaterThan(0);
    expect(validateSchema(getToolDefinition('olympus_manage', tools)!.inputSchema, {}).length).toBeGreaterThan(0);
    expect(
      validateSchema(getToolDefinition('olympus_manage', tools)!.inputSchema, { action: 'bogus' }).length,
    ).toBeGreaterThan(0);
    expect(
      validateSchema(getToolDefinition('olympus_manage', tools)!.inputSchema, { action: 'models', bogus_field: 1 }).length,
    ).toBeGreaterThan(0);
  });

  test('accepts every M0 expected-first-calls example (including A17 search and list) and Amendment 4 cases', () => {
    const tools = buildDefaultTable();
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
      { askId: 'A17-search', tool: 'olympus_search', args: { query: 'Camille Laurent', filter: { person: 'Camille Laurent', media_kind: 'document' } } },
      { askId: 'A17-list', tool: 'olympus_list', args: { person: 'Camille Laurent', media_kind: 'document' } },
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
      { askId: 'A4-list-children', tool: 'olympus_list', args: { parent_item_id: 'item_mail_100' } },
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
      { askId: 'A4-read-parent-email', tool: 'olympus_read', args: { item_ids: ['item_mail_100'] } },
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
      const def = getToolDefinition(c.tool, tools)!;
      const errors = validateSchema(def.inputSchema, c.args);
      expect(errors).toEqual([]);
    }
  });

  test('keeps descriptions concise with the list/read-not-search rule and prints 10-source size', () => {
    const tenSourceIds = [
      'demo-chat', 'demo-mail', 'demo-drive', 'demo-files', 'demo-notes',
      'demo-clips', 'demo-forum', 'demo-docs', 'demo-photos', 'demo-voice',
    ];
    const tenSources = createConnectorRegistry(tenSourceIds.map((id) => makeDescriptor(id)));
    const tools = createToolTable({ limits: DEFAULT_LIMITS, registry: tenSources } as ToolTableOptions);

    const listDesc = getToolDefinition('olympus_list', tools)!.description;
    const readDesc = getToolDefinition('olympus_read', tools)!.description;
    const searchDesc = getToolDefinition('olympus_search', tools)!.description;
    const answerDesc = getToolDefinition('olympus_answer', tools)!.description;
    const manageDesc = getToolDefinition('olympus_manage', tools)!.description;

    // Rule test 6 showed is needed: named chat/folder/sender/person/date goes to list/read, not search.
    expect(listDesc.toLowerCase()).toContain('olympus_search');
    expect(readDesc.toLowerCase()).toContain('olympus_search');
    expect(searchDesc.toLowerCase()).toContain('never use olympus_search');

    // Descriptions must not dump schema field lists or result field names.
    for (const desc of [listDesc, readDesc, searchDesc, answerDesc]) {
      expect(desc).not.toContain('conversation_query');
      expect(desc).not.toContain('parent_item_id');
      expect(desc).not.toContain('total_matching');
      expect(desc).not.toContain('attachment_count');
    }

    // Manage description states the owner-tap rule once without enumerating gated ops.
    expect(manageDesc.toLowerCase()).toContain("owner's tap");
    expect(manageDesc).not.toContain('limit_name');

    // Print the wire size with 10 sources (soft target ~10,050 chars; never assert a size number).
    const wire = tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    const totalChars = JSON.stringify(wire).length;
    const breakdown = wire.map((t) => `${t.name}=${JSON.stringify(t).length}`).join(', ');
    console.log(`[L5t] 10-source tool table size: ${totalChars} chars (${breakdown})`);
    expect(totalChars).toBeGreaterThan(0);
  });

  test('wire payload with default limits matches 73c09c236 fixture byte for byte', () => {
    const tools = createToolTable({ limits: DEFAULT_LIMITS });
    const wire = tools.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }));
    const actual = JSON.stringify(wire);
    const fixturePath = resolve(dirname(fileURLToPath(import.meta.url)), 'tools-wire-73c09c236.json');
    const expected = readFileSync(fixturePath, 'utf8').trimEnd();

    expect(actual).toBe(expected);
    expect(Buffer.compare(Buffer.from(actual, 'utf8'), Buffer.from(expected, 'utf8'))).toBe(0);
  });

  test('MANAGE_OP_FIELDS covers every action and op on frozen ManageOperation with valid subset rules', () => {
    const apiTypesSf = parseTsFile('packages/olympus/src/engine/api-types.ts');
    const frozenActions = extractFrozenManageActions(apiTypesSf);

    expect(Object.keys(MANAGE_OP_FIELDS).sort()).toEqual(frozenActions.map((a) => a.action).sort());

    const assertFieldSpec = (label: string, spec: ManageFieldSpec, frozenFields: ReadonlySet<string>): void => {
      const allowedSet = new Set(spec.allowed);
      const requiredSet = new Set(spec.required);
      expect(allowedSet.size).toBe(spec.allowed.length);
      expect(requiredSet.size).toBe(spec.required.length);
      for (const field of spec.allowed) {
        expect(frozenFields.has(field)).toBe(true);
        expect(field).not.toBe('action');
        expect(field).not.toBe('op');
        expect(field).not.toBe('call_id');
      }
      for (const field of spec.required) {
        expect(frozenFields.has(field)).toBe(true);
        expect(allowedSet.has(field)).toBe(true);
      }
      expect(label.length).toBeGreaterThan(0);
    };

    for (const frozen of frozenActions) {
      const actionSpec: ManageActionSpec = MANAGE_OP_FIELDS[frozen.action as ManageAction];
      const frozenFieldSet = new Set(frozen.payloadFields);

      if (frozen.ops === null) {
        expect(actionSpec.requiresOp).toBe(false);
        if (!actionSpec.requiresOp) {
          assertFieldSpec(frozen.action, actionSpec.fields, frozenFieldSet);
          expect([...actionSpec.fields.allowed].sort()).toEqual([...frozen.payloadFields].sort());
        }
      } else {
        expect(actionSpec.requiresOp).toBe(true);
        if (actionSpec.requiresOp) {
          const tableOps = Object.keys(actionSpec.ops);
          expect(tableOps.sort()).toEqual([...frozen.ops].sort());
          const coveredFields = new Set<string>();
          for (const [opName, opSpec] of Object.entries(actionSpec.ops) as [string, ManageFieldSpec][]) {
            assertFieldSpec(`${frozen.action}.${opName}`, opSpec, frozenFieldSet);
            for (const f of opSpec.allowed) coveredFields.add(f);
          }
          expect([...coveredFields].sort()).toEqual([...frozen.payloadFields].sort());
        }
      }
    }
  });

  test('MANAGE_OP_FIELDS catches missing op, invalid op, and out-of-op fields without changing schema', () => {
    const checkOp = (payload: Record<string, unknown>): string | null => {
      const action = payload.action as ManageAction;
      const spec: ManageActionSpec = MANAGE_OP_FIELDS[action];
      if (!spec.requiresOp) {
        if (payload.op !== undefined) return `action ${action} takes no op`;
        const allowed = new Set<string>(spec.fields.allowed);
        for (const req of spec.fields.required) {
          if (!(req in payload) || payload[req] === undefined) return `missing required field ${req}`;
        }
        for (const key of Object.keys(payload)) {
          if (key === 'action' || key === 'call_id') continue;
          if (!allowed.has(key)) return `field ${key} not allowed for ${action}`;
        }
        return null;
      }
      const ops = spec.ops as Readonly<Record<string, ManageFieldSpec | undefined>>;
      const opName = typeof payload.op === 'string' ? payload.op : '';
      const opSpec = ops[opName];
      if (!opSpec) return `invalid or missing op; valid ops: ${Object.keys(ops).join(', ')}`;
      const allowed = new Set<string>(opSpec.allowed);
      for (const req of opSpec.required) {
        if (!(req in payload) || payload[req] === undefined) return `missing required field ${req}`;
      }
      for (const key of Object.keys(payload)) {
        if (key === 'action' || key === 'op' || key === 'call_id') continue;
        if (!allowed.has(key)) return `field ${key} not allowed for ${action}.${opName}`;
      }
      return null;
    };

    // Valid calls across every action pass both the flat schema and MANAGE_OP_FIELDS.
    const validCalls: readonly Record<string, unknown>[] = [
      { action: 'status' },
      { action: 'status', detail: 'full' },
      { action: 'doctor', fix: true },
      { action: 'setup', op: 'sync_now', source: 'mail-demo' },
      { action: 'setup', op: 'set_folder_sync_mode', folder_id: 'fld_1', sync_mode: null },
      { action: 'setup', op: 'set_limit', limit_name: 'LIST_DEFAULT_LIMIT', limit_value: 25, call_id: 'c_1' },
      { action: 'setup', op: 'open_dashboard_link' },
      { action: 'privacy', op: 'set_item_level', item_id: 'item_1', level: LEVEL_PRIVATE },
      { action: 'privacy', op: 'set_rule', target_kind: 'person', target_id: 'p_1', level: LEVEL_SECURE },
      { action: 'people', op: 'merge', person_id: 'p_1', other_person_id: 'p_2' },
      { action: 'people', op: 'split', person_id: 'p_1', identity_id: 'id_1', display_name: 'Alex' },
      { action: 'models', op: 'show' },
      { action: 'models', op: 'set_job_models', job: 'answer', model_short_names: ['demo-answer'] },
      { action: 'undo', change_id: 'chg_1' },
    ];
    const manageSchema = getToolDefinition('olympus_manage', buildDefaultTable())!.inputSchema;
    for (const call of validCalls) {
      expect(validateSchema(manageSchema, call)).toEqual([]);
      expect(checkOp(call)).toBeNull();
    }

    // Invalid op/field combos are still accepted by the flat wire schema, and refused via MANAGE_OP_FIELDS.
    const invalidCalls: readonly Record<string, unknown>[] = [
      { action: 'models' },
      { action: 'models', op: 'unknown_op' },
      { action: 'models', op: 'show', job: 'answer' },
      { action: 'models', op: 'set_job_models', job: 'answer' },
      { action: 'setup', op: 'set_limit', limit_name: 'LIST_DEFAULT_LIMIT', limit_value: 25, item_id: 'item_extra' },
      { action: 'privacy', op: 'remove_rule' },
      { action: 'status', op: 'show' },
      { action: 'undo', fix: true },
    ];
    for (const call of invalidCalls) {
      expect(validateSchema(manageSchema, call)).toEqual([]);
      expect(checkOp(call)).not.toBeNull();
    }
  });
});
