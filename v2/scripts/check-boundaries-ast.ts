// TypeScript AST helpers for v2/scripts/check-boundaries.ts.
// Provides a single structural parser layer so multiline imports/re-exports, inline type imports,
// aliases, safe numeric-literal contexts, and env-var destructuring are verified accurately.

import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

export const BUILTIN_SQLITE_DRIVER_PACKAGES = new Set(['bun:sqlite', 'node:sqlite']);

export const SQL_DRIVER_PACKAGES = new Set([
  ...BUILTIN_SQLITE_DRIVER_PACKAGES,
  'better-sqlite3',
  'sqlite3',
  'pg',
  'postgres',
]);

const STORE_INTERNAL_MODULES = new Set([
  'packages/memory-core/src/store/driver.ts',
  'packages/memory-core/src/store/migrate.ts',
  'packages/memory-core/src/store/vectors.ts',
]);
const STORE_INTERNAL_SPEC_RE =
  /(?:^|\/)store\/(driver|migrate|vectors)(?:\.(?:ts|tsx|mts|cts|js|mjs|cjs))?$/;

export function matchedStoreInternalImport(
  rootDir: string,
  relFile: string,
  spec: string,
): string | null {
  const resolved = resolveImportRelativeToV2(rootDir, relFile, spec);
  if (resolved !== null) {
    const normalized = resolved.replace(/\.(?:tsx|mts|cts|js|mjs|cjs)$/, '.ts');
    const withExt = normalized.endsWith('.ts') ? normalized : `${normalized}.ts`;
    if (STORE_INTERNAL_MODULES.has(withExt)) {
      return withExt.slice('packages/memory-core/src/'.length);
    }
  }
  const match = STORE_INTERNAL_SPEC_RE.exec(spec);
  if (match) {
    return `store/${match[1]!}.ts`;
  }
  return null;
}

const STORE_FACTORY_SPEC_RE =
  /^@olympus\/memory-core\/(?:src\/)?store(?:\/index(?:\.(?:ts|tsx|mts|cts|js|mjs|cjs))?)?$/;

export function matchedStoreFactoryImport(rootDir: string, relFile: string, spec: string): boolean {
  if (STORE_FACTORY_SPEC_RE.test(spec)) return true;
  const resolved = resolveImportRelativeToV2(rootDir, relFile, spec);
  if (resolved !== null) {
    const normalized = resolved.replace(/\/+$/, '').replace(/\.(?:tsx|mts|cts|js|mjs|cjs)$/, '.ts');
    if (
      normalized === 'packages/memory-core/src/store' ||
      normalized === 'packages/memory-core/src/store/index' ||
      normalized === 'packages/memory-core/src/store/index.ts'
    ) {
      return true;
    }
  }
  return false;
}

export function isUnitTestFile(rel: string): boolean {
  return /(^|\/)test\//.test(rel) || /\.test\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(rel);
}

const SQL_MUTATING_RE =
  /^(?:WITH\s+(?:RECURSIVE\s+)?[a-z_][a-z0-9_]*\s+AS\s*\([\s\S]*\)\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b|INSERT\s+(?:OR\s+[A-Z]+\s+)?INTO\s+|REPLACE\s+INTO\s+|UPDATE\s+(?:OR\s+[A-Z]+\s+)?[a-z_"`\[][a-z0-9_."`\[\]]*\s+SET\s+|DELETE\s+FROM\s+|CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?(?:UNIQUE\s+|VIRTUAL\s+)?(?:TABLE|INDEX|VIEW|TRIGGER)\s+|ALTER\s+TABLE\s+|DROP\s+(?:TABLE|INDEX|VIEW|TRIGGER)\s+|ATTACH\s+(?:DATABASE\s+(?:'[^']*'|"[^"]*"|\S+)|(?:'[^']*'|"[^"]*"|\S+)\s+AS\s+[a-z_"`\[]))/i;
const SQL_PRAGMA_RE = /^PRAGMA\s+[a-z_][a-z0-9_]*/i;
const SQL_ALLOWED_READONLY_PRAGMA_RE = /^PRAGMA\s+query_only(?:\s*=\s*(?:ON|1|TRUE))?$/i;
const SQL_SELECT_RE =
  /^(?:SELECT\s+[\s\S]+?\s+FROM\s+|SELECT\s+\d+\s*$|WITH\s+(?:RECURSIVE\s+)?[a-z_][a-z0-9_]*\s+AS\s*\([\s\S]*\)\s*SELECT\b)/i;

const DEFAULT_LIMITS_FALLBACK_CAP = 75;
const UNIT_FACTORS = new Set([60, 100, 1_000, 1_024, 3_600, 86_400, 1_000_000]);
const SQL_LEVEL_VALUES = new Set([10, 20, 30]);
const SQL_FRAGMENT_RE =
  /(?:^\s*(?:SELECT|EXPLAIN|VACUUM|REINDEX|ANALYZE)\b|\bLIMIT\s+(?:\d+|\?)|\bOFFSET\s+(?:\d+|\?)|\b(?:WHERE|HAVING)\s+|\b(?:ORDER|GROUP)\s+BY\s+|\b(?:INNER|LEFT|RIGHT|CROSS)?\s*JOIN\s+|\bON\s+CONFLICT\b|\bCASE\s+WHEN\b|\b(?:NOT\s+)?EXISTS\s*\(\s*SELECT\b|\b(?:snippet|bm25|coalesce|substr|count)\s*\(|^\s*(?:AND|OR)\s+[a-z_][a-z0-9_.]*\s*(?:!=|<>|<=|>=|=|<|>|\bIN\b|\bIS\b|\bLIKE\b|\bBETWEEN\b))/i;
const SQL_CALL_METHODS = new Set(['prepare', 'exec', 'query']);

export const toPosix = (p: string): string => p.split(sep).join('/');

export function lineOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

export function parseSourceFile(rel: string, raw: string): ts.SourceFile {
  const kind = rel.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : rel.endsWith('.js') || rel.endsWith('.mjs') || rel.endsWith('.cjs')
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS;
  return ts.createSourceFile(rel, raw, ts.ScriptTarget.Latest, true, kind);
}

export interface ModuleEdge {
  readonly line: number;
  readonly kind: 'import' | 'export' | 'dynamic';
  readonly specifier: string | null;
  readonly isTypeOnly: boolean;
  readonly isDynamicUnresolved: boolean;
  readonly namedBindings: readonly {
    readonly imported: string;
    readonly local: string;
    readonly isTypeOnly: boolean;
  }[];
}

export function extractModuleEdges(sf: ts.SourceFile): ModuleEdge[] {
  const edges: ModuleEdge[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const named: { imported: string; local: string; isTypeOnly: boolean }[] = [];
      let isTypeOnly = Boolean(clause?.isTypeOnly);
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          named.push({
            imported: (el.propertyName ?? el.name).text,
            local: el.name.text,
            isTypeOnly: isTypeOnly || el.isTypeOnly,
          });
        }
        if (!clause.name && named.length > 0 && named.every((n) => n.isTypeOnly)) {
          isTypeOnly = true;
        }
      }
      edges.push({
        line: lineOf(sf, node.getStart(sf)),
        kind: 'import',
        specifier: node.moduleSpecifier.text,
        isTypeOnly,
        isDynamicUnresolved: false,
        namedBindings: named,
      });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const named: { imported: string; local: string; isTypeOnly: boolean }[] = [];
      let isTypeOnly = node.isTypeOnly;
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          named.push({
            imported: (el.propertyName ?? el.name).text,
            local: el.name.text,
            isTypeOnly: isTypeOnly || el.isTypeOnly,
          });
        }
        if (named.length > 0 && named.every((n) => n.isTypeOnly)) isTypeOnly = true;
      }
      edges.push({
        line: lineOf(sf, node.getStart(sf)),
        kind: 'export',
        specifier: node.moduleSpecifier.text,
        isTypeOnly,
        isDynamicUnresolved: false,
        namedBindings: named,
      });
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      edges.push({
        line: lineOf(sf, node.getStart(sf)),
        kind: 'import',
        specifier: node.moduleReference.expression.text,
        isTypeOnly: node.isTypeOnly,
        isDynamicUnresolved: false,
        namedBindings: [],
      });
    } else if (ts.isCallExpression(node)) {
      const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if ((isDynImport || isRequire) && node.arguments.length > 0) {
        const arg = node.arguments[0]!;
        if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
          edges.push({
            line: lineOf(sf, node.getStart(sf)),
            kind: 'dynamic',
            specifier: arg.text,
            isTypeOnly: false,
            isDynamicUnresolved: false,
            namedBindings: [],
          });
        } else {
          edges.push({
            line: lineOf(sf, node.getStart(sf)),
            kind: 'dynamic',
            specifier: null,
            isTypeOnly: false,
            isDynamicUnresolved: true,
            namedBindings: [],
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return edges;
}

export function resolveImportRelativeToV2(
  rootDir: string,
  relFile: string,
  spec: string,
): string | null {
  if (!spec.startsWith('.')) return null;
  return toPosix(relative(rootDir, resolve(dirname(join(rootDir, relFile)), spec)));
}

export function resolveExistingRelFile(
  rootDir: string,
  relFile: string,
  spec: string,
  knownFiles: ReadonlySet<string>,
): string | null {
  if (spec.startsWith('@olympus/')) {
    const rest = spec.slice('@olympus/'.length);
    const [pkg, ...sub] = rest.split('/');
    const base =
      sub.length > 0 ? `packages/${pkg}/${sub.join('/')}` : `packages/${pkg}/src/index.ts`;
    for (const c of [base, `${base}.ts`, `${base}/index.ts`]) {
      if (knownFiles.has(c)) return c;
    }
    return null;
  }
  const base = resolveImportRelativeToV2(rootDir, relFile, spec);
  if (base === null || base.startsWith('..')) return null;
  for (const c of [
    base,
    `${base}.ts`,
    `${base}.mts`,
    `${base}.js`,
    `${base}/index.ts`,
    `${base}/index.js`,
  ]) {
    if (knownFiles.has(c)) return c;
  }
  return null;
}

export function moduleReExportsStorage(
  startRel: string,
  rootDir: string,
  edgesByFile: ReadonlyMap<string, readonly ModuleEdge[]>,
  knownFiles: ReadonlySet<string>,
  visited = new Set<string>(),
): string | null {
  if (visited.has(startRel)) return null;
  visited.add(startRel);
  if (startRel.includes('/store/')) return startRel;
  const edges = edgesByFile.get(startRel);
  if (!edges) return null;
  for (const edge of edges) {
    if (edge.kind !== 'export' || edge.isTypeOnly || !edge.specifier) continue;
    if (SQL_DRIVER_PACKAGES.has(edge.specifier) || /(^|\/)store(\/|\.ts|$)/.test(edge.specifier)) {
      return edge.specifier;
    }
    const target = resolveExistingRelFile(rootDir, startRel, edge.specifier, knownFiles);
    if (target) {
      const hit = moduleReExportsStorage(target, rootDir, edgesByFile, knownFiles, visited);
      if (hit) return hit;
    }
  }
  return null;
}

export function inspectLimitsAuthority(sf: ts.SourceFile): { count: number | null; cap: number } {
  let count: number | null = null;
  let cap = DEFAULT_LIMITS_FALLBACK_CAP;
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (node.name.text === 'LIMITS_MAX_COUNT' && ts.isNumericLiteral(node.initializer)) {
        const parsed = Number(node.initializer.text.replace(/_/g, ''));
        if (Number.isInteger(parsed) && parsed > 0) cap = parsed;
      }
      if (node.name.text === 'DEFAULT_LIMITS') {
        let expr: ts.Expression = node.initializer;
        while (
          ts.isAsExpression(expr) ||
          ts.isSatisfiesExpression(expr) ||
          ts.isParenthesizedExpression(expr)
        ) {
          expr = expr.expression;
        }
        if (ts.isObjectLiteralExpression(expr)) {
          count = expr.properties.filter((p) => ts.isPropertyAssignment(p)).length;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { count, cap };
}

function isStatusExpr(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr)) return expr.text === 'status' || expr.text === 'statusCode';
  if (ts.isPropertyAccessExpression(expr)) {
    return expr.name.text === 'status' || expr.name.text === 'statusCode';
  }
  return false;
}

export function isSafeNumericLiteral(node: ts.NumericLiteral, value: number, rel: string): boolean {
  const parent = node.parent;
  if (!parent) return false;

  // 1. Index: arr[3]
  if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) {
    return true;
  }

  // 2. Radix or pad width: parseInt(s, 16), n.toString(16), s.padStart(4, '0'), s.padEnd(4, '0')
  if (ts.isCallExpression(parent)) {
    const callee = parent.expression;
    if (ts.isIdentifier(callee) && callee.text === 'parseInt' && parent.arguments[1] === node) {
      return true;
    }
    if (ts.isPropertyAccessExpression(callee)) {
      const m = callee.name.text;
      if (
        (m === 'toString' || m === 'padStart' || m === 'padEnd') &&
        parent.arguments[0] === node
      ) {
        return true;
      }
    }
  }

  // 3. Unit conversion factor (60, 100, 1000, 1024, 3600, 86400, 1000000) beside * or / where the OTHER operand is not a numeric literal
  if (UNIT_FACTORS.has(value) && ts.isBinaryExpression(parent)) {
    const op = parent.operatorToken.kind;
    const isMulDiv =
      op === ts.SyntaxKind.AsteriskToken ||
      op === ts.SyntaxKind.SlashToken ||
      op === ts.SyntaxKind.AsteriskEqualsToken ||
      op === ts.SyntaxKind.SlashEqualsToken;
    if (isMulDiv) {
      const other = parent.left === node ? parent.right : parent.left;
      if (!ts.isNumericLiteral(other)) return true;
    }
  }

  // 4. HTTP status (100..599) beside `status` / `statusCode`
  if (value >= 100 && value <= 599) {
    if (
      ts.isPropertyAssignment(parent) &&
      ts.isIdentifier(parent.name) &&
      (parent.name.text === 'status' || parent.name.text === 'statusCode') &&
      parent.initializer === node
    ) {
      return true;
    }
    if (ts.isBinaryExpression(parent)) {
      const other = parent.left === node ? parent.right : parent.left;
      if (isStatusExpr(other)) return true;
    }
    if (
      ts.isCaseClause(parent) &&
      parent.expression === node &&
      parent.parent &&
      ts.isCaseBlock(parent.parent) &&
      ts.isSwitchStatement(parent.parent.parent) &&
      isStatusExpr(parent.parent.parent.expression)
    ) {
      return true;
    }
  }

  // 5. Level constants in packages/memory-core/src/types.ts
  if (rel === 'packages/memory-core/src/types.ts') {
    let cur: ts.Node | undefined = parent;
    while (cur) {
      if (
        ts.isVariableDeclaration(cur) &&
        ts.isIdentifier(cur.name) &&
        cur.name.text.startsWith('LEVEL_')
      ) {
        return true;
      }
      if (
        ts.isTypeAliasDeclaration(cur) &&
        (cur.name.text === 'Level' || cur.name.text === 'ReadableLevel')
      ) {
        return true;
      }
      cur = cur.parent;
    }
  }

  return false;
}

export function isEnvRoot(node: ts.Node): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    (node.expression.text === 'process' || node.expression.text === 'Bun') &&
    node.name.text === 'env'
  );
}

export function isModuleSpecifierNode(node: ts.Node): boolean {
  const p = node.parent;
  if (!p) return false;
  if (ts.isImportDeclaration(p) && p.moduleSpecifier === node) return true;
  if (ts.isExportDeclaration(p) && p.moduleSpecifier === node) return true;
  if (ts.isExternalModuleReference(p) && p.expression === node) return true;
  return false;
}

export function staticStringValue(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

export function templateSqlText(node: ts.TemplateExpression): string {
  let out = node.head.text;
  for (const span of node.templateSpans) {
    out += `__expr__${span.literal.text}`;
  }
  return out;
}

function stripLeadingSqlComments(stmt: string): string {
  let s = stmt.trimStart();
  while (true) {
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n');
      s = nl === -1 ? '' : s.slice(nl + 1).trimStart();
    } else if (s.startsWith('/*')) {
      const end = s.indexOf('*/', 2);
      s = end === -1 ? '' : s.slice(end + 2).trimStart();
    } else {
      break;
    }
  }
  return s.trimEnd();
}

function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (next === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        if (next === '"') i += 1;
        else inDouble = false;
      }
      continue;
    }
    if (ch === '-' && next === '-') {
      inLineComment = true;
      i += 1;
    } else if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === ';') {
      const part = stripLeadingSqlComments(sql.slice(start, i));
      if (part.length > 0) out.push(part);
      start = i + 1;
    }
  }
  const tail = stripLeadingSqlComments(sql.slice(start));
  if (tail.length > 0) out.push(tail);
  return out;
}

export function findSqlViolation(text: string, allowReadOnly: boolean): string | null {
  for (const stmt of splitSqlStatements(text)) {
    if (SQL_MUTATING_RE.test(stmt)) {
      return allowReadOnly
        ? 'disallowed SQL statement in read-only SQLite exemption (only SELECT and PRAGMA query_only are allowed)'
        : 'SQL statement found outside memory-core/src/store/**';
    }
    if (SQL_PRAGMA_RE.test(stmt)) {
      if (allowReadOnly && SQL_ALLOWED_READONLY_PRAGMA_RE.test(stmt)) continue;
      return allowReadOnly
        ? 'disallowed PRAGMA in read-only SQLite exemption (only PRAGMA query_only is allowed)'
        : 'SQL statement found outside memory-core/src/store/**';
    }
    if (SQL_SELECT_RE.test(stmt)) {
      if (allowReadOnly) continue;
      return 'SQL statement found outside memory-core/src/store/**';
    }
  }
  return null;
}

export function matchedMethodReference(node: ts.Node, names: ReadonlySet<string>): string | null {
  if (ts.isPropertyAccessExpression(node) && names.has(node.name.text)) return node.name.text;
  if (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    names.has(node.expression.text)
  ) {
    return node.expression.text;
  }
  if (ts.isBindingElement(node)) {
    if (
      node.propertyName &&
      ts.isIdentifier(node.propertyName) &&
      names.has(node.propertyName.text)
    ) {
      return node.propertyName.text;
    }
    if (!node.propertyName && ts.isIdentifier(node.name) && names.has(node.name.text)) {
      return node.name.text;
    }
  }
  return null;
}

export interface SqlIntegerHit {
  readonly text: string;
  readonly value: number;
  readonly line: number;
}

type SqlStringNode = ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateExpression;

function isDirectSqlCallArg(node: SqlStringNode): boolean {
  const parent = node.parent;
  if (!parent || !ts.isCallExpression(parent) || parent.arguments[0] !== node) return false;
  return (
    ts.isPropertyAccessExpression(parent.expression) &&
    SQL_CALL_METHODS.has(parent.expression.name.text)
  );
}

function looksLikeSqlText(text: string): boolean {
  return findSqlViolation(text, false) !== null || SQL_FRAGMENT_RE.test(text);
}

interface DecodedSegment {
  readonly chars: readonly { readonly ch: string; readonly pos: number }[];
}

function decodeJsLiteralSegment(
  raw: string,
  startPos: number,
  isTemplate: boolean,
): DecodedSegment {
  const chars: { ch: string; pos: number }[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      const mapped =
        next === 'n'
          ? '\n'
          : next === 'r'
            ? '\r'
            : next === 't'
              ? '\t'
              : next === "'" || next === '"' || next === '`' || next === '\\'
                ? next
                : !isTemplate && next === '\n'
                  ? ''
                  : next;
      if (mapped.length > 0) chars.push({ ch: mapped, pos: startPos + i });
      i += 1;
      continue;
    }
    chars.push({ ch, pos: startPos + i });
  }
  return { chars };
}

function extractSqlSegments(sf: ts.SourceFile, node: SqlStringNode): readonly DecodedSegment[] {
  if (ts.isStringLiteral(node)) {
    const start = node.getStart(sf) + 1;
    return [decodeJsLiteralSegment(sf.text.slice(start, node.getEnd() - 1), start, false)];
  }
  if (ts.isNoSubstitutionTemplateLiteral(node)) {
    const start = node.getStart(sf) + 1;
    return [decodeJsLiteralSegment(sf.text.slice(start, node.getEnd() - 1), start, true)];
  }
  const out: DecodedSegment[] = [];
  const headStart = node.head.getStart(sf) + 1;
  out.push(
    decodeJsLiteralSegment(sf.text.slice(headStart, node.head.getEnd() - 2), headStart, true),
  );
  for (const span of node.templateSpans) {
    const litStart = span.literal.getStart(sf) + 1;
    const litEnd = ts.isTemplateTail(span.literal)
      ? span.literal.getEnd() - 1
      : span.literal.getEnd() - 2;
    out.push(decodeJsLiteralSegment(sf.text.slice(litStart, litEnd), litStart, true));
  }
  return out;
}

const isSqlIdentOrDot = (ch: string | undefined): boolean =>
  ch !== undefined && /[a-zA-Z0-9_.]/.test(ch);
const isSqlNumberPrefix = (ch: string | undefined): boolean =>
  ch !== undefined && /[a-zA-Z0-9_.$:?]/.test(ch);

export function findSqlIntegerViolations(
  sf: ts.SourceFile,
  node: SqlStringNode,
): readonly SqlIntegerHit[] {
  const combined =
    staticStringValue(node) ?? (ts.isTemplateExpression(node) ? templateSqlText(node) : '');
  if (!isDirectSqlCallArg(node) && !looksLikeSqlText(combined)) return [];

  const hits: SqlIntegerHit[] = [];
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (const seg of extractSqlSegments(sf, node)) {
    const { chars } = seg;
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i]!.ch;
      const next = chars[i + 1]?.ch;
      if (inLineComment) {
        if (ch === '\n') inLineComment = false;
        continue;
      }
      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          i += 1;
        }
        continue;
      }
      if (inSingle) {
        if (ch === "'") {
          if (next === "'") i += 1;
          else inSingle = false;
        }
        continue;
      }
      if (inDouble) {
        if (ch === '"') {
          if (next === '"') i += 1;
          else inDouble = false;
        }
        continue;
      }
      if (ch === '-' && next === '-') {
        inLineComment = true;
        i += 1;
        continue;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        i += 1;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        continue;
      }
      if (ch >= '0' && ch <= '9') {
        const startIdx = i;
        let digits = ch;
        while (i + 1 < chars.length && chars[i + 1]!.ch >= '0' && chars[i + 1]!.ch <= '9') {
          i += 1;
          digits += chars[i]!.ch;
        }
        const prevCh = chars[startIdx - 1]?.ch;
        const afterCh = chars[i + 1]?.ch;
        if (isSqlNumberPrefix(prevCh) || isSqlIdentOrDot(afterCh)) continue;
        const value = Number(digits);
        if (Number.isInteger(value) && value > 2 && !SQL_LEVEL_VALUES.has(value)) {
          hits.push({ text: digits, value, line: lineOf(sf, chars[startIdx]!.pos) });
        }
      }
    }
  }
  return hits;
}
