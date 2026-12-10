// Rule 3 boundary checks: SQLite driver & SQL confinement, store internal module wall,
// elevated ReadScope minting wall, importSettledItem wall, and owner-rule write wall.

import ts from 'typescript';
import {
  BUILTIN_SQLITE_DRIVER_PACKAGES,
  SQL_DRIVER_PACKAGES,
  findSqlViolation,
  isModuleSpecifierNode,
  isUnitTestFile,
  matchedMethodReference,
  matchedStoreFactoryImport,
  matchedStoreInternalImport,
  staticStringValue,
  templateSqlText,
  type ModuleEdge,
} from '../check-boundaries-ast.ts';
import {
  COMPOSITION_ROOT,
  MIGRATOR_ENTRY,
  isCheckerFile,
  isTestOrConformance,
  type AddBreach,
} from './types.ts';

const IMPORT_SETTLED_METHODS = new Set(['importSettledItem', 'inspectImportedItems']);
// Amendment 57: a context for an account with no row yet is for a first sign-in only.
const PENDING_CONNECTOR_METHODS = new Set(['withPendingConnector']);
const OWNER_RULE_WRITE_METHODS = new Set([
  'upsertOwnerRule',
  'deleteOwnerRule',
  'undoOwnerRuleChange',
]);

export interface Rule3FileContext {
  readonly inStore: boolean;
  readonly inStoreTest: boolean;
  readonly isV1ArchiveWriter: boolean;
  readonly inReadOnlySqlExemption: boolean;
  readonly inCoreIndex: boolean;
  readonly isChecker: boolean;
  readonly allowElevatedScope: boolean;
  readonly allowImportSettled: boolean;
  readonly allowPendingConnector: boolean;
  readonly allowOwnerRuleWrite: boolean;
  readonly elevatedAliases: ReadonlySet<string>;
}

export function checkRule3StandaloneSql(rel: string, add: AddBreach): void {
  if (rel.endsWith('.sql') && !rel.startsWith('packages/memory-core/src/store/')) {
    add(3, rel, 1, 'standalone .sql file outside memory-core/src/store/**');
  }
}

export function prepareRule3File(params: {
  readonly rootDir: string;
  readonly rel: string;
  readonly edges: readonly ModuleEdge[];
  readonly add: AddBreach;
}): Rule3FileContext {
  const { rootDir, rel, edges, add } = params;
  const inStore = rel.startsWith('packages/memory-core/src/store/');
  const inStoreTest = rel.startsWith('packages/memory-core/test/store/');
  const inGate = rel.startsWith('packages/olympus/src/gate/');
  const inMigrator = rel.startsWith('tools/migrate-v1/');
  const inMigratorRead = rel.startsWith('tools/migrate-v1/src/read/');
  const isV1ArchiveWriter = rel === 'proving-ground/archive/v1-writer.ts';
  // The archive generator's own test opens the made-up v1 archive it wrote, read only, and never a
  // store database (Amendment 50). One file by its path; no directory is exempted.
  const isArchiveGeneratorTest = rel === 'proving-ground/archive/generate.test.ts';
  const inReadOnlySqlExemption =
    inMigratorRead ||
    isArchiveGeneratorTest ||
    rel.startsWith('proving-ground/grader/test/') ||
    rel.startsWith('proving-ground/m0/'); // remove when Milestone 0's code is removed
  const inContracts = rel.startsWith('packages/memory-core/src/contracts/');
  const inTypesDef = rel === 'packages/memory-core/src/types.ts';
  const inCoreIndex = rel === 'packages/memory-core/src/index.ts';
  const isTestFile = isTestOrConformance(rel);
  const isChecker = isCheckerFile(rel);

  const allowElevatedScope = inGate || inTypesDef || isTestFile;
  const allowImportSettled = inMigrator || inStore || inContracts || isTestFile;
  const allowPendingConnector =
    rel.startsWith('packages/olympus/src/sources/') ||
    rel.startsWith('packages/memory-core/src/queue/') ||
    inContracts ||
    isTestFile;
  const allowOwnerRuleWrite = inGate || inMigrator || inStore || inContracts || isTestFile;
  const allowStoreFactoryImport =
    rel === COMPOSITION_ROOT ||
    rel === MIGRATOR_ENTRY ||
    inStore ||
    isUnitTestFile(rel) ||
    isChecker;

  const elevatedAliases = new Set<string>(['createElevatedReadScope']);
  for (const edge of edges) {
    const allowedBuiltinSqliteDriver =
      (inReadOnlySqlExemption || isV1ArchiveWriter || inStoreTest) &&
      edge.kind !== 'export' &&
      edge.specifier !== null &&
      BUILTIN_SQLITE_DRIVER_PACKAGES.has(edge.specifier);
    if (
      !inStore &&
      edge.specifier &&
      SQL_DRIVER_PACKAGES.has(edge.specifier) &&
      !allowedBuiltinSqliteDriver
    ) {
      add(
        3,
        rel,
        edge.line,
        `imports SQL driver "${edge.specifier}" outside memory-core/src/store/**`,
      );
    }
    if (!inStore && !isChecker && edge.specifier) {
      const internalMod = matchedStoreInternalImport(rootDir, rel, edge.specifier);
      const allowedInternal =
        internalMod !== null &&
        (internalMod === 'store/driver.ts'
          ? inStoreTest && edge.kind !== 'export'
          : isUnitTestFile(rel));
      if (internalMod !== null && !allowedInternal) {
        add(
          3,
          rel,
          edge.line,
          `imports store internal "${internalMod}" outside memory-core/src/store/**`,
        );
      }
    }
    if (
      !allowStoreFactoryImport &&
      !edge.isTypeOnly &&
      edge.specifier &&
      matchedStoreFactoryImport(rootDir, rel, edge.specifier)
    ) {
      add(
        3,
        rel,
        edge.line,
        `value-imports store factory "${edge.specifier}" outside ${COMPOSITION_ROOT}`,
      );
    }
    if (!allowElevatedScope && !inCoreIndex) {
      for (const b of edge.namedBindings) {
        if (b.imported === 'createElevatedReadScope' && !b.isTypeOnly) {
          elevatedAliases.add(b.local);
          add(
            3,
            rel,
            edge.line,
            `${edge.kind === 'export' ? 're-exports' : 'imports'} createElevatedReadScope outside olympus/src/gate/**`,
          );
        }
      }
    }
  }

  return {
    inStore,
    inStoreTest,
    isV1ArchiveWriter,
    inReadOnlySqlExemption,
    inCoreIndex,
    isChecker,
    allowElevatedScope,
    allowImportSettled,
    allowPendingConnector,
    allowOwnerRuleWrite,
    elevatedAliases,
  };
}

export function checkRule3AstNode(
  node: ts.Node,
  rel: string,
  line: number,
  ctx: Rule3FileContext,
  add: AddBreach,
): void {
  if (
    !ctx.inStore &&
    !ctx.inStoreTest &&
    !ctx.isV1ArchiveWriter &&
    !ctx.isChecker &&
    !isModuleSpecifierNode(node)
  ) {
    const sqlText =
      staticStringValue(node) ?? (ts.isTemplateExpression(node) ? templateSqlText(node) : null);
    if (sqlText !== null) {
      const sqlViolation = findSqlViolation(sqlText, ctx.inReadOnlySqlExemption);
      if (sqlViolation) add(3, rel, line, sqlViolation);
    }
  }

  if (!ctx.allowElevatedScope && !ctx.inCoreIndex && !ctx.isChecker) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      ctx.elevatedAliases.has(node.expression.text)
    ) {
      add(3, rel, line, 'calls createElevatedReadScope (maxLevel > 0) outside olympus/src/gate/**');
    } else if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'createElevatedReadScope'
    ) {
      add(3, rel, line, 'accesses createElevatedReadScope outside olympus/src/gate/**');
    } else if (
      (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
      ts.isTypeReferenceNode(node.type) &&
      ts.isIdentifier(node.type.typeName) &&
      node.type.typeName.text === 'ReadScope'
    ) {
      add(3, rel, line, 'forges ReadScope via type assertion outside olympus/src/gate/**');
    }
  }

  if (
    !ctx.allowImportSettled &&
    !ctx.isChecker &&
    matchedMethodReference(node, IMPORT_SETTLED_METHODS)
  ) {
    add(3, rel, line, 'references a mover-only store method outside tools/migrate-v1/**');
  }

  if (
    !ctx.allowPendingConnector &&
    !ctx.isChecker &&
    matchedMethodReference(node, PENDING_CONNECTOR_METHODS)
  ) {
    add(
      3,
      rel,
      line,
      'references withPendingConnector outside olympus/src/sources/** and memory-core/src/queue/**',
    );
  }

  if (!ctx.allowOwnerRuleWrite && !ctx.isChecker) {
    const ruleWrite = matchedMethodReference(node, OWNER_RULE_WRITE_METHODS);
    if (ruleWrite)
      add(
        3,
        rel,
        line,
        `references ${ruleWrite} outside olympus/src/gate/** and tools/migrate-v1/**`,
      );
  }
}
