import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import ts from 'typescript';
import type { createV1Reader } from '../src/read/index.ts';
import {
  openV1ReadOnly,
  prepareV1WorkDir,
  V1_READ_PAGE_SIZE,
  type V1ReadContext,
} from '../src/read/v1-sql.ts';
import auditSql from './reader-sql-audit-statements.json' with { type: 'json' };
import {
  prepareSqlVariants,
  prepareVerdictVariants,
  type VariantBuilders,
} from './reader-sql-variants.ts';
import schema from './v1-archive-schema.json' with { type: 'json' };

const sourceDir = new URL('../src/read/', import.meta.url);
const sqlIdent = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const taggedTables: Readonly<Record<string, { columns: readonly string[] }>> = schema.tables;

type AuditDb = {
  query(sql: string): unknown;
  exec(sql: string): void;
  prepare(sql: string): { finalize(): void };
  close(): void;
};

type Statement = { sql: string; at: string };
const preparations = new Map<string, Statement>();

function record(sql: string) {
  if (preparations.has(sql)) return;
  const stack = new Error().stack ?? '';
  const frames = [...stack.matchAll(/\b(v1-[\w-]+\.ts):(\d+):\d+/g)];
  const owner = frames.find(([, file]) => file !== 'v1-sql.ts') ?? frames[0];
  const at = owner
    ? `${owner[1]}:${Number(owner[2]) - (owner[1] === 'v1-sql.ts' ? 1 : 0)}`
    : 'src/read';
  preparations.set(sql, { sql, at });
}

export function auditV1Preparations<Db extends Pick<AuditDb, 'query' | 'exec'>>(db: Db): Db {
  const query = db.query.bind(db);
  const exec = db.exec.bind(db);
  db.query = ((sql: string) => {
    record(sql);
    return query(sql);
  }) as Db['query'];
  db.exec = ((sql: string) => {
    record(sql);
    return exec(sql);
  }) as Db['exec'];
  return db;
}

// A complete literal can sit behind a schema gate, so collect it without
// relying on the fixture reaching that gate. Every constructed statement must
// have a recorded preparation, or this inventory reports the uncovered origin.
function sqlFragments(node: ts.Expression): string[] {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isTemplateExpression(node))
    return [node.head.text, ...node.templateSpans.map(({ literal }) => literal.text)];
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
    return [...sqlFragments(node.left), ...sqlFragments(node.right)];
  return [];
}

function* sqlOrigins(): Generator<Statement & { fragments: string[]; constructed: boolean }> {
  for (const file of readdirSync(sourceDir).filter((name) => name.endsWith('.ts'))) {
    const source = ts.createSourceFile(
      file,
      readFileSync(new URL(file, sourceDir), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    function* visit(
      node: ts.Node,
    ): Generator<Statement & { fragments: string[]; constructed: boolean }> {
      if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
        const sql = ts.isTemplateExpression(node) ? node.head.text : node.text;
        if (
          /^(?:SELECT|PRAGMA|WITH|INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP)\s/i.test(
            sql.trimStart(),
          )
        ) {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
          let expression: ts.Expression = node;
          while (
            ts.isBinaryExpression(expression.parent) &&
            expression.parent.operatorToken.kind === ts.SyntaxKind.PlusToken
          )
            expression = expression.parent;
          const constructed =
            !ts.isStringLiteralLike(expression) || ts.isArrayLiteralExpression(expression.parent);
          yield {
            sql,
            at: `${file}:${line + 1}`,
            constructed,
            fragments: sqlFragments(expression),
          };
        }
      }
      const children: ts.Node[] = [];
      node.forEachChild((child) => {
        children.push(child);
      });
      for (const child of children) yield* visit(child);
    }
    yield* visit(source);
  }
}

function matchesOrigin(sql: string, [first, ...rest]: string[]): boolean {
  if (!first || !sql.startsWith(first)) return false;
  let start = first.length;
  for (const fragment of rest) {
    const index = sql.indexOf(fragment, start);
    if (index < 0) return false;
    start = index + fragment.length;
  }
  return true;
}

export function runSchemaProbe(
  factory: typeof createV1Reader,
  openEmptyDatabase: () => AuditDb,
  builders: VariantBuilders,
) {
  const args = JSON.parse(process.argv[2]!) as
    | { deps: Parameters<typeof factory>[0]; models: string[] }
    | { shard: number; shards: number };
  let readerError: string | undefined;
  const uncovered: string[] = [];
  if ('deps' in args) {
    const { deps, models } = args;
    try {
      for (const root of deps.v1Roots) {
        const reader = factory({ ...deps, v1Roots: [root] });
        for (const _ of reader
          .readDataRoot(root, {
            carryVectors: true,
            compatibleEmbeddingModels: new Set(models),
          })
          .pages()) {
          // Drain both streams. Preparation is observed before SQLite executes.
        }
      }
    } catch (error) {
      readerError = String(error);
    }
    for (const { constructed, fragments, ...statement } of sqlOrigins()) {
      if (!constructed) preparations.set(statement.sql, statement);
      else if (![...preparations.keys()].some((sql) => matchesOrigin(sql, fragments))) {
        uncovered.push(`${statement.at}: ${fragments.join('…')}`);
      }
    }
  }
  const db = openEmptyDatabase();
  try {
    for (const [table, { columns }] of Object.entries(taggedTables)) {
      db.exec(
        auditSql.createTable
          .replace('$table', () => sqlIdent(table))
          .replace('$columns', () => columns.map(sqlIdent).join(', ')),
      );
    }
    const failures: string[] = [];
    let prepared = 0;
    let failed = 0;
    const prepare = (sql: string, at: string) => {
      try {
        db.prepare(sql).finalize();
        prepared++;
      } catch (error) {
        failed++;
        if (failures.length < 5) failures.push(`${at}: ${String(error)}\n  ${sql}`);
      }
    };
    if ('deps' in args) {
      for (const { sql, at } of preparations.values()) prepare(sql, at);
      prepareSqlVariants(builders, V1_READ_PAGE_SIZE, prepare);
    } else {
      prepareVerdictVariants(
        builders,
        V1_READ_PAGE_SIZE,
        (sql) => prepare(sql, 'v1-verdicts.ts:queryVerdictOneRow'),
        args.shard,
        args.shards,
      );
    }
    if (failed > failures.length) failures.push(`${failed} statements failed to prepare`);
    console.log(JSON.stringify({ readerError, failures, prepared, uncovered }));
  } finally {
    db.close();
  }
}

function* sqliteFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sqliteFiles(path);
    else if (entry.isFile() && /\.(sqlite|db)$/.test(entry.name)) yield path;
  }
}

export function inspectArchiveSchema(root: string, workDir: string, v2DataDir: string) {
  const { places } = prepareV1WorkDir(workDir, [realpathSync(root)], v2DataDir);
  const ctx: V1ReadContext = { places, stagedStores: [], stagedSeen: new Set() };
  const differences = new Set<string>();
  let databases = 0;
  for (const path of sqliteFiles(root)) {
    const db = openV1ReadOnly(path, ctx);
    databases++;
    try {
      const tables = db.all<{ name: string }>(auditSql.tables);
      for (const { name } of tables) {
        const tagged = taggedTables[name];
        if (!tagged) differences.add(`${basename(path)}: unknown table ${name}`);
        else
          for (const column of db.all<{ name: string }>(auditSql.columns, name)) {
            if (!tagged.columns.includes(column.name)) differences.add(`${name}.${column.name}`);
          }
      }
    } finally {
      db.close();
    }
  }
  return { databases, differences: [...differences].sort() };
}
