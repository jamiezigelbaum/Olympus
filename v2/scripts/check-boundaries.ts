// Mechanical CI boundary checker (Plan section 4.3, rules 1-10, freeze review D/E/H/I).
// Uses the TypeScript AST via check-boundaries-ast.ts as the single parsing layer for JS/TS files.
// Failure format: `rule N: path:line: reason`
// Usage:
//   bun scripts/check-boundaries.ts [--root <v2-dir>] [--asks <file>] [--checksums <file>]
//   bun scripts/check-boundaries.ts --self-test

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import {
  BUILTIN_SQLITE_DRIVER_PACKAGES,
  SQL_DRIVER_PACKAGES,
  extractModuleEdges,
  findSqlIntegerViolations,
  findSqlViolation,
  inspectLimitsAuthority,
  isEnvRoot,
  isModuleSpecifierNode,
  isSafeNumericLiteral,
  lineOf,
  matchedMethodReference,
  moduleReExportsStorage,
  parseSourceFile,
  resolveExistingRelFile,
  resolveImportRelativeToV2,
  staticStringValue,
  templateSqlText,
  toPosix,
  type ModuleEdge,
} from './check-boundaries-ast.ts';
import { countNumberOkLines, findDefaultLimitsViolations } from './check-boundaries-limits.ts';

export interface Breach {
  readonly rule: number;
  readonly path: string;
  readonly line: number;
  readonly reason: string;
}

export interface CheckReport {
  readonly breaches: readonly Breach[];
  readonly warnings: readonly string[];
  readonly notes: readonly string[];
  readonly numberOkByPackage: Readonly<Record<string, number>>;
}

export interface CheckOptions {
  readonly rootDir: string;
  readonly asksPath?: string;
  readonly checksumsPath?: string;
}

const SIDE_PACKAGES = new Set(['models', 'extract', 'lifecycle', 'dashboard', 'relay-bridge']);
const CORE_PACKAGES = new Set(['memory-core', 'olympus']);
const PACKAGE_CEILINGS: Readonly<Record<string, number>> = {
  'packages/memory-core': 10_000,
  'packages/olympus': 10_000,
  'packages/models': 3_000,
  'packages/extract': 2_500,
  'packages/lifecycle': 1_500,
  'packages/dashboard': 6_000,
  'packages/relay-bridge': 3_000,
  'tools/migrate-v1': 2_500,
  'proving-ground': 2_000,
};

const FILE_WARN_LINES = 400;
const FILE_FAIL_LINES = 800;
const CONNECTOR_NOTE_LINES = 300;
const CONNECTOR_FAIL_LINES = 600;

const RULE_6_EXEMPT = new Set([
  'tools/migrate-v1/src/read/v1-levels.ts',
  'proving-ground/archive/v1-names.ts',
]);

// Constructed dynamically so check-boundaries.ts itself holds zero banned tokens.
const BANNED_OLD_PATTERNS: readonly { readonly regex: RegExp; readonly label: string }[] = [
  { regex: new RegExp(`\\b${['pers', 'onal'].join('')}\\b`, 'i'), label: 'old lowest-level name' },
  { regex: new RegExp(`\\b${['clo', 'ud'].join('')}[ _-]?${['mod', 'el'].join('')}s?\\b`, 'i'), label: 'old private-model name' },
  { regex: new RegExp(`\\b${['clo', 'ud'].join('')}[ _-]?${['age', 'nt'].join('')}s?\\b`, 'i'), label: 'old private-agent name' },
  { regex: new RegExp(`\\b${['front', 'ier'].join('')}[ _-]${['clo', 'ud'].join('')}\\b`, 'i'), label: 'old frontier lane name' },
  { regex: /\bS[0-3]\b/, label: 'legacy S-code' },
];

const ALLOWED_ENV_VARS = new Set(['OLYMPUS_DATA_DIR', 'OLYMPUS_PORT']);
const IMPORT_SETTLED_METHODS = new Set(['importSettledItem']);
const OWNER_RULE_WRITE_METHODS = new Set(['upsertOwnerRule', 'deleteOwnerRule']);
const CLASSIFIER_NAMES = new Set([
  'classifyQuestion',
  'questionClassifier',
  'matchQuestionTemplate',
  'answerTemplate',
  'parseQuestionIntent',
]);
const QUESTION_PATTERN_RE = /\b(?:what|when|who|where|how\s+many|list\s+my|show\s+my|find\s+my)\b/i;
const NUMBER_OK_COMMENT_RE = /\/\/\s*number-ok:\s*\S/;

const isCodeFile = (rel: string): boolean => /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(rel);
const isTextScannedFile = (rel: string): boolean =>
  /\.(ts|tsx|mts|cts|js|mjs|cjs|sql|yaml|yml|md|json)$/.test(rel);
const isSrcFile = (rel: string): boolean => /(^|\/)src\//.test(rel) && isCodeFile(rel);
const isAuthoredCode = (rel: string): boolean =>
  isCodeFile(rel) && (isSrcFile(rel) || /(^|\/)conformance\//.test(rel) || rel.startsWith('scripts/'));
const isTestOrConformance = (rel: string): boolean =>
  /(^|\/)(test|conformance)\//.test(rel) || /\.test\.ts$/.test(rel);
const isProductScope = (rel: string): boolean =>
  rel.startsWith('packages/') || rel.startsWith('connectors/') || rel.startsWith('tools/');
const packageOwnerOf = (rel: string): string | null => {
  const m = /^(packages\/[^/]+|connectors\/[^/]+|tools\/[^/]+|proving-ground)(?:\/|$)/.exec(rel);
  return m ? m[1]! : null;
};

function countPhysicalLines(raw: string): number {
  if (raw.length === 0) return 0;
  const parts = raw.split('\n');
  return raw.endsWith('\n') ? parts.length - 1 : parts.length;
}

function splitCompoundWords(line: string): string {
  return line
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/_/g, ' ');
}

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function collectSourceIds(rootDir: string): string[] {
  const ids = new Set<string>();
  const connectorsDir = join(rootDir, 'connectors');
  if (existsSync(connectorsDir)) {
    for (const entry of readdirSync(connectorsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) ids.add(entry.name);
    }
  }
  const registryFile = join(rootDir, 'packages/memory-core/src/connectors/registry.ts');
  if (existsSync(registryFile)) {
    const sf = parseSourceFile('packages/memory-core/src/connectors/registry.ts', readFileSync(registryFile, 'utf8'));
    const visit = (node: ts.Node): void => {
      if (
        ts.isPropertyAssignment(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'sourceId' &&
        ts.isStringLiteral(node.initializer)
      ) {
        ids.add(node.initializer.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return [...ids];
}

function collectModelAndProviderTokens(rootDir: string): string[] {
  const tokens = new Set<string>();
  const ignoreGeneric = new Set(['local', 'server', 'index', 'types', 'base', 'default']);
  const hostRe = /https?:\/\/([a-z0-9.-]+\.[a-z]{2,})/gi;

  const providersDir = join(rootDir, 'packages/models/src/providers');
  if (existsSync(providersDir)) {
    for (const file of walkFiles(providersDir)) {
      const stem = toPosix(relative(providersDir, file)).split('/')[0]!.replace(/\.(ts|js|mjs)$/, '');
      if (stem.length >= 3 && !ignoreGeneric.has(stem.toLowerCase())) tokens.add(stem);
      const text = readFileSync(file, 'utf8');
      let hm: RegExpExecArray | null;
      while ((hm = hostRe.exec(text)) !== null) tokens.add(hm[1]!);
    }
  }

  const modelsDir = join(rootDir, 'packages/models');
  if (existsSync(modelsDir)) {
    for (const file of walkFiles(modelsDir)) {
      if (!file.endsWith('models.yaml') && !file.endsWith('models.yml')) continue;
      for (const rawLine of readFileSync(file, 'utf8').split('\n')) {
        const line = rawLine.replace(/#.*$/, '').trim();
        if (!line) continue;
        const field = /^(?:short_name|provider|provider_model_id)\s*:\s*['"]?([^'"\s]+)['"]?/i.exec(line);
        if (field && field[1]!.length >= 3 && !ignoreGeneric.has(field[1]!.toLowerCase())) {
          tokens.add(field[1]!);
        }
        let hm: RegExpExecArray | null;
        while ((hm = hostRe.exec(line)) !== null) tokens.add(hm[1]!);
      }
    }
  }
  return [...tokens];
}

const JSON_QUESTION_KEYS = new Set(['question', 'questions']);

function collectQuestionStringsFromJson(value: unknown, out: string[], inQuestionContext: boolean): void {
  if (typeof value === 'string') {
    if (inQuestionContext) {
      const trimmed = value.trim();
      if (trimmed.length >= 16) out.push(trimmed);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        if (inQuestionContext) {
          const trimmed = item.trim();
          if (trimmed.length >= 16) out.push(trimmed);
        }
      } else {
        collectQuestionStringsFromJson(item, out, false);
      }
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'filter' || key === 'filters') continue;
      if (JSON_QUESTION_KEYS.has(key)) {
        collectQuestionStringsFromJson(val, out, true);
      } else if (key === 'asks' && Array.isArray(val) && val.every((x) => typeof x === 'string')) {
        collectQuestionStringsFromJson(val, out, true);
      } else if (val && typeof val === 'object') {
        collectQuestionStringsFromJson(val, out, false);
      }
    }
  }
}

function collectAskStrings(asksPath: string): string[] {
  const raw = readFileSync(asksPath, 'utf8');
  const asks: string[] = [];
  if (asksPath.toLowerCase().endsWith('.json')) {
    const parsed: unknown = JSON.parse(raw);
    const isTopLevelStringList = Array.isArray(parsed) && parsed.every((x) => typeof x === 'string');
    collectQuestionStringsFromJson(parsed, asks, isTopLevelStringList);
    return [...new Set(asks)];
  }
  for (const rawLine of raw.split('\n')) {
    const cleaned = rawLine.replace(/^\s*[-*0-9.)#]+\s*/, '').replace(/^["']|["']$/g, '').trim();
    if (cleaned.length >= 16) asks.push(cleaned);
  }
  return [...new Set(asks)];
}

function checkChecksums(
  rootDir: string,
  checksumsPath: string,
  add: (rule: number, path: string, line: number, reason: string) => void,
): void {
  if (!existsSync(checksumsPath)) {
    add(10, checksumsPath, 1, 'checksums manifest file does not exist');
    return;
  }
  const rawChecksums = readFileSync(checksumsPath, 'utf8').trim();
  const expectedEntries: [string, string][] = [];
  let manifestBad = rawChecksums.length === 0;
  if (!manifestBad && rawChecksums.startsWith('{')) {
    try {
      const obj = JSON.parse(rawChecksums) as unknown;
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        manifestBad = true;
      } else {
        for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
          if (typeof v !== 'string' || !/^[a-f0-9]{64}$/i.test(v)) {
            manifestBad = true;
            break;
          }
          expectedEntries.push([k, v.toLowerCase()]);
        }
      }
    } catch {
      manifestBad = true;
    }
  } else if (!manifestBad) {
    for (const line of rawChecksums.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const m = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(trimmed);
      if (!m) {
        manifestBad = true;
        break;
      }
      expectedEntries.push([m[2]!.trim(), m[1]!.toLowerCase()]);
    }
  }
  if (manifestBad || expectedEntries.length === 0) {
    add(10, checksumsPath, 1, 'checksums manifest is empty or malformed');
    return;
  }
  for (const [relTarget, expectedSha] of expectedEntries) {
    const absTarget = resolve(rootDir, relTarget);
    if (!existsSync(absTarget) || !statSync(absTarget).isFile()) {
      add(10, relTarget, 1, 'protected file is missing');
      continue;
    }
    const actualSha = createHash('sha256').update(readFileSync(absTarget)).digest('hex');
    if (actualSha !== expectedSha) {
      add(10, relTarget, 1, `protected-file checksum mismatch (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)})`);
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

  const parsedByFile = new Map<string, { raw: string; rawLines: string[]; sf: ts.SourceFile }>();
  const edgesByFile = new Map<string, readonly ModuleEdge[]>();
  for (const { abs, rel } of allFiles) {
    if (!isCodeFile(rel)) continue;
    const raw = readFileSync(abs, 'utf8');
    const sf = parseSourceFile(rel, raw);
    parsedByFile.set(rel, { raw, rawLines: raw.split('\n'), sf });
    edgesByFile.set(rel, extractModuleEdges(sf));
  }

  const packageSrcLineCounts = new Map<string, number>();
  const connectorSrcLineCounts = new Map<string, number>();

  for (const { abs, rel } of allFiles) {
    if (!isTextScannedFile(rel)) continue;
    const isCode = isCodeFile(rel);
    const parsed = isCode ? parsedByFile.get(rel)! : null;
    const raw = parsed ? parsed.raw : readFileSync(abs, 'utf8');
    const rawLines = parsed ? parsed.rawLines : raw.split('\n');
    const edges = isCode ? (edgesByFile.get(rel) ?? []) : [];
    const owner = packageOwnerOf(rel);

    if (rel.endsWith('.sql') && !rel.startsWith('packages/memory-core/src/store/')) {
      add(3, rel, 1, 'standalone .sql file outside memory-core/src/store/**');
    }

    if (isCode) {
      const isConnectorProd = Boolean(owner?.startsWith('connectors/')) && !isTestOrConformance(rel);
      const isSurface =
        rel.startsWith('packages/olympus/src/surfaces/') ||
        rel.startsWith('packages/dashboard/src/') ||
        rel.startsWith('packages/relay-bridge/src/');

      for (const edge of edges) {
        if (edge.isDynamicUnresolved) {
          if (rel !== 'testkit.ts') add(1, rel, edge.line, 'unresolved dynamic import/require at v2 boundary');
          continue;
        }
        const spec = edge.specifier!;

        if (
          spec === 'olympus-source-checkout' ||
          spec.startsWith('olympus-source-checkout/') ||
          spec.includes('olympus-v1')
        ) {
          add(1, rel, edge.line, `imports v1 package "${spec}"`);
          continue;
        }
        const resolvedRel = resolveImportRelativeToV2(rootDir, rel, spec);
        if (resolvedRel !== null && resolvedRel.startsWith('..')) {
          add(1, rel, edge.line, `relative import "${spec}" escapes v2/ into v1 tree`);
          continue;
        }

        if ((spec === 'bun:test' || spec === 'node:test') && rel !== 'testkit.ts') {
          add(2, rel, edge.line, `imports test runner "${spec}" outside v2/testkit.ts`);
        }

        const importedPkg = spec.startsWith('@olympus/')
          ? spec.slice('@olympus/'.length).split('/')[0]!
          : resolvedRel?.startsWith('packages/')
            ? resolvedRel.split('/')[1]!
            : null;

        if (owner === 'packages/memory-core') {
          if (importedPkg && importedPkg !== 'memory-core') {
            add(2, rel, edge.line, `memory-core must not import workspace package "${importedPkg}"`);
          }
          if (resolvedRel && (resolvedRel.startsWith('connectors/') || resolvedRel.startsWith('tools/'))) {
            add(2, rel, edge.line, `memory-core must not import "${resolvedRel}"`);
          }
          if (
            /^packages\/memory-core\/src\/(store|verbs|queue|scope)\//.test(rel) &&
            spec.includes('extract') &&
            !spec.includes('contracts/extractor') &&
            !edge.isTypeOnly
          ) {
            add(2, rel, edge.line, `core submodule imports extractor implementation "${spec}"`);
          }
        }

        const coreName = owner?.startsWith('packages/') ? owner.slice('packages/'.length) : null;
        if (coreName && CORE_PACKAGES.has(coreName) && importedPkg && SIDE_PACKAGES.has(importedPkg) && !edge.isTypeOnly) {
          add(2, rel, edge.line, `core package "${coreName}" value-imports side package "${importedPkg}" (must be type-only)`);
        }

        if (isSurface) {
          if (SQL_DRIVER_PACKAGES.has(spec)) {
            add(2, rel, edge.line, `surface imports database driver "${spec}"`);
          } else if (!edge.isTypeOnly) {
            const directStore =
              /(^|\/)store(\/|\.ts|$)/.test(spec) || (resolvedRel !== null && resolvedRel.includes('/store/'));
            if (directStore) {
              add(2, rel, edge.line, `surface imports store "${spec}" (surfaces must call /v1 API only)`);
            } else {
              const targetFile = resolveExistingRelFile(rootDir, rel, spec, knownFiles);
              const transitiveHit = targetFile
                ? moduleReExportsStorage(targetFile, rootDir, edgesByFile, knownFiles)
                : null;
              if (transitiveHit) {
                add(2, rel, edge.line, `surface value-imports barrel "${spec}" re-exporting storage ("${transitiveHit}")`);
              }
            }
          }
        }

        if (isConnectorProd) {
          const isPublicCore = spec === '@olympus/memory-core';
          const isOwnFile = resolvedRel !== null && (resolvedRel === owner || resolvedRel.startsWith(`${owner}/`));
          if (!isPublicCore && !isOwnFile) {
            add(2, rel, edge.line, `connector "${owner}" imports "${spec}" (only "@olympus/memory-core" and its own files are allowed)`);
          }
        }
      }
    }

    if (isCode && parsed) {
      const { sf } = parsed;
      const inStore = rel.startsWith('packages/memory-core/src/store/');
      const inGate = rel.startsWith('packages/olympus/src/gate/');
      const inMigrator = rel.startsWith('tools/migrate-v1/');
      const inMigratorRead = rel.startsWith('tools/migrate-v1/src/read/');
      const isV1ArchiveWriter = rel === 'proving-ground/archive/v1-writer.ts';
      const inReadOnlySqlExemption =
        inMigratorRead ||
        rel.startsWith('proving-ground/grader/test/') ||
        rel.startsWith('proving-ground/m0/'); // remove when Milestone 0's code is removed
      const inContracts = rel.startsWith('packages/memory-core/src/contracts/');
      const inTypesDef = rel === 'packages/memory-core/src/types.ts';
      const inCoreIndex = rel === 'packages/memory-core/src/index.ts';
      const isTestFile = isTestOrConformance(rel);
      const isChecker = rel.startsWith('scripts/check-boundaries');
      const isConnectorProd = Boolean(owner?.startsWith('connectors/')) && !isTestFile;

      const allowElevatedScope = inGate || inTypesDef || isTestFile;
      const allowImportSettled = inMigrator || inStore || inContracts || isTestFile;
      const allowOwnerRuleWrite = inGate || inMigrator || inStore || inContracts || isTestFile;

      const elevatedAliases = new Set<string>(['createElevatedReadScope']);
      for (const edge of edges) {
        const allowedBuiltinSqliteDriver =
          (inReadOnlySqlExemption || isV1ArchiveWriter) &&
          edge.kind !== 'export' &&
          edge.specifier !== null &&
          BUILTIN_SQLITE_DRIVER_PACKAGES.has(edge.specifier);
        if (!inStore && edge.specifier && SQL_DRIVER_PACKAGES.has(edge.specifier) && !allowedBuiltinSqliteDriver) {
          add(3, rel, edge.line, `imports SQL driver "${edge.specifier}" outside memory-core/src/store/**`);
        }
        if (!allowElevatedScope && !inCoreIndex) {
          for (const b of edge.namedBindings) {
            if (b.imported === 'createElevatedReadScope' && !b.isTypeOnly) {
              elevatedAliases.add(b.local);
              add(3, rel, edge.line, `${edge.kind === 'export' ? 're-exports' : 'imports'} createElevatedReadScope outside olympus/src/gate/**`);
            }
          }
        }
      }

      if (rel === 'packages/memory-core/src/limits.ts') {
        const { count, cap } = inspectLimitsAuthority(sf);
        if (count === null || count === 0) add(9, rel, 1, 'DEFAULT_LIMITS object literal missing or empty in limits.ts');
        else if (count > cap) add(9, rel, 1, `DEFAULT_LIMITS has ${count} entries (exceeds cap of ${cap})`);
      }

      const checkRule9Numbers = isProductScope(rel) && !isTestFile && rel !== 'packages/memory-core/src/limits.ts';
      if (checkRule9Numbers) {
        if (owner) {
          const okCount = countNumberOkLines(rawLines);
          if (okCount > 0) numberOkByPackage[owner] = (numberOkByPackage[owner] ?? 0) + okCount;
        }
        for (const hit of findDefaultLimitsViolations(sf, rel, rootDir)) add(9, rel, hit.line, hit.reason);
      }

      const checkRule4 =
        sourceIds.length > 0 && rel.startsWith('packages/') && rel !== 'packages/memory-core/src/connectors/registry.ts';
      const checkRule5 =
        modelTokens.length > 0 &&
        !rel.startsWith('packages/models/src/providers/') &&
        !rel.startsWith('packages/models/test/') &&
        !isChecker;
      const checkRule9Env = isProductScope(rel);

      const visit = (node: ts.Node): void => {
        const line = lineOf(sf, node.getStart(sf));

        if (isConnectorProd) {
          if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'fetch') {
            add(2, rel, line, 'connector calls global fetch() (must use ctx.http)');
          } else if (
            ts.isPropertyAccessExpression(node) &&
            node.name.text === 'fetch' &&
            ts.isIdentifier(node.expression) &&
            (node.expression.text === 'globalThis' || node.expression.text === 'window' || node.expression.text === 'self')
          ) {
            add(2, rel, line, `connector accesses ${node.expression.text}.fetch (must use ctx.http)`);
          }
        }

        if (!inStore && !isV1ArchiveWriter && !isChecker && !isModuleSpecifierNode(node)) {
          const sqlText =
            staticStringValue(node) ?? (ts.isTemplateExpression(node) ? templateSqlText(node) : null);
          if (sqlText !== null) {
            const sqlViolation = findSqlViolation(sqlText, inReadOnlySqlExemption);
            if (sqlViolation) add(3, rel, line, sqlViolation);
          }
        }

        if (!allowElevatedScope && !inCoreIndex && !isChecker) {
          if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && elevatedAliases.has(node.expression.text)) {
            add(3, rel, line, 'calls createElevatedReadScope (maxLevel > 0) outside olympus/src/gate/**');
          } else if (ts.isPropertyAccessExpression(node) && node.name.text === 'createElevatedReadScope') {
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

        if (!allowImportSettled && !isChecker && matchedMethodReference(node, IMPORT_SETTLED_METHODS)) {
          add(3, rel, line, 'references importSettledItem outside tools/migrate-v1/**');
        }

        if (!allowOwnerRuleWrite && !isChecker) {
          const ruleWrite = matchedMethodReference(node, OWNER_RULE_WRITE_METHODS);
          if (ruleWrite) add(3, rel, line, `references ${ruleWrite} outside olympus/src/gate/** and tools/migrate-v1/**`);
        }

        if (checkRule4 && !isModuleSpecifierNode(node)) {
          const strVal = staticStringValue(node);
          if (strVal !== null) {
            const lower = strVal.toLowerCase();
            for (const sourceId of sourceIds) {
              const sid = sourceId.toLowerCase();
              if (lower === sid || lower.startsWith(`${sid}.`)) {
                add(4, rel, line, `references source id "${sourceId}" outside connector folder and registry`);
              }
            }
          }
        }

        if (checkRule5) {
          const isAllowedProviderImport =
            isModuleSpecifierNode(node) &&
            rel.startsWith('packages/models/src/') &&
            ts.isStringLiteral(node) &&
            /^\.\/providers\//.test(node.text);
          if (!isAllowedProviderImport) {
            const text = staticStringValue(node) ?? (ts.isIdentifier(node) ? node.text : null);
            if (text !== null) {
              const lower = text.toLowerCase();
              for (const token of modelTokens) {
                const tok = token.toLowerCase();
                const hit =
                  lower === tok ||
                  (staticStringValue(node) !== null &&
                    new RegExp(`(?:^|[^a-z0-9_-])${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9_-])`, 'i').test(text));
                if (hit) add(5, rel, line, `references model or provider "${token}" outside models.yaml and providers/`);
              }
            }
          }
        }

        if (isSrcFile(rel) && !isChecker) {
          if (ts.isIdentifier(node) && CLASSIFIER_NAMES.has(node.text)) {
            add(7, rel, line, `question-classifier identifier "${node.text}" found in src/`);
          } else if (ts.isRegularExpressionLiteral(node) && QUESTION_PATTERN_RE.test(node.text)) {
            add(7, rel, line, 'question-classifier regex literal found in src/');
          } else if (
            (ts.isNewExpression(node) || ts.isCallExpression(node)) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === 'RegExp' &&
            node.arguments &&
            node.arguments.length > 0
          ) {
            const pat = staticStringValue(node.arguments[0]!);
            if (pat !== null && QUESTION_PATTERN_RE.test(pat)) {
              add(7, rel, line, 'question-classifier RegExp(...) pattern found in src/');
            }
          }
        }

        if (checkRule9Numbers && ts.isNumericLiteral(node)) {
          const value = Number(node.text.replace(/_/g, ''));
          if (Number.isInteger(value) && value > 2) {
            const rawLine = rawLines[line - 1] ?? '';
            if (!NUMBER_OK_COMMENT_RE.test(rawLine) && !isSafeNumericLiteral(node, value, rel)) {
              add(9, rel, line, `bare integer literal ${node.text} (> 2) outside limits.ts (move to limits.ts or justify with // number-ok: <reason>)`);
            }
          }
        }
        if (checkRule9Numbers && inStore && !isModuleSpecifierNode(node) && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node))) {
          const endLineOk = NUMBER_OK_COMMENT_RE.test(rawLines[lineOf(sf, node.getEnd() - 1) - 1] ?? '');
          for (const hit of findSqlIntegerViolations(sf, node)) {
            if (!endLineOk && !NUMBER_OK_COMMENT_RE.test(rawLines[hit.line - 1] ?? '')) {
              add(9, rel, hit.line, `bare integer ${hit.text} (> 2) inside SQL string in store/** (bind from limits.ts, use level 10/20/30, or add // number-ok: <reason>)`);
            }
          }
        }

        if (checkRule9Env && isEnvRoot(node)) {
          const parent = node.parent;
          if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === node) {
            if (!ALLOWED_ENV_VARS.has(parent.name.text)) {
              add(9, rel, line, `reads disallowed env var "${parent.name.text}" (only OLYMPUS_DATA_DIR and OLYMPUS_PORT are allowed)`);
            }
          } else if (parent && ts.isElementAccessExpression(parent) && parent.expression === node) {
            const key = staticStringValue(parent.argumentExpression);
            if (key === null || !ALLOWED_ENV_VARS.has(key)) {
              add(9, rel, line, 'reads disallowed or dynamic env var via bracket access (only OLYMPUS_DATA_DIR and OLYMPUS_PORT are allowed)');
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
                  add(9, rel, line, `destructures disallowed env var "${String(key)}" (only OLYMPUS_DATA_DIR and OLYMPUS_PORT are allowed)`);
                }
              }
            } else {
              add(9, rel, line, 'aliases process.env / Bun.env (only direct OLYMPUS_DATA_DIR and OLYMPUS_PORT reads are allowed)');
            }
          } else {
            add(9, rel, line, 'passes or reads process.env / Bun.env without an allowed variable name');
          }
        }

        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    if ((rel.endsWith('.yaml') || rel.endsWith('.yml')) && rel.startsWith('packages/') && sourceIds.length > 0) {
      for (let i = 0; i < rawLines.length; i += 1) {
        const vm = /:\s*['"]?([a-z0-9._-]+)['"]?\s*$/i.exec(rawLines[i]!.replace(/#.*$/, ''));
        if (!vm) continue;
        const val = vm[1]!.toLowerCase();
        for (const sourceId of sourceIds) {
          const sid = sourceId.toLowerCase();
          if (val === sid || val.startsWith(`${sid}.`)) {
            add(4, rel, i + 1, `YAML references source id "${sourceId}" outside connector folder and registry`);
          }
        }
      }
    }

    if (!RULE_6_EXEMPT.has(rel)) {
      for (let i = 0; i < rawLines.length; i += 1) {
        const lineText = rawLines[i]!;
        const splitText = splitCompoundWords(lineText);
        for (const pat of BANNED_OLD_PATTERNS) {
          if (pat.regex.test(lineText) || pat.regex.test(splitText)) {
            add(6, rel, i + 1, `uses banned ${pat.label} (only Private, Secure, Secret are allowed)`);
          }
        }
      }
    }

    if (isCode && askStrings.length > 0 && (!asksAbs || abs !== asksAbs)) {
      const normalizedFile = raw.replace(/\s+/g, ' ').toLowerCase();
      for (const ask of askStrings) {
        const normAsk = ask.replace(/\s+/g, ' ').toLowerCase();
        if (normalizedFile.includes(normAsk)) {
          const idx = rawLines.findIndex((l) => l.toLowerCase().includes(normAsk.slice(0, Math.min(24, normAsk.length))));
          add(7, rel, idx >= 0 ? idx + 1 : 1, `contains practice ask text "${ask.slice(0, 48)}..."`);
        }
      }
    }

    if (isAuthoredCode(rel)) {
      const lineCount = countPhysicalLines(raw);
      if (lineCount > FILE_FAIL_LINES) {
        add(8, rel, lineCount, `file has ${lineCount} lines (exceeds hard limit of ${FILE_FAIL_LINES})`);
      } else if (lineCount > FILE_WARN_LINES && isSrcFile(rel)) {
        warnings.push(`rule 8 (note): ${rel}: ${lineCount} lines (> ${FILE_WARN_LINES}, list for split-or-keep)`);
      }
      if (isSrcFile(rel) && owner) {
        const map = owner.startsWith('connectors/') ? connectorSrcLineCounts : packageSrcLineCounts;
        map.set(owner, (map.get(owner) ?? 0) + lineCount);
      }
    }
  }

  for (const [pkg, ceiling] of Object.entries(PACKAGE_CEILINGS)) {
    const total = packageSrcLineCounts.get(pkg) ?? 0;
    if (total > ceiling) add(8, pkg, total, `package src/ has ${total} lines (exceeds ceiling ${ceiling})`);
  }
  for (const [conn, total] of connectorSrcLineCounts.entries()) {
    if (total > CONNECTOR_FAIL_LINES) {
      add(8, conn, total, `connector src/ has ${total} lines (exceeds ceiling ${CONNECTOR_FAIL_LINES})`);
    } else if (total > CONNECTOR_NOTE_LINES) {
      const hasNotes =
        existsSync(join(rootDir, conn, 'PROVIDER_NOTES.md')) ||
        existsSync(join(rootDir, conn, 'provider-notes.md'));
      if (!hasNotes) add(8, conn, total, `connector src/ has ${total} lines (> ${CONNECTOR_NOTE_LINES}) without PROVIDER_NOTES.md`);
    }
  }

  const okEntries = Object.entries(numberOkByPackage).sort(([a], [b]) => a.localeCompare(b));
  notes.push(
    okEntries.length === 0
      ? 'rule 9 (number-ok): 0 lines across all packages'
      : `rule 9 (number-ok): ${okEntries.map(([k, v]) => `${k}=${v}`).join(', ')}`,
  );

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
  const report = runChecks({ rootDir: args.rootDir, asksPath: args.asksPath, checksumsPath: args.checksumsPath });
  for (const note of report.notes) console.log(note);
  for (const warn of report.warnings) console.warn(warn);
  for (const b of report.breaches) console.error(`rule ${b.rule}: ${b.path}:${b.line}: ${b.reason}`);
  if (report.breaches.length > 0) {
    console.error(`check-boundaries failed with ${report.breaches.length} breach(es).`);
    process.exit(1);
  }
  console.log('check-boundaries passed (0 breaches).');
}
