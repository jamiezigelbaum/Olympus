// Rule 9 AST checks for L0 Amendment 8:
// - No product file outside memory-core/src/limits.ts may name DEFAULT_LIMITS (import,
//   re-export through another name, or property/bracket read). memory-core/src/index.ts
//   may re-export DEFAULT_LIMITS directly from ./limits.ts for tests, conformance, testkit,
//   and proving-ground.
// - No fallback: product code writing `?? DEFAULT_LIMITS` / `|| DEFAULT_LIMITS`, or any
//   deps/options/parameter type with `limits?:` (or `limits: Limits | undefined`), fails.

import ts from 'typescript';
import { lineOf, resolveImportRelativeToV2, staticStringValue } from './check-boundaries-ast.ts';

export interface DefaultLimitsHit {
  readonly line: number;
  readonly reason: string;
}

const NUMBER_OK_LINE_RE = /\/\/\s*number-ok:\s*\S/;

export function countNumberOkLines(rawLines: readonly string[]): number {
  let count = 0;
  for (const line of rawLines) {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith('*') && !trimmed.startsWith('/*') && NUMBER_OK_LINE_RE.test(line)) {
      count += 1;
    }
  }
  return count;
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function markDefaultLimitsNodes(
  expr: ts.Expression,
  aliases: ReadonlySet<string>,
  reported: Set<ts.Node>,
): boolean {
  const inner = unwrapExpr(expr);
  if (ts.isIdentifier(inner)) {
    if (inner.text === 'DEFAULT_LIMITS' || aliases.has(inner.text)) {
      reported.add(inner);
      return true;
    }
    return false;
  }
  if (ts.isPropertyAccessExpression(inner)) {
    if (inner.name.text === 'DEFAULT_LIMITS') {
      reported.add(inner);
      reported.add(inner.name);
      return true;
    }
    if (markDefaultLimitsNodes(inner.expression, aliases, reported)) {
      reported.add(inner);
      return true;
    }
    return false;
  }
  if (ts.isElementAccessExpression(inner)) {
    if (staticStringValue(inner.argumentExpression) === 'DEFAULT_LIMITS') {
      reported.add(inner);
      return true;
    }
    if (markDefaultLimitsNodes(inner.expression, aliases, reported)) {
      reported.add(inner);
      return true;
    }
    return false;
  }
  return false;
}

function propNameText(name: ts.PropertyName | ts.BindingName): string | null {
  if (ts.isIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  return null;
}

function isOptionalLimitsUnion(typeNode: ts.TypeNode | undefined): boolean {
  if (!typeNode) return false;
  let cur = typeNode;
  while (ts.isParenthesizedTypeNode(cur)) cur = cur.type;
  if (!ts.isUnionTypeNode(cur)) return false;
  let hasUndefined = false;
  let hasLimitsRef = false;
  for (const part of cur.types) {
    let p = part;
    while (ts.isParenthesizedTypeNode(p)) p = p.type;
    if (p.kind === ts.SyntaxKind.UndefinedKeyword || p.kind === ts.SyntaxKind.NullKeyword) {
      hasUndefined = true;
    } else if (
      ts.isTypeReferenceNode(p) &&
      ts.isIdentifier(p.typeName) &&
      p.typeName.text === 'Limits'
    ) {
      hasLimitsRef = true;
    }
  }
  return hasUndefined && hasLimitsRef;
}

export function findDefaultLimitsViolations(
  sf: ts.SourceFile,
  rel: string,
  rootDir: string,
): readonly DefaultLimitsHit[] {
  const hits: DefaultLimitsHit[] = [];
  const aliases = new Set<string>();
  const reported = new Set<ts.Node>();
  const inCoreIndex = rel === 'packages/memory-core/src/index.ts';

  const collectImports = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === 'DEFAULT_LIMITS') {
      aliases.add(node.name.text);
      reported.add(node.name);
      if (node.propertyName) reported.add(node.propertyName);
      hits.push({
        line: lineOf(sf, node.getStart(sf)),
        reason:
          'imports DEFAULT_LIMITS outside memory-core/src/limits.ts (receive limits via deps or ConnectorContext)',
      });
    }
    ts.forEachChild(node, collectImports);
  };
  collectImports(sf);

  const visit = (node: ts.Node): void => {
    const line = lineOf(sf, node.getStart(sf));
    if (ts.isExportDeclaration(node)) {
      const specText =
        node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
          ? node.moduleSpecifier.text
          : null;
      const resolved = specText ? resolveImportRelativeToV2(rootDir, rel, specText) : null;
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          const exportedFrom = (el.propertyName ?? el.name).text;
          if (exportedFrom !== 'DEFAULT_LIMITS' && !aliases.has(exportedFrom)) continue;
          reported.add(el.name);
          if (el.propertyName) reported.add(el.propertyName);
          const allowedReExport =
            inCoreIndex &&
            exportedFrom === 'DEFAULT_LIMITS' &&
            resolved === 'packages/memory-core/src/limits.ts' &&
            el.propertyName === undefined;
          if (!allowedReExport) {
            hits.push({
              line: lineOf(sf, el.getStart(sf)),
              reason: 're-exports DEFAULT_LIMITS outside memory-core/src/index.ts (or renames it)',
            });
          }
        }
      } else if (!node.isTypeOnly && !node.exportClause && specText && !inCoreIndex) {
        if (
          specText === '@olympus/memory-core' ||
          resolved === 'packages/memory-core/src/limits.ts' ||
          resolved === 'packages/memory-core/src/index.ts'
        ) {
          hits.push({
            line,
            reason: `re-exports DEFAULT_LIMITS via "export * from '${specText}'" outside memory-core/src/index.ts`,
          });
        }
      }
    } else if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
      markDefaultLimitsNodes(node.right, aliases, reported)
    ) {
      hits.push({
        line,
        reason: 'falls back to DEFAULT_LIMITS (limits must be required with no fallback)',
      });
    } else if (
      ts.isElementAccessExpression(node) &&
      !reported.has(node) &&
      staticStringValue(node.argumentExpression) === 'DEFAULT_LIMITS'
    ) {
      hits.push({
        line,
        reason:
          'reads DEFAULT_LIMITS outside memory-core/src/limits.ts (receive limits via deps or ConnectorContext)',
      });
    } else if (ts.isIdentifier(node) && node.text === 'DEFAULT_LIMITS' && !reported.has(node)) {
      hits.push({
        line,
        reason:
          'names DEFAULT_LIMITS outside memory-core/src/limits.ts (receive limits via deps or ConnectorContext)',
      });
    } else if (ts.isPropertySignature(node) || ts.isPropertyDeclaration(node)) {
      if (
        propNameText(node.name) === 'limits' &&
        (node.questionToken !== undefined || isOptionalLimitsUnion(node.type))
      ) {
        hits.push({
          line,
          reason:
            'optional "limits?:" field is disallowed in product code (limits must be required, never optional)',
        });
      }
    } else if (ts.isParameter(node)) {
      if (
        propNameText(node.name) === 'limits' &&
        (node.questionToken !== undefined ||
          node.initializer !== undefined ||
          isOptionalLimitsUnion(node.type))
      ) {
        hits.push({
          line,
          reason:
            'optional or defaulted "limits" parameter is disallowed in product code (limits must be required, never optional)',
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}
