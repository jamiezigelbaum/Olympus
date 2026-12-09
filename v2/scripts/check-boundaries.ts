// Mechanical CI boundary checker (Plan section 4.3, rules 1-11, freeze review D/E/H/I, Amendment 27).
// Uses the TypeScript AST via check-boundaries-ast.ts as the single parsing layer for JS/TS files.
// Failure format: `rule N: path:line: reason`
// Usage:
//   bun scripts/check-boundaries.ts [--root <v2-dir>] [--asks <file>] [--checksums <file>]
//   bun scripts/check-boundaries.ts --self-test

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { checkConnectorFetchNode, checkImportEdges } from './boundaries/rule-imports.ts';
import {
  checkRule9AstNode,
  formatRule9NumberOkNote,
  prepareRule9File,
} from './boundaries/rule-limits-env.ts';
import {
  checkRule4AstNode,
  checkRule4Yaml,
  checkRule5AstNode,
  RULE_5_EXEMPT,
  checkRule6Lines,
  checkRule7AskText,
  checkRule7AstNode,
  collectAskStrings,
  collectModelAndProviderTokens,
  collectSourceIds,
} from './boundaries/rule-names-asks.ts';
import { createRule8Tracker } from './boundaries/rule-size.ts';
import {
  checkRule3AstNode,
  checkRule3StandaloneSql,
  prepareRule3File,
} from './boundaries/rule-storage-gate.ts';
import {
  CARRIED_RULE_DATA,
  isCheckerFile,
  isCodeFile,
  isSrcFile,
  isTestOrConformance,
  isTextScannedFile,
  packageOwnerOf,
  walkFiles,
  type Breach,
  type CheckOptions,
  type CheckReport,
  type ParsedCodeFile,
} from './boundaries/types.ts';
import {
  extractModuleEdges,
  isUnitTestFile,
  lineOf,
  parseSourceFile,
  staticStringValue,
  templateSqlText,
  toPosix,
  type ModuleEdge,
} from './check-boundaries-ast.ts';
import { checkChecksums } from './check-boundaries-checksums.ts';

export type { Breach, CheckOptions, CheckReport } from './boundaries/types.ts';

const OWNED_DIR_MODULE = 'packages/memory-core/src/owned-dir.ts';
const REMOVAL_ALLOWLIST_REL = 'scripts/removal-allowlist.json';
const REMOVAL_CALLS = new Set(['rm', 'rmSync', 'rmdir', 'rmdirSync', 'unlink', 'unlinkSync']);
// Bun's own file removal (`Bun.file(p).delete()`), named this way in the removal list.
const BUN_FILE_DELETE = 'Bun.file.delete';
const FS_MODULES = new Set(['node:fs', 'fs', 'node:fs/promises', 'fs/promises']);
const CP_MODULES = new Set(['node:child_process', 'child_process']);
const SPAWN_FILE_CALLS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync']);
const EXEC_SHELL_CALLS = new Set(['exec', 'execSync']);
const RM_BIN_RE = /(?:^|[/\\])rm(?:\.exe)?$/i;
const ENV_BIN_RE = /(?:^|[/\\])env$/i;
const SHELL_BIN_RE = /(?:^|[/\\])(?:sh|bash|zsh|dash|ash|ksh|fish|cmd|cmd\.exe|powershell|pwsh)$/i;
const SHELL_RM_CMD_RE = /(?:^|[;&|(\n`]|&&|\|\||\$\()\s*(?:\/[^\s'"]+\/)?rm(?=\s|$|[;&|)])/;

interface Rule11FileContext {
  readonly removalAliases: ReadonlyMap<string, string>;
  readonly spawnAliases: ReadonlyMap<string, string>;
  readonly bunDollarAliases: ReadonlySet<string>;
  readonly recursiveVars: ReadonlySet<string>;
}

function loadRemovalAllowlist(
  rootDir: string,
  add: (rule: number, path: string, line: number, reason: string) => void,
): ReadonlySet<string> {
  const allowPath = join(rootDir, REMOVAL_ALLOWLIST_REL);
  if (!existsSync(allowPath)) return new Set();
  const allowed = new Set<string>();
  try {
    const parsed = JSON.parse(readFileSync(allowPath, 'utf8')) as unknown;
    if (!Array.isArray(parsed)) {
      add(11, REMOVAL_ALLOWLIST_REL, 1, 'removal-allowlist.json must be a JSON array');
      return allowed;
    }
    for (const entry of parsed) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        typeof (entry as Record<string, unknown>).file !== 'string' ||
        typeof (entry as Record<string, unknown>).call !== 'string' ||
        typeof (entry as Record<string, unknown>).reason !== 'string'
      ) {
        add(
          11,
          REMOVAL_ALLOWLIST_REL,
          1,
          'removal-allowlist.json entry must have { file, call, reason }',
        );
        continue;
      }
      const { file, call, reason } = entry as { file: string; call: string; reason: string };
      if (
        !file.trim() ||
        !reason.trim() ||
        !(REMOVAL_CALLS.has(call) || call === BUN_FILE_DELETE)
      ) {
        add(
          11,
          REMOVAL_ALLOWLIST_REL,
          1,
          `invalid removal-allowlist.json entry for "${file}" (${call})`,
        );
        continue;
      }
      allowed.add(`${file}\0${call}`);
    }
  } catch {
    add(11, REMOVAL_ALLOWLIST_REL, 1, 'removal-allowlist.json is not valid JSON');
  }
  return allowed;
}

function objectHasRecursive(expr: ts.Expression, recursiveVars: ReadonlySet<string>): boolean {
  let cur: ts.Expression = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  if (ts.isIdentifier(cur)) return recursiveVars.has(cur.text);
  if (!ts.isObjectLiteralExpression(cur)) return false;
  for (const prop of cur.properties) {
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'recursive') return true;
    if (ts.isPropertyAssignment(prop)) {
      const name = ts.isIdentifier(prop.name)
        ? prop.name.text
        : ts.isStringLiteral(prop.name) || ts.isNoSubstitutionTemplateLiteral(prop.name)
          ? prop.name.text
          : ts.isComputedPropertyName(prop.name)
            ? staticStringValue(prop.name.expression)
            : null;
      if (name === 'recursive') return true;
    }
    if (ts.isSpreadAssignment(prop) && objectHasRecursive(prop.expression, recursiveVars)) {
      return true;
    }
  }
  return false;
}

function prepareRule11File(sf: ts.SourceFile, edges: readonly ModuleEdge[]): Rule11FileContext {
  const removalAliases = new Map<string, string>();
  const spawnAliases = new Map<string, string>();
  const bunDollarAliases = new Set<string>();
  const recursiveVars = new Set<string>();

  for (const edge of edges) {
    if (edge.kind !== 'import' || edge.isTypeOnly || !edge.specifier) continue;
    if (FS_MODULES.has(edge.specifier)) {
      for (const b of edge.namedBindings) {
        if (!b.isTypeOnly && REMOVAL_CALLS.has(b.imported)) {
          removalAliases.set(b.local, b.imported);
        }
      }
    } else if (CP_MODULES.has(edge.specifier)) {
      for (const b of edge.namedBindings) {
        if (
          !b.isTypeOnly &&
          (SPAWN_FILE_CALLS.has(b.imported) || EXEC_SHELL_CALLS.has(b.imported))
        ) {
          spawnAliases.set(b.local, b.imported);
        }
      }
    } else if (edge.specifier === 'bun') {
      for (const b of edge.namedBindings) {
        if (!b.isTypeOnly && b.imported === '$') bunDollarAliases.add(b.local);
      }
    }
  }

  const scan = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) {
        if (objectHasRecursive(node.initializer, recursiveVars)) {
          recursiveVars.add(node.name.text);
        }
        const init = node.initializer;
        if (ts.isPropertyAccessExpression(init) && REMOVAL_CALLS.has(init.name.text)) {
          removalAliases.set(node.name.text, init.name.text);
        }
      } else if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const prop =
            el.propertyName && ts.isIdentifier(el.propertyName)
              ? el.propertyName.text
              : el.name.text;
          if (REMOVAL_CALLS.has(prop)) removalAliases.set(el.name.text, prop);
        }
      }
    }
    ts.forEachChild(node, scan);
  };
  scan(sf);
  return { removalAliases, spawnAliases, bunDollarAliases, recursiveVars };
}

function extractCommandText(node: ts.Expression): string | null {
  const lit = staticStringValue(node);
  if (lit !== null) return lit;
  if (ts.isTemplateExpression(node)) return templateSqlText(node);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = extractCommandText(node.left) ?? '__expr__';
    const right = extractCommandText(node.right) ?? '__expr__';
    return `${left}${right}`;
  }
  return null;
}

function arrayCommandStartsRm(arr: ts.ArrayLiteralExpression): boolean {
  const parts = arr.elements.map((el) => (ts.isSpreadElement(el) ? null : extractCommandText(el)));
  const first = parts[0];
  if (!first) return false;
  if (RM_BIN_RE.test(first.trim())) return true;
  if (ENV_BIN_RE.test(first.trim())) {
    return parts.slice(1).some((p) => p !== null && RM_BIN_RE.test(p.trim()));
  }
  if (SHELL_BIN_RE.test(first.trim())) {
    return parts.slice(1).some((p) => p !== null && SHELL_RM_CMD_RE.test(p));
  }
  return false;
}

function resolveCallName(
  expr: ts.LeftHandSideExpression,
  known: ReadonlySet<string>,
  aliases: ReadonlyMap<string, string>,
): string | null {
  if (ts.isIdentifier(expr)) {
    if (known.has(expr.text)) return expr.text;
    return aliases.get(expr.text) ?? null;
  }
  if (ts.isPropertyAccessExpression(expr) && known.has(expr.name.text)) {
    return expr.name.text;
  }
  if (ts.isElementAccessExpression(expr)) {
    const key = staticStringValue(expr.argumentExpression);
    if (key && known.has(key)) return key;
  }
  return null;
}

function isBunFileCall(expr: ts.Expression): boolean {
  if (!ts.isCallExpression(expr)) return false;
  const callee = expr.expression;
  return (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === 'Bun' &&
    callee.name.text === 'file'
  );
}

// `Bun.file(p).delete()`, or `.delete()` on a name declared in this file as `Bun.file(p)`.
function isBunFileDelete(node: ts.CallExpression): boolean {
  const callee = node.expression;
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'delete') return false;
  let target: ts.Expression = callee.expression;
  while (ts.isParenthesizedExpression(target)) target = target.expression;
  if (isBunFileCall(target)) return true;
  if (!ts.isIdentifier(target)) return false;
  const name = target.text;
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === name &&
      n.initializer &&
      isBunFileCall(n.initializer)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node.getSourceFile());
  return found;
}

function checkRule11AstNode(
  node: ts.Node,
  rel: string,
  line: number,
  ctx: Rule11FileContext,
  allowlist: ReadonlySet<string>,
  add: (rule: number, path: string, line: number, reason: string) => void,
): void {
  if (ts.isCallExpression(node)) {
    if (isBunFileDelete(node)) {
      if (rel !== OWNED_DIR_MODULE && !allowlist.has(`${rel}\0${BUN_FILE_DELETE}`)) {
        add(
          11,
          rel,
          line,
          `calls Bun.file().delete() outside owned-dir.ts and ${REMOVAL_ALLOWLIST_REL}`,
        );
      }
      return;
    }
    const removalCall = resolveCallName(node.expression, REMOVAL_CALLS, ctx.removalAliases);
    if (removalCall) {
      const hasRecursive = node.arguments.some((arg) => objectHasRecursive(arg, ctx.recursiveVars));
      if (hasRecursive) {
        add(
          11,
          rel,
          line,
          `calls ${removalCall}() with recursive outside tests (use @olympus/memory-core/owned-dir; recursive removals cannot be listed)`,
        );
      } else if (rel === OWNED_DIR_MODULE) {
        if (removalCall === 'rm' || removalCall === 'rmSync') {
          add(11, rel, line, `owned-dir.ts must use unlink/rmdir, not ${removalCall}()`);
        }
      } else if (!allowlist.has(`${rel}\0${removalCall}`)) {
        add(
          11,
          rel,
          line,
          `calls ${removalCall}() outside owned-dir.ts and ${REMOVAL_ALLOWLIST_REL}`,
        );
      }
      return;
    }

    const spawnCall = resolveCallName(node.expression, SPAWN_FILE_CALLS, ctx.spawnAliases);
    if (spawnCall && node.arguments.length > 0) {
      const firstArg = node.arguments[0]!;
      const secondArg = node.arguments[1];
      let startsRm = false;
      if (ts.isArrayLiteralExpression(firstArg)) {
        startsRm = arrayCommandStartsRm(firstArg);
      } else {
        const cmd = extractCommandText(firstArg);
        if (cmd !== null) {
          const trimmed = cmd.trim();
          if (RM_BIN_RE.test(trimmed) || SHELL_RM_CMD_RE.test(cmd)) {
            startsRm = true;
          } else if (
            ENV_BIN_RE.test(trimmed) &&
            secondArg &&
            ts.isArrayLiteralExpression(secondArg)
          ) {
            startsRm = secondArg.elements.some((el) => {
              const s = ts.isSpreadElement(el) ? null : extractCommandText(el);
              return s !== null && RM_BIN_RE.test(s.trim());
            });
          } else if (
            SHELL_BIN_RE.test(trimmed) &&
            secondArg &&
            ts.isArrayLiteralExpression(secondArg)
          ) {
            startsRm = secondArg.elements.some((el) => {
              const s = ts.isSpreadElement(el) ? null : extractCommandText(el);
              return s !== null && SHELL_RM_CMD_RE.test(s);
            });
          }
        }
      }
      if (startsRm) {
        add(11, rel, line, `starts external "rm" program via ${spawnCall}() outside tests`);
      }
      return;
    }

    const execCall = resolveCallName(node.expression, EXEC_SHELL_CALLS, ctx.spawnAliases);
    if (execCall && node.arguments.length > 0) {
      const cmd = extractCommandText(node.arguments[0]!);
      if (cmd !== null && SHELL_RM_CMD_RE.test(cmd)) {
        add(11, rel, line, `starts external "rm" program via ${execCall}() outside tests`);
      }
    }
    return;
  }

  if (ts.isTaggedTemplateExpression(node)) {
    const tag = node.tag;
    const isBunDollar =
      (ts.isPropertyAccessExpression(tag) &&
        ts.isIdentifier(tag.expression) &&
        tag.expression.text === 'Bun' &&
        tag.name.text === '$') ||
      (ts.isIdentifier(tag) && ctx.bunDollarAliases.has(tag.text));
    if (isBunDollar) {
      const cmd = ts.isNoSubstitutionTemplateLiteral(node.template)
        ? node.template.text
        : templateSqlText(node.template);
      if (SHELL_RM_CMD_RE.test(cmd)) {
        add(11, rel, line, 'starts external "rm" program via shell template outside tests');
      }
    }
  }
}

export function runChecks(options: CheckOptions): CheckReport {
  const rootDir = resolve(options.rootDir);
  const breaches: Breach[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];
  const numberOkByPackage: Record<string, number> = {};
  const add = (rule: number, path: string, line: number, reason: string): void => {
    breaches.push({ rule, path, line, reason });
  };

  const allFiles = walkFiles(rootDir).map((abs) => ({ abs, rel: toPosix(relative(rootDir, abs)) }));
  const knownFiles = new Set(allFiles.map((f) => f.rel));
  const sourceIds = collectSourceIds(rootDir);
  const modelTokens = collectModelAndProviderTokens(rootDir);
  const askStrings = options.asksPath ? collectAskStrings(options.asksPath) : [];
  const asksAbs = options.asksPath ? resolve(options.asksPath) : null;
  if (!options.asksPath) {
    notes.push('rule 7: no --asks file provided (checked question-classifier patterns only)');
  }

  const parsedByFile = new Map<string, ParsedCodeFile>();
  const edgesByFile = new Map<string, readonly ModuleEdge[]>();
  for (const { abs, rel } of allFiles) {
    if (!isCodeFile(rel)) continue;
    const raw = readFileSync(abs, 'utf8');
    const sf = parseSourceFile(rel, raw);
    parsedByFile.set(rel, { raw, rawLines: raw.split('\n'), sf });
    edgesByFile.set(rel, extractModuleEdges(sf));
  }

  const rule8 = createRule8Tracker();
  const removalAllowlist = loadRemovalAllowlist(rootDir, add);

  for (const { abs, rel } of allFiles) {
    if (!isTextScannedFile(rel)) continue;
    const isCode = isCodeFile(rel);
    const parsed = isCode ? parsedByFile.get(rel)! : null;
    const raw = parsed ? parsed.raw : readFileSync(abs, 'utf8');
    const rawLines = parsed ? parsed.rawLines : raw.split('\n');
    const edges = isCode ? (edgesByFile.get(rel) ?? []) : [];
    const owner = packageOwnerOf(rel);

    checkRule3StandaloneSql(rel, add);

    if (isCode) {
      checkImportEdges({ rootDir, rel, owner, edges, edgesByFile, knownFiles, add });
    }

    if (isCode && parsed) {
      const { sf } = parsed;
      const isTestFile = isTestOrConformance(rel);
      const isChecker = isCheckerFile(rel);
      const isConnectorProd = Boolean(owner?.startsWith('connectors/')) && !isTestFile;
      const isCarried = CARRIED_RULE_DATA.has(rel);

      const rule3 = prepareRule3File({ rootDir, rel, edges, add });
      const rule9 = prepareRule9File({ rootDir, rel, owner, sf, rawLines, numberOkByPackage, add });

      const checkRule4 =
        sourceIds.length > 0 &&
        rel.startsWith('packages/') &&
        rel !== 'packages/memory-core/src/connectors/registry.ts';
      const checkRule5 =
        modelTokens.length > 0 &&
        !RULE_5_EXEMPT.has(rel) &&
        !rel.startsWith('packages/models/src/providers/') &&
        !rel.startsWith('packages/models/test/') &&
        !isChecker &&
        !isCarried;
      const checkRule7Ast = isSrcFile(rel) && !isChecker;
      const checkRule11 = !(isTestFile || isUnitTestFile(rel) || rel === 'testkit.ts');
      const rule11 = checkRule11 ? prepareRule11File(sf, edges) : null;

      const visit = (node: ts.Node): void => {
        const line = lineOf(sf, node.getStart(sf));
        if (isConnectorProd) checkConnectorFetchNode(node, rel, line, add);
        checkRule3AstNode(node, rel, line, rule3, add);
        if (checkRule4) checkRule4AstNode(node, rel, line, sourceIds, add);
        if (checkRule5) checkRule5AstNode(node, rel, line, modelTokens, add);
        if (checkRule7Ast) checkRule7AstNode(node, rel, line, add);
        if (!isCarried) {
          checkRule9AstNode({
            node,
            sf,
            rel,
            line,
            rawLines,
            inStore: rule3.inStore,
            flags: rule9,
            add,
          });
        }
        if (rule11) checkRule11AstNode(node, rel, line, rule11, removalAllowlist, add);
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    checkRule4Yaml(rel, rawLines, sourceIds, add);
    checkRule6Lines(rel, rawLines, add);
    if (isCode) checkRule7AskText(rel, abs, raw, rawLines, askStrings, asksAbs, add);
    rule8.checkFile(rel, raw, owner, warnings, add);
  }

  rule8.finalize(rootDir, add);
  notes.push(formatRule9NumberOkNote(numberOkByPackage));

  if (!options.checksumsPath) notes.push('rule 10: skipped (no --checksums file provided)');
  else checkChecksums(rootDir, options.checksumsPath, add);

  return { breaches, warnings, notes, numberOkByPackage };
}

function parseCliArgs(argv: readonly string[]): {
  selfTest: boolean;
  rootDir: string;
  asksPath?: string;
  checksumsPath?: string;
} {
  let selfTest = false;
  let rootDir = resolve(dirname(new URL(import.meta.url).pathname), '..');
  let asksPath: string | undefined;
  let checksumsPath: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--self-test') selfTest = true;
    else if (arg === '--root' && argv[i + 1]) rootDir = resolve(argv[++i]!);
    else if (arg === '--asks' && argv[i + 1]) asksPath = resolve(argv[++i]!);
    else if (arg === '--checksums' && argv[i + 1]) checksumsPath = resolve(argv[++i]!);
  }
  return { selfTest, rootDir, asksPath, checksumsPath };
}

const isMain =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);

if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.selfTest) {
    const { runBoundarySelfTest } = await import('./check-boundaries-selftest.ts');
    process.exit(runBoundarySelfTest(runChecks) ? 0 : 1);
  }
  const report = runChecks({
    rootDir: args.rootDir,
    asksPath: args.asksPath,
    checksumsPath: args.checksumsPath,
  });
  for (const note of report.notes) console.log(note);
  for (const warn of report.warnings) console.warn(warn);
  for (const b of report.breaches)
    console.error(`rule ${b.rule}: ${b.path}:${b.line}: ${b.reason}`);
  if (report.breaches.length > 0) {
    console.error(`check-boundaries failed with ${report.breaches.length} breach(es).`);
    process.exit(1);
  }
  console.log('check-boundaries passed (0 breaches).');
}
