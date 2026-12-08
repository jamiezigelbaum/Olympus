// Mechanical CI boundary checker (Plan section 4.3, rules 1-10, freeze review D/E/H/I).
// Uses the TypeScript AST via check-boundaries-ast.ts as the single parsing layer for JS/TS files.
// Failure format: `rule N: path:line: reason`
// Usage:
//   bun scripts/check-boundaries.ts [--root <v2-dir>] [--asks <file>] [--checksums <file>]
//   bun scripts/check-boundaries.ts --self-test

import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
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
  lineOf,
  parseSourceFile,
  toPosix,
  type ModuleEdge,
} from './check-boundaries-ast.ts';
import { checkChecksums } from './check-boundaries-checksums.ts';

export type { Breach, CheckOptions, CheckReport } from './boundaries/types.ts';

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
        !rel.startsWith('packages/models/src/providers/') &&
        !rel.startsWith('packages/models/test/') &&
        !isChecker &&
        !isCarried;
      const checkRule7Ast = isSrcFile(rel) && !isChecker;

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
