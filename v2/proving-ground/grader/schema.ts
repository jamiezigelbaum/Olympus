/**
 * Wall 1, Wall 5.2 & Step 6 (One decode, one loader, one handle writer): single
 * Ajv JSON Schema validator and the SOLE file in the grader that opens/reads/writes
 * files or calls `JSON.parse`. Every grader output is created with exclusive create
 * (`wx`) and written solely through its open handle; run inputs are opened once and
 * read through one handle.
 */
import { closeSync, openSync, readSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Ajv, type SchemaObject, type ValidateFunction } from 'ajv';
import ts from 'typescript';
import type { ItemFilter, MediaKind } from '../../packages/memory-core/src/types.ts';
import { ENGINE_V1_ROUTES } from '../../packages/olympus/src/engine/api-types.ts';
import type { AskSpec, CheckSpec, ToolName, TurnContext } from '../archive/asks.ts';
import type { RunConfig } from './run.ts';

const V2_DIR = resolve(dirname(new URL(import.meta.url).pathname), '../..');
const TYPE_FILES = [
  'packages/memory-core/src/types.ts',
  'packages/memory-core/src/verb-types.ts',
  'packages/memory-core/src/contracts/surface-client.ts',
  'packages/memory-core/src/contracts/model-provider.ts',
  'packages/memory-core/src/limits.ts',
  'packages/olympus/src/contracts.ts',
  'packages/olympus/src/engine/api-types.ts',
  'proving-ground/archive/asks.ts',
  'proving-ground/archive/world.ts',
  'proving-ground/grader/grade.ts',
  'proving-ground/grader/proxy.ts',
  'proving-ground/grader/record.ts',
  'proving-ground/grader/run.ts',
];
const decls = new Map<string, ts.InterfaceDeclaration | ts.TypeAliasDeclaration>();
const consts = new Map<string, ts.Expression>();

const READ_CHUNK_BYTES = 65536; // number-ok: handle read buffer size

function readBytesViaHandle(filePath: string): Buffer {
  const fd = openSync(filePath, 'r');
  try {
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
  } finally {
    closeSync(fd);
  }
}

export const readBytesFile = (filePath: string): Buffer => readBytesViaHandle(filePath);
export const readTextFile = (filePath: string): string =>
  readBytesViaHandle(filePath).toString('utf8');
export const parseJson = (raw: string): unknown => JSON.parse(raw);

const TYPE_FILE_SEED: Array<readonly [string, Buffer]> = [];
for (const rel of TYPE_FILES) {
  const full = resolve(V2_DIR, rel);
  const bytes = readBytesViaHandle(full);
  TYPE_FILE_SEED.push([full, bytes]);
  const sf = ts.createSourceFile(rel, bytes.toString('utf8'), ts.ScriptTarget.Latest, true);
  for (const st of sf.statements) {
    if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) decls.set(st.name.text, st);
    else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer) consts.set(d.name.text, d.initializer);
      }
    }
  }
}

const sStr: SchemaObject = { type: 'string', minLength: 1, pattern: '\\S' };
const anyStr: SchemaObject = { type: 'string' };
const bool: SchemaObject = { type: 'boolean' };
const num: SchemaObject = { type: 'number' };
const nonNegNum: SchemaObject = { type: 'number', minimum: 0 };
const posNum: SchemaObject = { type: 'number', exclusiveMinimum: 0 };
const int0: SchemaObject = { type: 'integer', minimum: 0 };
const int1: SchemaObject = { type: 'integer', minimum: 1 };
const sha256Str: SchemaObject = { type: 'string', pattern: '^[a-fA-F0-9]{64}$' };
const en = (values: readonly unknown[]): SchemaObject => ({ enum: values });
const arr = (items: SchemaObject, extra: SchemaObject = {}): SchemaObject => ({
  type: 'array',
  items,
  ...extra,
});
const uniqStr = (minItems = 0) => arr(sStr, { minItems, uniqueItems: true });
const obj = (
  properties: Record<string, SchemaObject>,
  req: readonly string[] = [],
  extra: SchemaObject = {},
): SchemaObject => ({
  type: 'object',
  properties,
  ...(req.length ? { required: req } : {}),
  additionalProperties: false,
  ...extra,
});
const wSet = (s: string) => new Set(s.split(' '));
const NON_EMPTY = wSet(
  'id query question language cursor call_id session_id turn_id item_id job_id instructions_hash ' +
    'approval_id approval_url source account_id conversation_id conversation_query folder person ' +
    'author parent_item_id display_name fact commit_sha generated_at promise how_checked detail ' +
    'test_file run_at name unit load measurement_point source_file path result_file kind ' +
    'engine_url token_file secure_token_file archive_dir output_dir models_file ' +
    'transcript_file rss_log ceilings_file p10_result target_evidence upstream_url token ' +
    'provider_item_id method run_id producer host target_id',
);
const POS_INTS = wSet(
  'limit last_n sample_size pid total pages threshold_lines named_limits_count fts vector merge ' +
    'rerank min_samples min_window_sec poll_max_attempts',
);
const NON_NEG_INTS = wSet(
  'start_char end_char total_chars count item_count attachment_count omitted_secure_count ' +
    'items_considered pending_extract_count pending_judge_count parked_failure_count batch ' +
    'unreadable_count partial_extract_count extracting judging embedding downloading_models ' +
    'pass fail not_graded kept_total open_total question_word_count target_item_length ' +
    'sample_count lines ceiling totalItems low mid secret tombstoned request_bytes ' +
    'response_chars distinct_secure_items_in_turn poll_interval_ms names_only_count ' +
    'distinct_call_count unanswered_count',
);
const UNIQUE_BY: Record<string, string> = {
  items: 'item_id',
  messages: 'item_id',
  hits: 'item_id',
  senders: 'item_id',
  conversations: 'conversation_id',
  folders: 'folder_id',
  counts: 'key',
  must_hold: 'id',
  targets: 'id',
};
const ASK_PARENTS = wSet('PracticeAsk AskSpec FollowUpSpec');

function evalConst(expr: ts.Expression): unknown {
  if (ts.isAsExpression(expr) || ts.isParenthesizedExpression(expr))
    return evalConst(expr.expression);
  if (ts.isStringLiteral(expr)) return expr.text;
  if (ts.isNumericLiteral(expr)) return Number(expr.text.replaceAll('_', ''));
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isArrayLiteralExpression(expr)) return expr.elements.map(evalConst);
  if (!ts.isObjectLiteralExpression(expr)) return undefined;
  return Object.fromEntries(
    expr.properties
      .filter(ts.isPropertyAssignment)
      .map((p) => [p.name.getText().replaceAll("'", ''), evalConst(p.initializer)]),
  );
}

function mergeObjs(list: readonly SchemaObject[]): SchemaObject {
  const props: Record<string, SchemaObject> = {};
  const req = new Set<string>();
  for (const s of list) {
    if (s.properties) Object.assign(props, s.properties);
    if (Array.isArray(s.required)) for (const r of s.required) req.add(r);
  }
  return obj(props, [...req]);
}

function refine(name: string, parent: string, s: SchemaObject): SchemaObject {
  if (name === 'sha256') return sha256Str;
  if (name === 'listen_port') return { type: 'integer', minimum: 1, maximum: 65535 }; // number-ok: TCP port range
  if (name === 'seed') return { type: 'integer' };
  if (name === 'ts_ms') return nonNegNum;
  if (name === 'rss_mb') return posNum;
  if (name === 'duration_sec') return nonNegNum;
  if (parent === 'ArchiveManifest' && name === 'perSource')
    return { type: 'object', additionalProperties: int0 };
  if (parent === 'AskGradeResult' && name === 'language')
    return { type: 'string', pattern: '^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$' };
  if (parent === 'MilestoneRecord' && name === 'protected_file_checksums')
    return { type: 'object', minProperties: 1, additionalProperties: sha256Str };
  if (parent === 'RssSlopeReport') {
    if (name === 'start_rss_mb' || name === 'end_rss_mb')
      return { anyOf: [posNum, { type: 'null' }] };
    if (name === 'slope_mb_per_hour') return { type: ['number', 'null'] };
  }
  if (parent === 'CheckSpec') {
    if (name === 'expected' && s.type === 'array') return uniqStr(0);
    if (name === 'expected_all') return uniqStr(1);
    if (name === 'item_facts')
      return {
        type: 'object',
        minProperties: 1,
        additionalProperties: { oneOf: [sStr, uniqStr(1)] },
      };
    if (name === 'buckets') return { type: 'object', minProperties: 1, additionalProperties: int0 };
    if (name === 'total') return int0;
  }
  if (s.type === 'string' && !s.enum && !s.const && !s.pattern) {
    if (NON_EMPTY.has(name) || (parent === 'ApprovalPromptRef' && name === 'summary')) return sStr;
  }
  if (s.type === 'number') {
    if (parent === 'ApprovalPromptRef' && name === 'expires_at') return posNum;
    if (POS_INTS.has(name)) return int1;
    if (NON_NEG_INTS.has(name)) return int0;
  }
  if (Array.isArray(s.type) && s.type.includes('null') && s.type.includes('number')) {
    if (POS_INTS.has(name)) return { anyOf: [int1, { type: 'null' }] };
    if (NON_NEG_INTS.has(name)) return { anyOf: [int0, { type: 'null' }] };
  }
  if (s.type === 'array') {
    if (name === 'checks' && ASK_PARENTS.has(parent)) return { ...s, minItems: 1 };
    if (name === 'results' && parent === 'MilestoneRecord') return { ...s, minItems: 1 };
    if (name === 'canaries' && parent === 'CanariesDoc')
      return { ...s, uniqueItems: true, uniqueBy: 'item_id,token' };
    if (UNIQUE_BY[name]) {
      const reqMin =
        name === 'must_hold' ||
        name === 'senders' ||
        (name === 'targets' && parent === 'MilestoneRecord');
      return {
        ...s,
        ...(reqMin ? { minItems: 1 } : {}),
        uniqueItems: true,
        uniqueBy: UNIQUE_BY[name],
      };
    }
    if (name === 'citations') return { ...s, uniqueItems: true };
    if (name === 'item_ids') return uniqStr(ASK_PARENTS.has(parent) ? 1 : 0);
  }
  if (name === 'packages' && parent === 'MilestoneRecord') return { ...s, minProperties: 1 };
  return name === 'named_limits_count' ? int1 : s;
}

type Env = ReadonlyMap<string, SchemaObject>;

function keyList(node: ts.TypeNode): string[] {
  if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) return [node.literal.text];
  if (ts.isUnionTypeNode(node)) return node.types.flatMap(keyList);
  if (ts.isTypeReferenceNode(node)) {
    const d = decls.get(node.typeName.getText());
    if (d && ts.isTypeAliasDeclaration(d)) return keyList(d.type);
  }
  return [];
}

function membersToObj(
  members: ts.NodeArray<ts.TypeElement>,
  parent: string,
  env: Env,
): SchemaObject {
  const properties: Record<string, SchemaObject> = {};
  const required: string[] = [];
  for (const m of members) {
    if (!ts.isPropertySignature(m) || !m.type) continue;
    const k = ts.isIdentifier(m.name) || ts.isStringLiteral(m.name) ? m.name.text : null;
    if (!k) continue;
    properties[k] = refine(k, parent, nodeToSchema(m.type, parent, env));
    if (!m.questionToken) required.push(k);
  }
  return obj(properties, required);
}

function nodeToSchema(node: ts.TypeNode, parent: string, env: Env): SchemaObject {
  if (ts.isParenthesizedTypeNode(node)) return nodeToSchema(node.type, parent, env);
  if (node.kind === ts.SyntaxKind.StringKeyword) return anyStr;
  if (node.kind === ts.SyntaxKind.NumberKeyword) return num;
  if (node.kind === ts.SyntaxKind.BooleanKeyword) return bool;
  if (node.kind === ts.SyntaxKind.UnknownKeyword || node.kind === ts.SyntaxKind.AnyKeyword)
    return {};
  if (ts.isLiteralTypeNode(node)) {
    const l = node.literal;
    if (l.kind === ts.SyntaxKind.NullKeyword) return { type: 'null' };
    if (l.kind === ts.SyntaxKind.TrueKeyword) return { const: true };
    if (l.kind === ts.SyntaxKind.FalseKeyword) return { const: false };
    if (ts.isStringLiteral(l)) return { const: l.text };
    if (ts.isNumericLiteral(l)) return { const: Number(l.text) };
  }
  if (ts.isTemplateLiteralTypeNode(node)) {
    const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let pat = '^' + esc(node.head.text);
    for (const sp of node.templateSpans)
      pat +=
        (sp.type.kind === ts.SyntaxKind.NumberKeyword ? '[0-9]+' : '.*') + esc(sp.literal.text);
    return { type: 'string', pattern: pat + '$' };
  }
  const constVal = (name: string) => (consts.has(name) ? evalConst(consts.get(name)!) : undefined);
  if (ts.isArrayTypeNode(node)) return arr(nodeToSchema(node.elementType, parent, env));
  if (ts.isTypeOperatorNode(node)) {
    if (node.operator === ts.SyntaxKind.ReadonlyKeyword)
      return nodeToSchema(node.type, parent, env);
    if (node.operator === ts.SyntaxKind.KeyOfKeyword && ts.isTypeQueryNode(node.type)) {
      const o = constVal(node.type.exprName.getText());
      return o && typeof o === 'object' && !Array.isArray(o) ? en(Object.keys(o)) : sStr;
    }
  }
  if (ts.isTypeQueryNode(node)) {
    const ev = constVal(node.exprName.getText());
    return ev !== undefined ? { const: ev } : {};
  }
  if (ts.isIndexedAccessTypeNode(node)) {
    if (node.indexType.kind === ts.SyntaxKind.NumberKeyword) {
      const t = ts.isParenthesizedTypeNode(node.objectType)
        ? node.objectType.type
        : node.objectType;
      const ev = ts.isTypeQueryNode(t) ? constVal(t.exprName.getText()) : undefined;
      if (Array.isArray(ev)) return en(ev);
    }
    if (ts.isLiteralTypeNode(node.indexType) && ts.isStringLiteral(node.indexType.literal)) {
      const prop = node.indexType.literal.text;
      const base = nodeToSchema(node.objectType, parent, env);
      const branches = (base.oneOf ?? base.anyOf) as SchemaObject[] | undefined;
      if (branches) {
        const vals = branches
          .map((b) => (b.properties as Record<string, SchemaObject>)?.[prop]?.const)
          .filter((v) => v !== undefined);
        if (vals.length) return en(vals);
      }
      return (base.properties as Record<string, SchemaObject>)?.[prop] ?? {};
    }
  }
  if (ts.isTypeLiteralNode(node)) return membersToObj(node.members, parent, env);
  if (ts.isUnionTypeNode(node)) {
    const subs = node.types.map((t) => nodeToSchema(t, parent, env));
    if (subs.every((s) => 'const' in s)) return en(subs.map((s) => s.const));
    const rest = subs.filter((s) => s.type !== 'null');
    if (rest.length === 1 && subs.length === 2 && typeof rest[0]!.type === 'string') {
      if (Object.keys(rest[0]!).length === 1) return { type: [rest[0]!.type, 'null'] };
    }
    return { anyOf: subs };
  }
  if (ts.isIntersectionTypeNode(node)) {
    const subs = node.types.map((t) => nodeToSchema(t, parent, env));
    if (subs.some((s) => s.type === 'string') && subs.some((s) => s.type === 'object'))
      return anyStr;
    const uIdx = subs.findIndex((s) => Array.isArray(s.anyOf));
    if (uIdx >= 0) {
      const rest = subs.filter((_, i) => i !== uIdx);
      return { anyOf: (subs[uIdx]!.anyOf as SchemaObject[]).map((b) => mergeObjs([...rest, b])) };
    }
    return mergeObjs(subs);
  }
  if (ts.isImportTypeNode(node) && node.qualifier)
    return schemaFromType(node.qualifier.getText(), [], env);
  if (ts.isTypeReferenceNode(node)) {
    const name = node.typeName.getText();
    const rawArgs = node.typeArguments ?? [];
    if ((name === 'Omit' || name === 'Pick') && rawArgs.length === 2) {
      const base = nodeToSchema(rawArgs[0]!, parent, env);
      const keys = new Set(keyList(rawArgs[1]!));
      const keep = (k: string) => (name === 'Pick' ? keys.has(k) : !keys.has(k));
      const ents = Object.entries((base.properties ?? {}) as Record<string, SchemaObject>);
      return obj(
        Object.fromEntries(ents.filter(([k]) => keep(k))),
        ((base.required ?? []) as string[]).filter(keep),
      );
    }
    if (name === 'Partial' && rawArgs[0])
      return obj(
        (nodeToSchema(rawArgs[0], parent, env).properties ?? {}) as Record<string, SchemaObject>,
      );
    const args = rawArgs.map((a) => nodeToSchema(a, parent, env));
    if (name === 'Array' || name === 'ReadonlyArray') return arr(args[0] ?? {});
    if (name === 'Readonly' && args[0]) return args[0];
    if (name === 'Record')
      return args[1] && Object.keys(args[1]).length
        ? { type: 'object', additionalProperties: args[1] }
        : { type: 'object' };
    if (name === 'Uint8Array') return {};
    return env.get(name) ?? schemaFromType(name, args, env);
  }
  return {};
}

export function schemaFromType(
  name: string,
  args: readonly SchemaObject[] = [],
  parentEnv: Env = new Map(),
): SchemaObject {
  const decl = decls.get(name);
  if (!decl) return { type: 'object' };
  const env = new Map(parentEnv);
  decl.typeParameters?.forEach((tp, i) => {
    if (args[i]) env.set(tp.name.text, args[i]!);
  });
  if (ts.isTypeAliasDeclaration(decl)) {
    const out = nodeToSchema(decl.type, name, env);
    if (name === 'CheckSpec' && Array.isArray(out.anyOf)) {
      return {
        oneOf: (out.anyOf as SchemaObject[]).map((b) => {
          const k = (b.properties as Record<string, SchemaObject>)?.kind?.const;
          return k === 'ids_exact_sequence' || k === 'cites_items'
            ? { ...b, properties: { ...b.properties, expected: uniqStr(1) } }
            : b;
        }),
      };
    }
    return out;
  }
  const bases = (decl.heritageClauses ?? []).flatMap((h) =>
    h.types.map((t) => schemaFromType(t.expression.getText(), [], env)),
  );
  const built = mergeObjs([...bases, membersToObj(decl.members, name, env)]);
  if (name === 'CanaryEntry') {
    const props = built.properties as Record<string, SchemaObject>;
    const req = built.required as string[];
    return {
      oneOf: [
        obj({ ...props, level: { const: 10 }, level_name: { const: 'Secure' } }, req), // number-ok: Secure level 10
        obj({ ...props, level: { const: 30 }, level_name: { const: 'Secret' } }, req), // number-ok: Secret level 30
      ],
    };
  }
  return built;
}

export const TOOLS = schemaFromType('ToolName').enum as readonly ToolName[];
export const TURN_CONTEXTS = schemaFromType('TurnContext').enum as readonly TurnContext[];
export const TARGET_STATES = [
  'live',
  'superseded',
  'deleted',
  'ready',
  'pending',
  'failed',
  'skipped',
  'denied',
  'approval_required',
] as const;
export const FILTER_KEYS = Object.keys(
  schemaFromType('ItemFilter').properties ?? {},
) as readonly (keyof ItemFilter)[];
export const MEDIA_KINDS = schemaFromType('MediaKind').enum as readonly MediaKind[];
const runKeys = Object.keys(schemaFromType('RunConfig').properties ?? {}) as (keyof RunConfig)[];
const runNonInputPath = wSet('run_id engine_url output_dir poll_max_attempts poll_interval_ms');
export const RUN_INPUT_PATH_FIELDS = runKeys.filter((k) => !runNonInputPath.has(k));

export interface GraderOutputHandle {
  write(chunk: string): void;
  append(chunk: string): void;
  close(): void;
}

export function createGraderFile(filePath: string, content = ''): GraderOutputHandle {
  let fd: number | null;
  try {
    // Exclusive create with O_APPEND ('ax' = O_WRONLY | O_CREAT | O_EXCL | O_APPEND).
    fd = openSync(filePath, 'ax');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`grader_output_exists:${filePath}`);
    }
    throw err;
  }
  const write = (chunk: string) => {
    if (fd === null) throw new Error('grader_output_closed');
    if (!chunk.length) return;
    const buf = Buffer.from(chunk, 'utf8');
    let offset = 0;
    while (offset < buf.length) {
      const slice = offset === 0 ? buf : buf.subarray(offset);
      const written = writeSync(fd, slice);
      if (written <= 0) throw new Error('grader_output_short_write');
      offset += written;
    }
  };
  try {
    if (content) write(content);
  } catch (err) {
    closeSync(fd);
    fd = null;
    throw err;
  }
  return {
    write,
    append: write,
    close() {
      if (fd === null) return;
      const toClose = fd;
      fd = null;
      closeSync(toClose);
    },
  };
}

const SEAL_TOKEN: unique symbol = Symbol('SealedRunInputs');

export class SealedRunInputs {
  readonly [SEAL_TOKEN] = true;
  private readonly cache: ReadonlyMap<string, Buffer>;

  constructor(cache: ReadonlyMap<string, Buffer>, token: typeof SEAL_TOKEN) {
    if (token !== SEAL_TOKEN) throw new Error('sealed_run_inputs_requires_seal');
    this.cache = new Map(cache);
  }

  has(filePath: string): boolean {
    return this.cache.has(resolve(filePath));
  }

  readBytes(filePath: string): Buffer {
    const key = resolve(filePath);
    const bytes = this.cache.get(key);
    if (bytes === undefined) throw new Error(`run_inputs_sealed:${key}`);
    return bytes;
  }

  readText(filePath: string): string {
    return this.readBytes(filePath).toString('utf8');
  }

  loadDocument<T>(filePath: string, name: DocumentSchemaName): T {
    return parseDocumentBytes<T>(this.readBytes(filePath), name);
  }
}

export class RunInputs {
  private readonly cache = new Map<string, Buffer>();
  private sealed = false;

  constructor(seed: ReadonlyArray<readonly [string, Buffer]> = []) {
    for (const [filePath, bytes] of TYPE_FILE_SEED) this.cache.set(resolve(filePath), bytes);
    for (const [filePath, bytes] of seed) this.cache.set(resolve(filePath), bytes);
  }

  readBytes(filePath: string): Buffer {
    const key = resolve(filePath);
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    if (this.sealed) throw new Error(`run_inputs_sealed:${key}`);
    const bytes = readBytesViaHandle(key);
    this.cache.set(key, bytes);
    return bytes;
  }

  readText(filePath: string): string {
    return this.readBytes(filePath).toString('utf8');
  }

  loadDocument<T>(filePath: string, name: DocumentSchemaName): T {
    let bytes: Buffer;
    try {
      bytes = this.readBytes(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`document_missing:${name}:${filePath}`);
      }
      throw err;
    }
    return parseDocumentBytes<T>(bytes, name);
  }

  seal(): SealedRunInputs {
    this.sealed = true;
    return new SealedRunInputs(this.cache, SEAL_TOKEN);
  }
}

const asksListSchema = () => arr(schemaFromType('AskSpec'), { minItems: 1, uniqueBy: 'id' });
const txEntry = () => obj({ tool_calls: arr(en(TOOLS), { minItems: 1 }) }, ['tool_calls']);
function buildMilestoneRecordSchema(): SchemaObject {
  const baseAskRow = schemaFromType('AskGradeResult');
  const req = baseAskRow.required as string[];
  const askRowProps = {
    ...(baseAskRow.properties as Record<string, SchemaObject>),
    filters_passed: obj(Object.fromEntries(FILTER_KEYS.map((k) => [k, bool]))),
  };
  const heldOutProps = Object.fromEntries(
    Object.entries(askRowProps).filter(([k]) => !wSet('checks pages followup_evidence').has(k)),
  );
  const rawRecord = schemaFromType('MilestoneRecord');
  const asksProp = (rawRecord.properties as Record<string, SchemaObject>).asks!;
  const rowSchema = {
    oneOf: [
      obj({ ...heldOutProps, held_out: { const: true } }, req),
      obj({ ...askRowProps, held_out: { const: false } }, req),
    ],
  };
  return {
    ...rawRecord,
    properties: {
      ...rawRecord.properties,
      asks: {
        ...asksProp,
        properties: {
          ...asksProp.properties,
          results: arr(rowSchema, { minItems: 1, uniqueBy: 'id' }),
        },
      },
    },
  };
}

const ajv = new Ajv({ strict: true, allErrors: true, allowUnionTypes: true });
ajv.addKeyword({
  keyword: 'uniqueBy',
  type: 'array',
  schemaType: 'string',
  validate(keys: string, data: unknown[]) {
    for (const key of keys.split(',')) {
      const seen = new Set<unknown>();
      for (const item of data) {
        const val = (item as Record<string, unknown> | null)?.[key];
        if (val !== undefined) {
          if (seen.has(val)) return false;
          seen.add(val);
        }
      }
    }
    return true;
  },
});

const lazyCompile = (build: () => SchemaObject): ValidateFunction => {
  let compiled: ValidateFunction | null = null;
  const fn = ((data: unknown) => {
    if (!compiled) compiled = ajv.compile(build());
    const ok = compiled(data);
    fn.errors = compiled.errors;
    return ok;
  }) as ValidateFunction;
  return fn;
};
const compile = (s: SchemaObject): ValidateFunction => lazyCompile(() => s);
const typeValidator = (t: string): ValidateFunction => lazyCompile(() => schemaFromType(t));
const compileRoutes = (pairs: ReadonlyArray<readonly [string, string]>) =>
  Object.fromEntries(pairs.map(([r, t]) => [r, typeValidator(t)]));

export const validateAsksDoc = lazyCompile(() => ({
  oneOf: [asksListSchema(), obj({ schema_version: int1, asks: asksListSchema() }, ['asks'])],
}));
export const validateChecksList = lazyCompile(() =>
  arr(schemaFromType('CheckSpec'), { minItems: 1 }),
);
const txRow = () =>
  obj({ ask_id: sStr, tool_calls: arr(en(TOOLS), { minItems: 1 }) }, ['ask_id', 'tool_calls']);
export const validateTranscriptDoc = lazyCompile(() => ({
  oneOf: [
    arr(txRow(), { uniqueBy: 'ask_id' }),
    obj({ transcript: { type: 'object', additionalProperties: txEntry() } }, ['transcript']),
    { type: 'object', properties: { transcript: false }, additionalProperties: txEntry() },
  ],
}));
export const validateP10Doc = typeValidator('P10TestResult');
export const validateRecordDoc = lazyCompile(() => buildMilestoneRecordSchema());
export const validateApiErrorDoc = typeValidator('ApiErrorResponse');

const rssSampleArr = () =>
  arr(schemaFromType('RssSample'), { uniqueItems: true, uniqueBy: 'ts_ms' });
const receiptBase = { target_id: sStr, run_id: sStr, commit_sha: sStr, producer: sStr };
const receiptReq = ['target_id', 'run_id', 'commit_sha', 'producer', 'samples'] as const;

const DOCUMENT_VALIDATORS = {
  runConfig: typeValidator('RunConfig'),
  models: typeValidator('ModelsFileDoc'),
  asks: validateAsksDoc,
  transcript: validateTranscriptDoc,
  manifest: typeValidator('ArchiveManifest'),
  canaries: typeValidator('CanariesDoc'),
  rssLog: lazyCompile(rssSampleArr),
  ceilings: compile({ type: 'object', additionalProperties: int1 }),
  p10: validateP10Doc,
  targetEvidence: typeValidator('TargetEvidenceDoc'),
  externalNumericReceipt: compile(obj({ ...receiptBase, samples: arr(num) }, receiptReq)),
  externalRssReceipt: lazyCompile(() =>
    obj({ ...receiptBase, samples: rssSampleArr() }, receiptReq),
  ),
  targetsTable: lazyCompile(() =>
    arr(schemaFromType('TargetSpec'), { minItems: 1, uniqueBy: 'id' }),
  ),
  proxyLogLine: typeValidator('ProxyLogRecord'),
  record: validateRecordDoc,
} as const;

export type DocumentSchemaName = keyof typeof DOCUMENT_VALIDATORS;

export function parseDocumentBytes<T>(bytes: Buffer, name: DocumentSchemaName): T {
  const raw = bytes.toString('utf8').trim();
  const isJsonl = name === 'transcript' && !raw.startsWith('{') && !raw.startsWith('[');
  const parsed: unknown = isJsonl
    ? raw
        .split('\n')
        .filter((l) => l.trim())
        .map(parseJson)
    : parseJson(raw);
  assertSchema(DOCUMENT_VALIDATORS[name], parsed, `document_invalid:${name}`);
  if (name === 'asks') {
    const list = (
      Array.isArray(parsed) ? parsed : (parsed as { asks: AskSpec[] }).asks
    ) as AskSpec[];
    for (const ask of list) {
      if (ask.checks.some((c) => c.kind === 'first_tool'))
        throw new Error(`document_invalid:asks:first_tool_check_forbidden:${ask.id}`);
      if (ask.follow_up?.checks.some((c) => c.kind === 'first_tool'))
        throw new Error(`document_invalid:asks:first_tool_check_forbidden:${ask.id}.follow_up`);
    }
  }
  return parsed as T;
}

export function loadDocument<T>(filePath: string, name: DocumentSchemaName): T {
  let bytes: Buffer;
  try {
    bytes = readBytesViaHandle(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`document_missing:${name}:${filePath}`);
    }
    throw err;
  }
  return parseDocumentBytes<T>(bytes, name);
}

export function loadJsonLines<T>(filePath: string, name: DocumentSchemaName) {
  let text: string;
  try {
    text = readTextFile(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`document_missing:${name}:${filePath}`);
    }
    throw err;
  }
  const fn = DOCUMENT_VALIDATORS[name];
  const records: T[] = [];
  let unparseable = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = parseJson(line);
      if (fn(parsed)) records.push(parsed as T);
      else unparseable++;
    } catch {
      unparseable++;
    }
  }
  return { records, unparseable };
}

export const REQUEST_VALIDATORS: Readonly<Record<string, ValidateFunction>> = compileRoutes([
  [ENGINE_V1_ROUTES.verbList, 'VerbListRequest'],
  [ENGINE_V1_ROUTES.verbRead, 'VerbReadRequest'],
  [ENGINE_V1_ROUTES.verbSearch, 'VerbSearchRequest'],
  [ENGINE_V1_ROUTES.verbAnswer, 'VerbAnswerRequest'],
  [ENGINE_V1_ROUTES.manage, 'ManageRequest'],
]);
export const REPLY_VALIDATORS: Readonly<Record<string, ValidateFunction>> = compileRoutes([
  [ENGINE_V1_ROUTES.health, 'HealthResponse'],
  [ENGINE_V1_ROUTES.status, 'StatusResponse'],
  [ENGINE_V1_ROUTES.verbList, 'VerbListResponse'],
  [ENGINE_V1_ROUTES.verbRead, 'VerbReadResponse'],
  [ENGINE_V1_ROUTES.verbSearch, 'VerbSearchResponse'],
  [ENGINE_V1_ROUTES.verbAnswer, 'VerbAnswerResponse'],
  [ENGINE_V1_ROUTES.manage, 'ManageResponse'],
]);

export const checkSchema = (fn: ValidateFunction, data: unknown): string[] =>
  fn(data)
    ? []
    : (fn.errors ?? []).map((e) => {
        const extra =
          e.keyword === 'additionalProperties' &&
          typeof (e.params as { additionalProperty?: unknown } | undefined)?.additionalProperty ===
            'string'
            ? `:${(e.params as { additionalProperty: string }).additionalProperty}`
            : '';
        return `${e.instancePath || '/'}:${e.keyword}:${e.message ?? ''}${extra}`;
      });
export function assertSchema(fn: ValidateFunction, data: unknown, tag: string): void {
  const errs = checkSchema(fn, data);
  if (errs.length) throw new Error(`${tag}:${errs.join(';')}`);
}
export function checkChecksSemantics(checks: readonly CheckSpec[]): string | null {
  for (const c of checks) {
    if (c.kind === 'cites_items' && c.item_facts) {
      const exp = new Set(c.expected);
      for (const k of Object.keys(c.item_facts)) {
        if (!exp.has(k)) return `cites_items.item_facts.${k}`;
      }
    }
  }
  return null;
}
export const validateRequestByRoute = (route: string, body: unknown): string | null =>
  REQUEST_VALIDATORS[route]
    ? (checkSchema(REQUEST_VALIDATORS[route]!, body)[0] ?? null)
    : `unknown_route:${route}`;
export const validateReplyByRoute = (
  route: string,
  body: unknown,
  isError = false,
): string | null => {
  const fn = isError ? validateApiErrorDoc : REPLY_VALIDATORS[route];
  return fn ? (checkSchema(fn, body)[0] ?? null) : `unknown_route:${route}`;
};
