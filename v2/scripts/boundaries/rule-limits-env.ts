// Rule 9 boundary checks: limits.ts cap, DEFAULT_LIMITS confinement, bare integer literals (> 2),
// SQL integer literals in store/**, and process.env / Bun.env allowlist.

import ts from 'typescript';
import {
  findSqlIntegerViolations,
  inspectLimitsAuthority,
  isEnvRoot,
  isModuleSpecifierNode,
  isSafeNumericLiteral,
  lineOf,
  staticStringValue,
} from '../check-boundaries-ast.ts';
import { countNumberOkLines, findDefaultLimitsViolations } from '../check-boundaries-limits.ts';
import { isProductScope, isTestOrConformance, type AddBreach } from './types.ts';

const ALLOWED_ENV_VARS = new Set(['OLYMPUS_DATA_DIR', 'OLYMPUS_PORT']);
const NUMBER_OK_COMMENT_RE = /\/\/\s*number-ok:\s*\S/;

export interface Rule9FileFlags {
  readonly checkRule9Numbers: boolean;
  readonly checkRule9Env: boolean;
}

export function prepareRule9File(params: {
  readonly rootDir: string;
  readonly rel: string;
  readonly owner: string | null;
  readonly sf: ts.SourceFile;
  readonly rawLines: readonly string[];
  readonly numberOkByPackage: Record<string, number>;
  readonly add: AddBreach;
}): Rule9FileFlags {
  const { rootDir, rel, owner, sf, rawLines, numberOkByPackage, add } = params;

  if (rel === 'packages/memory-core/src/limits.ts') {
    const { count, cap } = inspectLimitsAuthority(sf);
    if (count === null || count === 0)
      add(9, rel, 1, 'DEFAULT_LIMITS object literal missing or empty in limits.ts');
    else if (count > cap)
      add(9, rel, 1, `DEFAULT_LIMITS has ${count} entries (exceeds cap of ${cap})`);
  }

  const checkRule9Numbers =
    isProductScope(rel) &&
    !isTestOrConformance(rel) &&
    rel !== 'packages/memory-core/src/limits.ts';
  if (checkRule9Numbers) {
    if (owner) {
      const okCount = countNumberOkLines(rawLines);
      if (okCount > 0) numberOkByPackage[owner] = (numberOkByPackage[owner] ?? 0) + okCount;
    }
    for (const hit of findDefaultLimitsViolations(sf, rel, rootDir))
      add(9, rel, hit.line, hit.reason);
  }

  return {
    checkRule9Numbers,
    // Amendment 23's checker line: a test may read the environment (to show a child inherits nothing).
    checkRule9Env: isProductScope(rel) && !/(^|\/)test\//.test(rel) && !/\.test\.ts$/.test(rel),
  };
}

export function checkRule9AstNode(params: {
  readonly node: ts.Node;
  readonly sf: ts.SourceFile;
  readonly rel: string;
  readonly line: number;
  readonly rawLines: readonly string[];
  readonly inStore: boolean;
  readonly flags: Rule9FileFlags;
  readonly add: AddBreach;
}): void {
  const { node, sf, rel, line, rawLines, inStore, flags, add } = params;

  if (flags.checkRule9Numbers && ts.isNumericLiteral(node)) {
    const value = Number(node.text.replace(/_/g, ''));
    if (Number.isInteger(value) && value > 2) {
      const rawLine = rawLines[line - 1] ?? '';
      if (!NUMBER_OK_COMMENT_RE.test(rawLine) && !isSafeNumericLiteral(node, value, rel)) {
        add(
          9,
          rel,
          line,
          `bare integer literal ${node.text} (> 2) outside limits.ts (move to limits.ts or justify with // number-ok: <reason>)`,
        );
      }
    }
  }
  if (
    flags.checkRule9Numbers &&
    inStore &&
    !isModuleSpecifierNode(node) &&
    (ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateExpression(node))
  ) {
    const endLineOk = NUMBER_OK_COMMENT_RE.test(rawLines[lineOf(sf, node.getEnd() - 1) - 1] ?? '');
    for (const hit of findSqlIntegerViolations(sf, node)) {
      if (!endLineOk && !NUMBER_OK_COMMENT_RE.test(rawLines[hit.line - 1] ?? '')) {
        add(
          9,
          rel,
          hit.line,
          `bare integer ${hit.text} (> 2) inside SQL string in store/** (bind from limits.ts, use level 10/20/30, or add // number-ok: <reason>)`,
        );
      }
    }
  }

  if (flags.checkRule9Env && isEnvRoot(node)) {
    const parent = node.parent;
    if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === node) {
      if (!ALLOWED_ENV_VARS.has(parent.name.text)) {
        add(
          9,
          rel,
          line,
          `reads disallowed env var "${parent.name.text}" (only OLYMPUS_DATA_DIR and OLYMPUS_PORT are allowed)`,
        );
      }
    } else if (parent && ts.isElementAccessExpression(parent) && parent.expression === node) {
      const key = staticStringValue(parent.argumentExpression);
      if (key === null || !ALLOWED_ENV_VARS.has(key)) {
        add(
          9,
          rel,
          line,
          'reads disallowed or dynamic env var via bracket access (only OLYMPUS_DATA_DIR and OLYMPUS_PORT are allowed)',
        );
      }
    } else if (parent && ts.isVariableDeclaration(parent) && parent.initializer === node) {
      if (ts.isObjectBindingPattern(parent.name)) {
        for (const el of parent.name.elements) {
          if (el.dotDotDotToken) {
            add(9, rel, line, 'rest-destructures process.env / Bun.env (disallowed)');
            continue;
          }
          const key = el.propertyName
            ? ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName)
              ? el.propertyName.text
              : null
            : ts.isIdentifier(el.name)
              ? el.name.text
              : null;
          if (key === null || !ALLOWED_ENV_VARS.has(key)) {
            add(
              9,
              rel,
              line,
              `destructures disallowed env var "${String(key)}" (only OLYMPUS_DATA_DIR and OLYMPUS_PORT are allowed)`,
            );
          }
        }
      } else {
        add(
          9,
          rel,
          line,
          'aliases process.env / Bun.env (only direct OLYMPUS_DATA_DIR and OLYMPUS_PORT reads are allowed)',
        );
      }
    } else {
      add(9, rel, line, 'passes or reads process.env / Bun.env without an allowed variable name');
    }
  }
}

export function formatRule9NumberOkNote(
  numberOkByPackage: Readonly<Record<string, number>>,
): string {
  const okEntries = Object.entries(numberOkByPackage).sort(([a], [b]) => a.localeCompare(b));
  return okEntries.length === 0
    ? 'rule 9 (number-ok): 0 lines across all packages'
    : `rule 9 (number-ok): ${okEntries.map(([k, v]) => `${k}=${v}`).join(', ')}`;
}
