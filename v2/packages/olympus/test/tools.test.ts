// Tests for the single Arm B tool table (v2/packages/olympus/src/surfaces/tools.ts).
// Verifies: AST parity with frozen request types (incl. Amendment 15), flat olympus_manage,
// levels 0/10/30 only, no default schema ceilings, registry-only source IDs (3-source & empty),
// Amendment 8 limits, M0 Test 6 examples, Round 4 wire parity, and MANAGE_OP_FIELDS targetPairs.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import ts from 'typescript';
import { describe, expect, test } from '../../../testkit.ts';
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

function validateSchema(schema: JsonSchema, value: unknown, path = '$'): string[] {
  const errors: string[] = [];
  if (Array.isArray(schema.oneOf)) {
    const matches = (schema.oneOf as readonly JsonSchema[]).filter(
      (b) => validateSchema(b, value, path).length === 0,
    );
    if (matches.length !== 1) errors.push(`${path}: expected 1 oneOf match, got ${matches.length}`);
  }
  if (schema.type !== undefined) {
    const t = schema.type;
    const ok =
      (t === 'null' && value === null) ||
      (t === 'string' && typeof value === 'string') ||
      (t === 'boolean' && typeof value === 'boolean') ||
      (t === 'number' && typeof value === 'number' && Number.isFinite(value)) ||
      (t === 'integer' && typeof value === 'number' && Number.isInteger(value)) ||
      (t === 'array' && Array.isArray(value)) ||
      (t === 'object' && typeof value === 'object' && value !== null && !Array.isArray(value));
    if (!ok) {
      errors.push(`${path}: expected ${String(t)}, got ${value === null ? 'null' : typeof value}`);
      return errors;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: ${JSON.stringify(value)} not in enum`);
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
      errors.push(`${path}: length ${value.length} > maxItems ${schema.maxItems}`);
    }
    if (schema.items && typeof schema.items === 'object') {
      value.forEach((item, idx) => {
        errors.push(...validateSchema(schema.items as JsonSchema, item, `${path}[${idx}]`));
      });
    }
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    for (const req of (schema.required ?? []) as readonly string[]) {
      if (!(req in rec) || rec[req] === undefined) errors.push(`${path}: missing "${req}"`);
    }
    const props = (schema.properties ?? {}) as Record<string, JsonSchema>;
    for (const [k, v] of Object.entries(rec)) {
      if (v === undefined) continue;
      if (k in props) errors.push(...validateSchema(props[k]!, v, `${path}.${k}`));
      else if (schema.additionalProperties === false) errors.push(`${path}: unexpected "${k}"`);
    }
  }
  return errors;
}

const V2_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const parseTsFile = (rel: string): ts.SourceFile => {
  const full = resolve(V2_ROOT, rel);
  return ts.createSourceFile(full, readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true);
};
const propName = (m: ts.PropertySignature): string | null =>
  m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) ? m.name.text : null;

function extractTypeMembers(sf: ts.SourceFile, typeName: string) {
  const all: string[] = [];
  const required: string[] = [];
  const collect = (members: ts.NodeArray<ts.TypeElement>): void => {
    for (const m of members) {
      if (!ts.isPropertySignature(m)) continue;
      const name = propName(m);
      if (!name) continue;
      all.push(name);
      if (!m.questionToken) required.push(name);
    }
  };
  for (const s of sf.statements) {
    if (ts.isInterfaceDeclaration(s) && s.name.text === typeName) {
      collect(s.members);
      return { all, required };
    }
    if (ts.isTypeAliasDeclaration(s) && s.name.text === typeName && ts.isTypeLiteralNode(s.type)) {
      collect(s.type.members);
      return { all, required };
    }
  }
  throw new Error(`Type "${typeName}" not found`);
}

function extractStringLiterals(node: ts.TypeNode): string[] {
  if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) return [node.literal.text];
  if (ts.isUnionTypeNode(node)) return node.types.flatMap(extractStringLiterals);
  throw new Error(`Expected string literal or union, got kind ${node.kind}`);
}

function extractFrozenManageActions(sf: ts.SourceFile) {
  const names: string[] = [];
  for (const s of sf.statements) {
    if (
      ts.isTypeAliasDeclaration(s) &&
      s.name.text === 'ManageOperation' &&
      ts.isUnionTypeNode(s.type)
    ) {
      for (const b of s.type.types) {
        if (ts.isTypeReferenceNode(b) && ts.isIdentifier(b.typeName)) names.push(b.typeName.text);
      }
    }
  }
  return names.map((typeName) => {
    for (const s of sf.statements) {
      if (
        ts.isTypeAliasDeclaration(s) &&
        s.name.text === typeName &&
        ts.isTypeLiteralNode(s.type)
      ) {
        let action: string | null = null;
        let ops: readonly string[] | null = null;
        const payloadFields: string[] = [];
        for (const m of s.type.members) {
          if (!ts.isPropertySignature(m) || !m.type) continue;
          const name = propName(m);
          if (!name) continue;
          if (name === 'action') action = extractStringLiterals(m.type)[0] ?? null;
          else if (name === 'op') ops = extractStringLiterals(m.type);
          else payloadFields.push(name);
        }
        if (!action) throw new Error(`Missing action on ${typeName}`);
        return { action, ops, payloadFields };
      }
    }
    throw new Error(`Type "${typeName}" not found`);
  });
}

const propKeys = (s: JsonSchema) => Object.keys((s.properties ?? {}) as Record<string, unknown>);
const sortedPropKeys = (s: JsonSchema) => propKeys(s).sort();
const sortedReqKeys = (s: JsonSchema) => [...((s.required ?? []) as readonly string[])].sort();
const propsOf = (s: JsonSchema) => s.properties as Record<string, JsonSchema>;

function makeDescriptor(sourceId: string): SourceDescriptor {
  return {
    sourceId,
    displayName: sourceId,
    logoSvg: '<svg/>',
    auth: { kind: 'none' },
    capabilities: {
      folders: true,
      conversations: true,
      labels: true,
      senders: true,
      media: true,
      children: false,
    },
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

const buildDefaultTable = () => createToolTable({ limits: DEFAULT_LIMITS });

function getSourceDescriptions(tools: ReturnType<typeof createToolTable>): readonly string[] {
  const fromFilter = (name: 'olympus_read' | 'olympus_search' | 'olympus_answer') =>
    String(
      propsOf(propsOf(getToolDefinition(name, tools)!.inputSchema).filter!).source!.description,
    );
  return [
    String(propsOf(getToolDefinition('olympus_list', tools)!.inputSchema).source!.description),
    fromFilter('olympus_read'),
    fromFilter('olympus_search'),
    fromFilter('olympus_answer'),
    String(propsOf(getToolDefinition('olympus_manage', tools)!.inputSchema).source!.description),
  ];
}

describe('L5t single tool table (Arm B, Round 4)', () => {
  test('exports the five prefixed Arm B tools via createToolTable and looks up by name', () => {
    expect('TOOL_DEFINITIONS' in toolsModule).toBe(false);
    expect(() => createToolTable({} as unknown as ToolTableOptions)).toThrow();
    const tools = buildDefaultTable();
    expect(tools.map((t) => t.name)).toEqual([
      'olympus_list',
      'olympus_read',
      'olympus_search',
      'olympus_answer',
      'olympus_manage',
    ]);
    expect(getToolDefinition('olympus_list', tools)?.route).toBe(ENGINE_V1_ROUTES.verbList);
    expect(getToolDefinition('olympus_read', tools)?.route).toBe(ENGINE_V1_ROUTES.verbRead);
    expect(getToolDefinition('olympus_search', tools)?.route).toBe(ENGINE_V1_ROUTES.verbSearch);
    expect(getToolDefinition('olympus_answer', tools)?.route).toBe(ENGINE_V1_ROUTES.verbAnswer);
    expect(getToolDefinition('olympus_manage', tools)?.route).toBe(ENGINE_V1_ROUTES.manage);
    for (const bad of ['list', 'read', 'search', 'answer', 'nonexistent']) {
      expect(getToolDefinition(bad, tools)).toBeUndefined();
    }
  });

  test('takes limits from Limits or StatusResponse.limits and never names DEFAULT_LIMITS', () => {
    const src = readFileSync(resolve(V2_ROOT, 'packages/olympus/src/surfaces/tools.ts'), 'utf8');
    expect(src).not.toContain('DEFAULT_LIMITS');
    const custom: Limits = {
      ...DEFAULT_LIMITS,
      LIST_DEFAULT_LIMIT: 15,
      LIST_MAX_LIMIT: 250,
      READ_MAX_ITEMS: 25,
      READ_DEFAULT_WINDOW_MESSAGES: 40,
      READ_MAX_WINDOW_MESSAGES: 400,
      SEARCH_DEFAULT_LIMIT: 15,
      SEARCH_MAX_LIMIT: 120,
    };
    const fromLimits = createToolTable({ limits: custom });
    expect(
      String(
        propsOf(getToolDefinition('olympus_list', fromLimits)!.inputSchema).limit!.description,
      ),
    ).toContain('250');
    expect(
      String(
        propsOf(getToolDefinition('olympus_read', fromLimits)!.inputSchema).item_ids!.description,
      ),
    ).toContain('25');
    expect(
      String(
        propsOf(getToolDefinition('olympus_read', fromLimits)!.inputSchema).last_n!.description,
      ),
    ).toContain('400');
    expect(
      String(
        propsOf(getToolDefinition('olympus_search', fromLimits)!.inputSchema).limit!.description,
      ),
    ).toContain('120');

    const resolved = mergeLimitsOverrides({ LIST_MAX_LIMIT: 310, SEARCH_MAX_LIMIT: 140 });
    const fromEntries = createToolTable({ limits: resolved.entries });
    expect(
      String(
        propsOf(getToolDefinition('olympus_list', fromEntries)!.inputSchema).limit!.description,
      ),
    ).toContain('310');
    expect(
      String(
        propsOf(getToolDefinition('olympus_search', fromEntries)!.inputSchema).limit!.description,
      ),
    ).toContain('140');
    expect(() => createToolTable({ limits: [] })).toThrow();
  });

  test('lists all three registry source IDs in what the model receives, and says plainly when none', () => {
    const threeIds = ['demo-bookmarks', 'demo-chat', 'demo-mail'] as const;
    const registry = createConnectorRegistry(threeIds.map(makeDescriptor));
    const threeTools = createToolTable({
      limits: DEFAULT_LIMITS,
      registry,
      sourceIds: ['rogue-source'],
    } as unknown as ToolTableOptions);

    for (const desc of getSourceDescriptions(threeTools)) {
      for (const id of threeIds) expect(desc).toContain(id);
      expect(desc).not.toContain('rogue-source');
      expect(desc.toLowerCase()).not.toContain('no sources');
    }
    for (const emptyTools of [
      createToolTable({ limits: DEFAULT_LIMITS }),
      createToolTable({ limits: DEFAULT_LIMITS, registry: createConnectorRegistry([]) }),
    ]) {
      for (const desc of getSourceDescriptions(emptyTools)) {
        expect(desc.toLowerCase()).toContain('no sources registered');
        for (const id of threeIds) expect(desc).not.toContain(id);
      }
    }
  });

  test('matches every field of every frozen request type with flat olympus_manage and name-first order', () => {
    const tools = buildDefaultTable();
    const typesSf = parseTsFile('packages/memory-core/src/types.ts');
    const verbSf = parseTsFile('packages/memory-core/src/verb-types.ts');
    const apiSf = parseTsFile('packages/olympus/src/engine/api-types.ts');

    const itemFilter = extractTypeMembers(typesSf, 'ItemFilter');
    const listIn = extractTypeMembers(verbSf, 'ListInput');
    const readIn = extractTypeMembers(verbSf, 'ReadInput');
    const readSpan = extractTypeMembers(verbSf, 'ReadSpan');
    const searchIn = extractTypeMembers(verbSf, 'SearchInput');
    const answerIn = extractTypeMembers(verbSf, 'AnswerInput');
    const manageReq = extractTypeMembers(apiSf, 'ManageRequest');

    expect(itemFilter.all).toContain('from_me');
    expect(itemFilter.all).toContain('parent_item_id');
    expect(itemFilter.all).toContain('has_attachment');
    for (const verb of ['olympus_read', 'olympus_search', 'olympus_answer'] as const) {
      const f = propsOf(getToolDefinition(verb, tools)!.inputSchema).filter!;
      expect(sortedPropKeys(f)).toEqual([...itemFilter.all].sort());
    }

    const listSchema = getToolDefinition('olympus_list', tools)!.inputSchema;
    expect(sortedPropKeys(listSchema)).toEqual([...itemFilter.all, ...listIn.all].sort());
    expect(sortedReqKeys(listSchema)).toEqual([...itemFilter.required, ...listIn.required].sort());

    const readSchema = getToolDefinition('olympus_read', tools)!.inputSchema;
    expect(sortedPropKeys(readSchema)).toEqual([...readIn.all].sort());
    expect(sortedReqKeys(readSchema)).toEqual([...readIn.required].sort());
    expect(sortedPropKeys(propsOf(readSchema).span!)).toEqual([...readSpan.all].sort());
    expect(sortedReqKeys(propsOf(readSchema).span!)).toEqual([...readSpan.required].sort());

    const searchSchema = getToolDefinition('olympus_search', tools)!.inputSchema;
    expect(sortedPropKeys(searchSchema)).toEqual([...searchIn.all].sort());
    expect(sortedReqKeys(searchSchema)).toEqual([...searchIn.required].sort());

    const answerSchema = getToolDefinition('olympus_answer', tools)!.inputSchema;
    expect(sortedPropKeys(answerSchema)).toEqual([...answerIn.all].sort());
    expect(sortedReqKeys(answerSchema)).toEqual([...answerIn.required].sort());

    expect(manageReq.all).toContain('call_id');
    const manageSchema = getToolDefinition('olympus_manage', tools)!.inputSchema;
    expect(manageSchema.oneOf).toBeUndefined();
    expect(manageSchema.type).toBe('object');
    expect(manageSchema.additionalProperties).toBe(false);
    expect(sortedReqKeys(manageSchema)).toEqual(['action']);

    const expectedManageKeys = new Set<string>(['call_id']);
    for (const name of [
      'ManageStatusOp',
      'ManageDoctorOp',
      'ManageSetupOp',
      'ManagePrivacyOp',
      'ManagePeopleOp',
      'ManageModelsOp',
      'ManageUndoOp',
    ]) {
      for (const k of extractTypeMembers(apiSf, name).all) expectedManageKeys.add(k);
    }
    expect(sortedPropKeys(manageSchema)).toEqual([...expectedManageKeys].sort());

    // Amendment 15: every name field appears before its *_id counterpart in olympus_manage.
    const orderedKeys = propKeys(manageSchema);
    for (const [nameKey, idKey] of [
      ['folder', 'folder_id'],
      ['item', 'item_id'],
      ['target', 'target_id'],
      ['person', 'person_id'],
      ['other_person', 'other_person_id'],
    ] as const) {
      expect(orderedKeys.indexOf(nameKey)).toBeGreaterThan(-1);
      expect(orderedKeys.indexOf(nameKey)).toBeLessThan(orderedKeys.indexOf(idKey));
    }
    expect(propsOf(manageSchema).limit_name!.type).toBe('string');
    expect(propsOf(manageSchema).limit_name!.enum).toBeUndefined();
  });

  test('privacy levels accept 0, 10, and 30 only and reject 20', () => {
    const manageSchema = getToolDefinition('olympus_manage', buildDefaultTable())!.inputSchema;
    expect(
      validateSchema(manageSchema, {
        action: 'privacy',
        op: 'set_item_level',
        item: 'Northstar',
        level: 20,
      }).length,
    ).toBeGreaterThan(0);
    expect(
      validateSchema(manageSchema, {
        action: 'privacy',
        op: 'set_item_level',
        item_id: 'i1',
        level: 5,
      }).length,
    ).toBeGreaterThan(0);
    expect(propsOf(manageSchema).level!.enum).toEqual([LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_SECRET]);
    for (const level of [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_SECRET]) {
      expect(
        validateSchema(manageSchema, {
          action: 'privacy',
          op: 'set_item_level',
          item: 'Northstar',
          level,
        }),
      ).toEqual([]);
    }
  });

  test('does not enforce shipped defaults as schema ceilings across list, read, and search', () => {
    const tools = buildDefaultTable();
    const listS = getToolDefinition('olympus_list', tools)!.inputSchema;
    const readS = getToolDefinition('olympus_read', tools)!.inputSchema;
    const searchS = getToolDefinition('olympus_search', tools)!.inputSchema;
    const answerS = getToolDefinition('olympus_answer', tools)!.inputSchema;
    const manageS = getToolDefinition('olympus_manage', tools)!.inputSchema;

    expect(validateSchema(listS, { limit: DEFAULT_LIMITS.LIST_MAX_LIMIT + 1 })).toEqual([]);
    expect(validateSchema(readS, { last_n: DEFAULT_LIMITS.READ_MAX_WINDOW_MESSAGES + 1 })).toEqual(
      [],
    );
    expect(
      validateSchema(readS, {
        item_ids: Array.from({ length: DEFAULT_LIMITS.READ_MAX_ITEMS + 1 }, (_, i) => `id_${i}`),
      }),
    ).toEqual([]);
    expect(
      validateSchema(searchS, { query: 'notes', limit: DEFAULT_LIMITS.SEARCH_MAX_LIMIT + 1 }),
    ).toEqual([]);

    for (const [s, bad] of [
      [listS, { limit: 0 }],
      [readS, { last_n: 0 }],
      [searchS, { query: 'notes', limit: 0 }],
      [listS, { bogus: true }],
      [listS, { has_attachment: 'yes' }],
      [listS, { parent_item_id: 42 }],
      [searchS, {}],
      [answerS, {}],
      [manageS, {}],
      [manageS, { action: 'bogus' }],
      [manageS, { action: 'models', bogus_field: 1 }],
    ] as const) {
      expect(validateSchema(s, bad).length).toBeGreaterThan(0);
    }
  });

  test('accepts every M0 expected-first-calls example (name and ID targets) and Amendment 4/15 cases', () => {
    const tools = buildDefaultTable();
    const cases: readonly [OlympusToolName, Record<string, unknown>][] = [
      ['olympus_list', { source: 'bookmarks-demo', limit: 20 }],
      ['olympus_list', { source: 'bookmarks-demo' }],
      ['olympus_list', { source: 'bookmarks-demo', kind: 'count', group_by: 'folder' }],
      ['olympus_list', { source: 'bookmarks-demo', folder: 'Architecture' }],
      [
        'olympus_search',
        { query: 'distributed ledger notes', filter: { source: 'bookmarks-demo' } },
      ],
      ['olympus_list', { source: 'bookmarks-demo', author: 'marcus_dev' }],
      [
        'olympus_list',
        { conversation_query: 'Cedar Road Renovation', sort: 'newest_authored', limit: 30 },
      ],
      [
        'olympus_read',
        { filter: { conversation_query: 'Cedar Road Renovation' }, order: 'newest_first' },
      ],
      [
        'olympus_search',
        { query: 'copper risers', filter: { conversation_query: 'Cedar Road Renovation' } },
      ],
      [
        'olympus_answer',
        {
          question: 'copper risers in Cedar Road Renovation',
          filter: { conversation_query: 'Cedar Road Renovation' },
        },
      ],
      ['olympus_search', { query: 'closing friday', filter: { person: 'Nadia Okafor' } }],
      [
        'olympus_answer',
        { question: 'delivery schedule with Nadia', filter: { person: 'Nadia Okafor' } },
      ],
      [
        'olympus_answer',
        { question: 'skylight budget agreed with Tomasz', filter: { person: 'Tomasz' } },
      ],
      ['olympus_list', { person: 'Nadia Okafor', media_kind: 'audio' }],
      [
        'olympus_read',
        {
          filter: { conversation_query: 'Cedar Road Renovation', author: '+440000004821' },
          order: 'newest_first',
        },
      ],
      ['olympus_list', { person: 'Nadia Okafor' }],
      ['olympus_search', { query: 'garden wall', filter: { person: 'Samira' } }],
      ['olympus_list', { person: 'Haruto Sato', media_kind: 'document' }],
      [
        'olympus_search',
        { query: 'Camille Laurent', filter: { person: 'Camille Laurent', media_kind: 'document' } },
      ],
      ['olympus_list', { person: 'Camille Laurent', media_kind: 'document' }],
      [
        'olympus_list',
        {
          kind: 'count',
          author: 'Tomasz',
          date_field: 'authored_at',
          after: 1_735_689_600_000,
          before: 1_767_225_599_999,
        },
      ],
      ['olympus_read', { item_ids: ['item_doc_301'] }],
      ['olympus_answer', { question: 'Northstar late-fee terms', deep_read: true }],
      ['olympus_answer', { question: 'Cedar Road survey parcel reference' }],
      ['olympus_answer', { question: 'cedar_road_estimates grand total' }],
      ['olympus_answer', { question: 'kitchen_moodboard cabinet finish' }],
      ['olympus_search', { query: 'Foundation_Drawing_v3.dwg' }],
      ['olympus_search', { query: 'oak workbench', filter: { media_kind: 'image' } }],
      ['olympus_search', { query: 'storage', filter: { media_kind: 'email' } }],
      ['olympus_answer', { question: 'Meridian Freight tracking number' }],
      [
        'olympus_answer',
        {
          question: 'skylight decision',
          filter: { after: 1_735_689_600_000, before: 1_743_465_599_999 },
        },
      ],
      [
        'olympus_answer',
        { question: 'permit notes from Camille', filter: { person: 'Camille Laurent' } },
      ],
      ['olympus_answer', { question: 'notes referencing Reykjavik' }],
      [
        'olympus_answer',
        {
          question: 'email notes from Tomasz',
          filter: { source: 'mail-demo', media_kind: 'email', person: 'Tomasz' },
        },
      ],
      ['olympus_search', { query: 'brass hinges', sort: 'newest' }],
      ['olympus_read', { item_ids: ['item_s_1', 'item_s_2', 'item_s_3', 'item_s_4', 'item_s_5'] }],
      ['olympus_search', { query: 'Northstar clause 4' }],
      [
        'olympus_manage',
        { action: 'privacy', op: 'set_item_level', item_id: 'item_doc_301', level: LEVEL_PRIVATE },
      ],
      [
        'olympus_manage',
        { action: 'privacy', op: 'set_item_level', item: 'Northstar', level: LEVEL_PRIVATE },
      ],
      ['olympus_read', { conversation_id: 'conv_audit_20', last_n: 20 }],
      ['olympus_search', { query: 'wallet recovery seed' }],
      ['olympus_manage', { action: 'status', detail: 'full' }],
      ['olympus_manage', { action: 'doctor', fix: true }],
      ['olympus_manage', { action: 'setup', op: 'sync_now', source: 'mail-demo' }],
      ['olympus_manage', { action: 'setup', op: 'open_dashboard_link' }],
      [
        'olympus_manage',
        { action: 'setup', op: 'import_archive', archive_path: '/tmp/chat-export.zip' },
      ],
      [
        'olympus_manage',
        {
          action: 'privacy',
          op: 'set_rule',
          target_kind: 'person',
          target: 'Nadia Okafor',
          level: LEVEL_SECURE,
        },
      ],
      [
        'olympus_manage',
        {
          action: 'privacy',
          op: 'set_rule',
          target_kind: 'person',
          target_id: 'person_nadia',
          level: LEVEL_SECURE,
        },
      ],
      ['olympus_manage', { action: 'privacy', op: 'inspect_item', item: 'Northstar contract' }],
      ['olympus_manage', { action: 'privacy', op: 'inspect_item', item_id: 'item_northstar_1' }],
      [
        'olympus_manage',
        { action: 'people', op: 'merge', person: 'Tomasz Novak', other_person: 'Tomasz N.' },
      ],
      [
        'olympus_manage',
        { action: 'people', op: 'merge', person_id: 'p_1', other_person_id: 'p_2' },
      ],
      [
        'olympus_manage',
        {
          action: 'people',
          op: 'tag_about',
          person: 'Haruto Sato',
          target_kind: 'folder',
          target: 'Cedar Road',
        },
      ],
      [
        'olympus_manage',
        {
          action: 'people',
          op: 'tag_about',
          person_id: 'p_h',
          target_kind: 'folder',
          target_id: 'fld_c',
        },
      ],
      [
        'olympus_manage',
        {
          action: 'models',
          op: 'set_job_models',
          job: 'answer',
          model_short_names: ['demo-answer'],
        },
      ],
      ['olympus_manage', { action: 'models', op: 'show' }],
      ['olympus_manage', { action: 'undo', change_id: 'chg_001' }],
      [
        'olympus_manage',
        {
          action: 'setup',
          op: 'set_folder_sync_mode',
          folder: 'Cedar Road',
          sync_mode: 'names_only',
        },
      ],
      [
        'olympus_manage',
        { action: 'setup', op: 'set_folder_sync_mode', folder_id: 'fld_1', sync_mode: null },
      ],
      [
        'olympus_read',
        {
          filter: { conversation_query: 'Project Group', from_me: false, after: 1_735_689_600_000 },
          order: 'oldest_first',
          cursor: 'cur_2',
        },
      ],
      [
        'olympus_read',
        {
          span: { item_id: 'item_doc_301', start_char: 120, end_char: 480, widen: 'section' },
          send_to_owner: true,
        },
      ],
      [
        'olympus_list',
        {
          author: 'Nadia Okafor',
          media_kind: 'email',
          has_attachment: true,
          parent_item_id: 'item_mail_100',
        },
      ],
    ];
    for (const [toolName, args] of cases) {
      expect(validateSchema(getToolDefinition(toolName, tools)!.inputSchema, args)).toEqual([]);
    }
  });

  test('keeps descriptions clear (list/read-not-search, name-first manage) and prints 10-source size', () => {
    const tenIds = [
      'demo-chat',
      'demo-mail',
      'demo-drive',
      'demo-files',
      'demo-notes',
      'demo-clips',
      'demo-forum',
      'demo-docs',
      'demo-photos',
      'demo-voice',
    ];
    const tools = createToolTable({
      limits: DEFAULT_LIMITS,
      registry: createConnectorRegistry(tenIds.map(makeDescriptor)),
    });
    const listDesc = getToolDefinition('olympus_list', tools)!.description;
    const readDesc = getToolDefinition('olympus_read', tools)!.description;
    const searchDesc = getToolDefinition('olympus_search', tools)!.description;
    const answerDesc = getToolDefinition('olympus_answer', tools)!.description;
    const manageTool = getToolDefinition('olympus_manage', tools)!;
    const opDesc = String(propsOf(manageTool.inputSchema).op!.description ?? '');

    expect(listDesc.toLowerCase()).toContain('olympus_search');
    expect(readDesc.toLowerCase()).toContain('olympus_search');
    expect(searchDesc.toLowerCase()).toContain('never use olympus_search');
    for (const d of [listDesc, readDesc, searchDesc, answerDesc]) {
      expect(d).not.toContain('conversation_query');
      expect(d).not.toContain('parent_item_id');
      expect(d).not.toContain('total_matching');
      expect(d).not.toContain('attachment_count');
    }

    expect(manageTool.description.toLowerCase()).toContain("owner's tap");
    expect(manageTool.description.toLowerCase()).toContain('by name');
    expect(manageTool.description.toLowerCase()).toContain('candidates');
    expect(manageTool.description).not.toContain('limit_name');
    for (const frag of [
      'set_folder_sync_mode(folder, sync_mode)',
      'set_item_level(item, level)',
      'set_rule(target_kind, target, level)',
      'inspect_item(item)',
      'list_rules(target_kind?, target?, limit?, cursor?)',
      'merge(person, other_person)',
      'split(person, identity_id, display_name?)',
      'rename(person, display_name)',
      'not_the_same(person, other_person)',
      'tag_about(person, target_kind, target)',
      'set_job_models(job, model_short_names)',
      '*_id',
    ]) {
      expect(opDesc).toContain(frag);
    }
    expect(opDesc.toLowerCase()).toContain('candidates');

    const wire = tools.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }));
    const totalChars = JSON.stringify(wire).length;
    const breakdown = wire.map((t) => `${t.name}=${JSON.stringify(t).length}`).join(', ');
    console.log(`[L5t] 10-source tool table size: ${totalChars} chars (${breakdown})`);
    expect(totalChars).toBeGreaterThan(0);
  });

  test('wire payload with default limits matches Round 4 fixture byte for byte', () => {
    const tools = createToolTable({ limits: DEFAULT_LIMITS });
    const wire = tools.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }));
    const actual = JSON.stringify(wire);
    const fixturePath = resolve(dirname(fileURLToPath(import.meta.url)), 'tools-wire-round4.json');
    const expected = readFileSync(fixturePath, 'utf8').trimEnd();
    expect(actual).toBe(expected);
    expect(Buffer.compare(Buffer.from(actual, 'utf8'), Buffer.from(expected, 'utf8'))).toBe(0);
  });

  test('MANAGE_OP_FIELDS covers every action, op, payload field, and name-first targetPair', () => {
    const frozenActions = extractFrozenManageActions(
      parseTsFile('packages/olympus/src/engine/api-types.ts'),
    );
    expect(Object.keys(MANAGE_OP_FIELDS).sort()).toEqual(frozenActions.map((a) => a.action).sort());

    const assertSpec = (spec: ManageFieldSpec, frozenFields: ReadonlySet<string>) => {
      const allowedSet = new Set(spec.allowed);
      const reqSet = new Set(spec.required);
      expect(allowedSet.size).toBe(spec.allowed.length);
      expect(reqSet.size).toBe(spec.required.length);
      for (const f of spec.allowed) {
        expect(frozenFields.has(f)).toBe(true);
        expect(['action', 'op', 'call_id'].includes(f)).toBe(false);
      }
      for (const f of spec.required) expect(allowedSet.has(f)).toBe(true);
      for (const p of spec.targetPairs ?? []) {
        expect(allowedSet.has(p.name)).toBe(true);
        expect(allowedSet.has(p.id)).toBe(true);
        expect(reqSet.has(p.name)).toBe(false);
        expect(reqSet.has(p.id)).toBe(false);
        expect(spec.allowed.indexOf(p.name)).toBeLessThan(spec.allowed.indexOf(p.id));
      }
    };

    for (const frozen of frozenActions) {
      const spec: ManageActionSpec = MANAGE_OP_FIELDS[frozen.action as ManageAction];
      const fieldSet = new Set(frozen.payloadFields);
      if (frozen.ops === null) {
        expect(spec.requiresOp).toBe(false);
        if (!spec.requiresOp) {
          assertSpec(spec.fields, fieldSet);
          expect([...spec.fields.allowed].sort()).toEqual([...frozen.payloadFields].sort());
        }
      } else {
        expect(spec.requiresOp).toBe(true);
        if (spec.requiresOp) {
          expect(Object.keys(spec.ops).sort()).toEqual([...frozen.ops].sort());
          const covered = new Set<string>();
          for (const opSpec of Object.values(spec.ops) as ManageFieldSpec[]) {
            assertSpec(opSpec, fieldSet);
            for (const f of opSpec.allowed) covered.add(f);
          }
          expect([...covered].sort()).toEqual([...frozen.payloadFields].sort());
        }
      }
    }
  });

  test('MANAGE_OP_FIELDS validates name-or-id targetPairs and rejects both, missing, or extra fields', () => {
    const checkSpec = (spec: ManageFieldSpec, payload: Record<string, unknown>, skip: string[]) => {
      const allowed = new Set<string>(spec.allowed);
      for (const req of spec.required) {
        if (!(req in payload) || payload[req] === undefined) return `missing ${req}`;
      }
      for (const p of spec.targetPairs ?? []) {
        const hasName = payload[p.name] !== undefined;
        const hasId = payload[p.id] !== undefined;
        if (hasName && hasId) return `both ${p.name} and ${p.id}`;
        if (p.required && !hasName && !hasId) return `missing ${p.name}/${p.id}`;
      }
      for (const k of Object.keys(payload)) {
        if (!skip.includes(k) && !allowed.has(k)) return `disallowed ${k}`;
      }
      return null;
    };
    const checkOp = (payload: Record<string, unknown>): string | null => {
      const spec: ManageActionSpec = MANAGE_OP_FIELDS[payload.action as ManageAction];
      if (!spec.requiresOp) {
        return payload.op !== undefined
          ? 'takes no op'
          : checkSpec(spec.fields, payload, ['action', 'call_id']);
      }
      const ops = spec.ops as Readonly<Record<string, ManageFieldSpec | undefined>>;
      const opSpec = typeof payload.op === 'string' ? ops[payload.op] : undefined;
      return opSpec ? checkSpec(opSpec, payload, ['action', 'op', 'call_id']) : 'invalid op';
    };

    const validCalls: readonly Record<string, unknown>[] = [
      { action: 'status', detail: 'full' },
      { action: 'doctor', fix: true },
      { action: 'setup', op: 'sync_now', source: 'mail-demo' },
      {
        action: 'setup',
        op: 'set_folder_sync_mode',
        folder: 'Cedar Road',
        sync_mode: 'names_only',
      },
      { action: 'setup', op: 'set_folder_sync_mode', folder_id: 'fld_1', sync_mode: null },
      { action: 'privacy', op: 'set_item_level', item: 'Northstar', level: LEVEL_PRIVATE },
      { action: 'privacy', op: 'set_item_level', item_id: 'item_1', level: LEVEL_PRIVATE },
      {
        action: 'privacy',
        op: 'set_rule',
        target_kind: 'person',
        target: 'Nadia Okafor',
        level: LEVEL_SECURE,
      },
      { action: 'privacy', op: 'inspect_item', item: 'Northstar' },
      { action: 'privacy', op: 'list_rules' },
      { action: 'privacy', op: 'list_rules', target_kind: 'folder', target: 'Cedar Road' },
      { action: 'people', op: 'merge', person: 'Tomasz Novak', other_person: 'Tomasz N.' },
      { action: 'people', op: 'merge', person_id: 'p_1', other_person: 'Tomasz N.' },
      { action: 'people', op: 'split', person: 'Tomasz', identity_id: 'id_1', display_name: 'T' },
      { action: 'people', op: 'rename', person: 'Tomasz', display_name: 'Tomasz Novak' },
      { action: 'people', op: 'not_the_same', person: 'Alex A', other_person: 'Alex B' },
      {
        action: 'people',
        op: 'tag_about',
        person: 'Haruto Sato',
        target_kind: 'folder',
        target: 'Cedar Road',
      },
      { action: 'models', op: 'show' },
      { action: 'models', op: 'set_job_models', job: 'answer', model_short_names: ['demo-answer'] },
      { action: 'undo', change_id: 'chg_1' },
    ];
    const manageS = getToolDefinition('olympus_manage', buildDefaultTable())!.inputSchema;
    for (const call of validCalls) {
      expect(validateSchema(manageS, call)).toEqual([]);
      expect(checkOp(call)).toBeNull();
    }

    const invalidCalls: readonly Record<string, unknown>[] = [
      { action: 'models' },
      { action: 'models', op: 'unknown_op' },
      { action: 'models', op: 'show', job: 'answer' },
      { action: 'models', op: 'set_job_models', job: 'answer' },
      { action: 'setup', op: 'set_folder_sync_mode', sync_mode: 'names_only' },
      {
        action: 'setup',
        op: 'set_folder_sync_mode',
        folder: 'Cedar Road',
        folder_id: 'fld_1',
        sync_mode: 'names_only',
      },
      {
        action: 'privacy',
        op: 'set_item_level',
        item: 'Northstar',
        item_id: 'i1',
        level: LEVEL_SECURE,
      },
      { action: 'privacy', op: 'inspect_item' },
      {
        action: 'privacy',
        op: 'list_rules',
        target_kind: 'folder',
        target: 'Cedar Road',
        target_id: 'fld_1',
      },
      { action: 'people', op: 'merge', person: 'Tomasz Novak' },
      {
        action: 'people',
        op: 'merge',
        person: 'Tomasz',
        person_id: 'p_1',
        other_person: 'Tomasz N.',
      },
      {
        action: 'people',
        op: 'tag_about',
        person: 'Haruto',
        target_kind: 'folder',
        target: 'Cedar Road',
        target_id: 'fld_1',
      },
      { action: 'privacy', op: 'remove_rule' },
      { action: 'status', op: 'show' },
      { action: 'undo', fix: true },
    ];
    for (const call of invalidCalls) {
      expect(validateSchema(manageS, call)).toEqual([]);
      expect(checkOp(call)).not.toBeNull();
    }
  });
});
