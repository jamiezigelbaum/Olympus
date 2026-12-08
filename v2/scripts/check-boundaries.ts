// Mechanical CI boundary checker (Plan section 4.3, rules 1-10).
// Failure format: `rule N: path:line: reason`
// Usage:
//   bun scripts/check-boundaries.ts [--root <v2-dir>] [--asks <file>] [--checksums <file>]
//   bun scripts/check-boundaries.ts --self-test

import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';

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
const LIMITS_CAP = 75;

// Exact two files exempt from Rule 6 (brief item 3).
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
const SQL_DRIVER_PACKAGES = new Set(['bun:sqlite', 'better-sqlite3', 'node:sqlite', 'sqlite3', 'pg', 'postgres']);

const toPosix = (p: string): string => p.split(sep).join('/');
const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isCodeFile = (rel: string): boolean => /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(rel);
const isTextScannedFile = (rel: string): boolean => /\.(ts|tsx|mts|cts|js|mjs|cjs|sql|yaml|yml|md)$/.test(rel);
const isSrcFile = (rel: string): boolean => /(^|\/)src\//.test(rel) && isCodeFile(rel);
const isTestOrConformance = (rel: string): boolean => /(^|\/)(test|conformance)\//.test(rel) || /\.test\.ts$/.test(rel);
const packageOwnerOf = (rel: string): string | null => {
  const m = /^(packages\/[^/]+|connectors\/[^/]+|tools\/[^/]+|proving-ground)(?:\/|$)/.exec(rel);
  return m ? m[1]! : null;
};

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

interface ScannedCode {
  /** Source with // and /* comments removed, keeping string literals and line numbers intact. */
  readonly noComments: string;
  /** Source with comments AND quoted string contents blanked, keeping code tokens and line numbers intact. */
  readonly codeOnly: string;
}

/** Single lexer pass separating code tokens from comments and string literals (preserving line counts). */
function scanCode(content: string): ScannedCode {
  let noComments = '';
  let codeOnly = '';
  let i = 0;
  let quote: "'" | '"' | '`' | null = null;

  while (i < content.length) {
    const ch = content[i]!;
    const next = content[i + 1];
    if (quote === null) {
      if (ch === '/' && next === '/') {
        while (i < content.length && content[i] !== '\n') i += 1;
        continue;
      }
      if (ch === '/' && next === '*') {
        i += 2;
        while (i < content.length && !(content[i] === '*' && content[i + 1] === '/')) {
          if (content[i] === '\n') { noComments += '\n'; codeOnly += '\n'; }
          i += 1;
        }
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') quote = ch;
      noComments += ch;
      codeOnly += ch;
      i += 1;
    } else {
      if (ch === '\\' && i + 1 < content.length) {
        const esc = content[i + 1]!;
        noComments += ch + esc;
        if (esc === '\n') codeOnly += '\n';
        i += 2;
        continue;
      }
      if (ch === quote) { quote = null; noComments += ch; codeOnly += ch; i += 1; continue; }
      noComments += ch;
      if (ch === '\n') codeOnly += '\n';
      i += 1;
    }
  }
  return { noComments, codeOnly };
}

interface ParsedImport {
  readonly line: number;
  readonly specifier: string;
  readonly isTypeOnly: boolean;
}

function extractImports(scanned: ScannedCode): ParsedImport[] {
  const results: ParsedImport[] = [];
  const rawLines = scanned.noComments.split('\n');
  const codeLines = scanned.codeOnly.split('\n');
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const rawLine = rawLines[idx]!;
    const codeLine = codeLines[idx]!;
    const sm = /^\s*(?:import|export)\s+(type\s+)?(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/.exec(rawLine);
    if (sm && /^\s*(?:import|export)\b/.test(codeLine)) {
      results.push({ line: idx + 1, specifier: sm[2]!, isTypeOnly: Boolean(sm[1]) });
    }
    if (/\b(?:import|require)\s*\(/.test(codeLine)) {
      const dynRe = /\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
      let dm: RegExpExecArray | null;
      while ((dm = dynRe.exec(rawLine)) !== null) {
        results.push({ line: idx + 1, specifier: dm[1]!, isTypeOnly: false });
      }
    }
  }
  return results;
}

function resolveImportRelativeToV2(rootDir: string, relFile: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  return toPosix(relative(rootDir, resolve(dirname(join(rootDir, relFile)), spec)));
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
    const text = scanCode(readFileSync(registryFile, 'utf8')).noComments;
    const re = /sourceId\s*:\s*['"]([a-z0-9._-]+)['"]/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) ids.add(m[1]!);
  }
  return [...ids];
}

function collectModelAndProviderTokens(rootDir: string): string[] {
  const tokens = new Set<string>();
  const ignoreGeneric = new Set(['local', 'server', 'index', 'types', 'base', 'default']);

  const providersDir = join(rootDir, 'packages/models/src/providers');
  if (existsSync(providersDir)) {
    for (const entry of readdirSync(providersDir, { withFileTypes: true })) {
      const stem = entry.name.replace(/\.(ts|js|mjs)$/, '');
      if (stem.length >= 3 && !ignoreGeneric.has(stem.toLowerCase())) tokens.add(stem);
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
        const hostRe = /https?:\/\/([a-z0-9.-]+\.[a-z]{2,})/gi;
        let hm: RegExpExecArray | null;
        while ((hm = hostRe.exec(line)) !== null) tokens.add(hm[1]!);
      }
    }
  }
  return [...tokens];
}

function collectAskStrings(asksPath: string): string[] {
  const raw = readFileSync(asksPath, 'utf8');
  const asks: string[] = [];
  if (asksPath.endsWith('.json')) {
    const stack: unknown[] = [JSON.parse(raw)];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (typeof cur === 'string' && cur.trim().length >= 16) asks.push(cur.trim());
      else if (Array.isArray(cur)) stack.push(...cur);
      else if (cur && typeof cur === 'object') stack.push(...Object.values(cur));
    }
    return asks;
  }
  for (const rawLine of raw.split('\n')) {
    const cleaned = rawLine.replace(/^\s*[-*0-9.)#]+\s*/, '').replace(/^["']|["']$/g, '').trim();
    if (cleaned.length >= 16) asks.push(cleaned);
  }
  return asks;
}

export function runChecks(options: CheckOptions): CheckReport {
  const rootDir = resolve(options.rootDir);
  const breaches: Breach[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];
  const add = (rule: number, path: string, line: number, reason: string): void => {
    breaches.push({ rule, path, line, reason });
  };

  const allFiles = walkFiles(rootDir).map((abs) => ({ abs, rel: toPosix(relative(rootDir, abs)) }));
  const sourceIds = collectSourceIds(rootDir);
  const modelTokens = collectModelAndProviderTokens(rootDir);
  const askStrings = options.asksPath ? collectAskStrings(options.asksPath) : [];
  const asksAbs = options.asksPath ? resolve(options.asksPath) : null;
  const packageSrcLineCounts = new Map<string, number>();
  const connectorSrcLineCounts = new Map<string, number>();

  for (const { abs, rel } of allFiles) {
    if (!isTextScannedFile(rel)) continue;
    const raw = readFileSync(abs, 'utf8');
    const rawLines = raw.split('\n');
    const isCode = isCodeFile(rel);
    const scanned = isCode ? scanCode(raw) : { noComments: raw, codeOnly: raw };
    const noCommentLines = scanned.noComments.split('\n');
    const codeOnlyLines = scanned.codeOnly.split('\n');
    const imports = isCode ? extractImports(scanned) : [];
    const owner = packageOwnerOf(rel);

    // --- Rule 1: Zero v1 imports ---
    if (isCode) {
      for (const imp of imports) {
        if (imp.specifier === 'olympus-source-checkout' || imp.specifier.includes('olympus-v1')) {
          add(1, rel, imp.line, `imports v1 package "${imp.specifier}"`);
          continue;
        }
        const resolvedRel = resolveImportRelativeToV2(rootDir, rel, imp.specifier);
        if (resolvedRel !== null && resolvedRel.startsWith('..')) {
          add(1, rel, imp.line, `relative import "${imp.specifier}" escapes v2/ into v1 tree`);
        }
      }
    }

    // --- Rule 2: Strict package DAG, no surface DB/store import, single testkit seam ---
    if (isCode) {
      for (const imp of imports) {
        if ((imp.specifier === 'bun:test' || imp.specifier === 'node:test') && rel !== 'testkit.ts') {
          add(2, rel, imp.line, `imports test runner "${imp.specifier}" outside v2/testkit.ts`);
        }
        const resolvedRel = resolveImportRelativeToV2(rootDir, rel, imp.specifier);
        const importedPkg = imp.specifier.startsWith('@olympus/')
          ? imp.specifier.slice('@olympus/'.length).split('/')[0]!
          : resolvedRel?.startsWith('packages/') ? resolvedRel.split('/')[1]! : null;

        if (owner === 'packages/memory-core') {
          if (importedPkg && importedPkg !== 'memory-core') {
            add(2, rel, imp.line, `memory-core must not import workspace package "${importedPkg}"`);
          }
          if (resolvedRel && (resolvedRel.startsWith('connectors/') || resolvedRel.startsWith('tools/'))) {
            add(2, rel, imp.line, `memory-core must not import "${resolvedRel}"`);
          }
          if (
            /^packages\/memory-core\/src\/(store|verbs|queue|scope)\//.test(rel) &&
            imp.specifier.includes('extract') &&
            !imp.specifier.includes('contracts/extractor') &&
            !imp.isTypeOnly
          ) {
            add(2, rel, imp.line, `core submodule imports extractor implementation "${imp.specifier}"`);
          }
        }

        const coreName = owner?.startsWith('packages/') ? owner.slice('packages/'.length) : null;
        if (coreName && CORE_PACKAGES.has(coreName) && importedPkg && SIDE_PACKAGES.has(importedPkg) && !imp.isTypeOnly) {
          add(2, rel, imp.line, `core package "${coreName}" value-imports side package "${importedPkg}" (must be type-only)`);
        }

        const isSurface =
          rel.startsWith('packages/olympus/src/surfaces/') ||
          rel.startsWith('packages/dashboard/src/') ||
          rel.startsWith('packages/relay-bridge/src/');
        if (isSurface) {
          const touchesStore =
            /(^|\/)store(\/|\.ts|$)/.test(imp.specifier) || (resolvedRel !== null && resolvedRel.includes('/store/'));
          if (touchesStore && !imp.isTypeOnly) {
            add(2, rel, imp.line, `surface imports store "${imp.specifier}" (surfaces must call /v1 API only)`);
          }
          if (SQL_DRIVER_PACKAGES.has(imp.specifier)) {
            add(2, rel, imp.line, `surface imports database driver "${imp.specifier}"`);
          }
        }
      }
    }

    // --- Rule 3: Single SQL wall (memory-core/src/store/**) and ReadScope > 0 wall (olympus/src/gate/**) ---
    if (isCode) {
      const inStore = rel.startsWith('packages/memory-core/src/store/');
      const inGate = rel.startsWith('packages/olympus/src/gate/');
      const inTypesDef = rel === 'packages/memory-core/src/types.ts';

      if (!inStore) {
        for (const imp of imports) {
          if (SQL_DRIVER_PACKAGES.has(imp.specifier)) {
            add(3, rel, imp.line, `imports SQL driver "${imp.specifier}" outside memory-core/src/store/**`);
          }
        }
        const sqlLiteralRe =
          /(['"`])\s*(?:SELECT\s+[^'"`\n]{1,120}\s+FROM\s+|INSERT\s+INTO\s+|UPDATE\s+[a-z_]+\s+SET\s+|DELETE\s+FROM\s+|CREATE\s+TABLE\s+|ALTER\s+TABLE\s+|DROP\s+TABLE\s+)/i;
        for (let i = 0; i < noCommentLines.length; i += 1) {
          if (sqlLiteralRe.test(noCommentLines[i]!)) {
            add(3, rel, i + 1, 'SQL statement found outside memory-core/src/store/**');
          }
        }
      }

      if (!inGate && !inTypesDef) {
        for (let i = 0; i < codeOnlyLines.length; i += 1) {
          if (/\bcreateElevatedReadScope\s*\(/.test(codeOnlyLines[i]!)) {
            add(3, rel, i + 1, 'calls createElevatedReadScope (maxLevel > 0) outside olympus/src/gate/**');
          }
          if (/\bas\s+ReadScope\b/.test(codeOnlyLines[i]!)) {
            add(3, rel, i + 1, 'forges ReadScope via type assertion outside olympus/src/gate/**');
          }
        }
      }
    }

    // --- Rule 4: Source-name ban ---
    if (isCode && sourceIds.length > 0 && rel.startsWith('packages/') && rel !== 'packages/memory-core/src/connectors/registry.ts') {
      for (let i = 0; i < noCommentLines.length; i += 1) {
        const lineText = noCommentLines[i]!;
        for (const sourceId of sourceIds) {
          const esc = escapeRegex(sourceId);
          const quotedRe = new RegExp(`['"\`]${esc}(?:\\.[a-z0-9_-]+)?['"\`]`, 'i');
          const identRe = sourceId.length >= 3 ? new RegExp(`\\b${esc}\\b`, 'i') : null;
          if (quotedRe.test(lineText) || (identRe && identRe.test(lineText))) {
            add(4, rel, i + 1, `references source id "${sourceId}" outside connector folder and registry`);
          }
        }
      }
    }

    // --- Rule 5: Model-name and provider-name ban ---
    if (
      isCode &&
      modelTokens.length > 0 &&
      !rel.startsWith('packages/models/src/providers/') &&
      !rel.startsWith('packages/models/test/') &&
      rel !== 'scripts/check-boundaries.ts'
    ) {
      for (let i = 0; i < noCommentLines.length; i += 1) {
        const lineText = noCommentLines[i]!;
        for (const token of modelTokens) {
          const re = new RegExp(`(?:^|[^a-zA-Z0-9_-])${escapeRegex(token)}(?:$|[^a-zA-Z0-9_-])`, 'i');
          if (re.test(lineText)) {
            add(5, rel, i + 1, `references model or provider "${token}" outside models.yaml and providers/`);
          }
        }
      }
    }

    // --- Rule 6: Old-name ban (exact two exemptions) ---
    if (!RULE_6_EXEMPT.has(rel)) {
      for (let i = 0; i < rawLines.length; i += 1) {
        for (const pat of BANNED_OLD_PATTERNS) {
          if (pat.regex.test(rawLines[i]!)) {
            add(6, rel, i + 1, `uses banned ${pat.label} (only Private, Secure, Secret are allowed)`);
          }
        }
      }
    }

    // --- Rule 7: Question-specific code ban ---
    if (isCode && (!asksAbs || abs !== asksAbs)) {
      const normalizedFile = raw.replace(/\s+/g, ' ').toLowerCase();
      for (const ask of askStrings) {
        const normAsk = ask.replace(/\s+/g, ' ').toLowerCase();
        if (normalizedFile.includes(normAsk)) {
          const idx = rawLines.findIndex((l) => l.toLowerCase().includes(normAsk.slice(0, Math.min(24, normAsk.length))));
          add(7, rel, idx >= 0 ? idx + 1 : 1, `contains practice ask text "${ask.slice(0, 48)}..."`);
        }
      }
      if (isSrcFile(rel)) {
        const classifierNameRe = /\b(?:classifyQuestion|questionClassifier|matchQuestionTemplate|answerTemplate|parseQuestionIntent)\b/;
        const questionRegexRe = /\/[^/\n]*\b(?:what|when|who|where|how\s+many|list\s+my|show\s+my|find\s+my)\b[^/\n]*\/[a-z]*/i;
        for (let i = 0; i < codeOnlyLines.length; i += 1) {
          if (classifierNameRe.test(codeOnlyLines[i]!) || questionRegexRe.test(codeOnlyLines[i]!)) {
            add(7, rel, i + 1, 'question-classifier pattern or answer template found in src/');
          }
        }
      }
    }

    // --- Rule 8: File, connector, and package line counts (counted over src/) ---
    if (isSrcFile(rel)) {
      const lineCount = rawLines.length;
      if (lineCount > FILE_FAIL_LINES) {
        add(8, rel, lineCount, `file has ${lineCount} lines (exceeds hard limit of ${FILE_FAIL_LINES})`);
      } else if (lineCount > FILE_WARN_LINES) {
        warnings.push(`rule 8 (note): ${rel}: ${lineCount} lines (> ${FILE_WARN_LINES}, list for split-or-keep)`);
      }
      if (owner) {
        const map = owner.startsWith('connectors/') ? connectorSrcLineCounts : packageSrcLineCounts;
        map.set(owner, (map.get(owner) ?? 0) + lineCount);
      }
    }

    // --- Rule 9: Named limits budget, bare timer/retry/cap/size numbers, and env vars ---
    // Concrete detection rules (narrow so array indexes, 0, 1, -1, and test fixtures never fire):
    //   9a) `DEFAULT_LIMITS` in `packages/memory-core/src/limits.ts` must have <= 75 entries.
    //   9b) In non-test `src/` files outside `packages/memory-core/src/limits.ts`, fail on any
    //       numeric literal other than 0, 1, or -1 in:
    //       - `setTimeout(..., N)`, `setInterval(..., N)`, or `AbortSignal.timeout(N)`;
    //       - an assignment/property whose identifier ends with a timer/retry/cap/size suffix
    //         (`TimeoutMs`, `StallMs`, `DelayMs`, `IntervalMs`, `TtlMs`, `BackoffMs`, `WaitMs`,
    //         `BudgetMs`, `WindowMs`, `ExpiryMs`, `IdleShutdownMs`, `MaxRetries`, `Retries`,
    //         `MaxAttempts`, `MaxItems`, `MaxChars`, `MaxBytes`, `MaxLimit`, `MaxParts`,
    //         `MaxSections`, `MaxCandidates`, `MaxMessages`, `BatchSize`, `ChunkSize`,
    //         `OverlapChars`, `CapMicrousd`, `MinBytes`, `MinEdge`, or snake_case equivalents);
    //       - a byte-size guard (`byteLength` compared via `>`, `>=`, `<`, `<=` to literal >= 2).
    //   9c) `process.env.*` and `Bun.env.*` reads under `packages/`, `connectors/`, `tools/`
    //       may reference ONLY `OLYMPUS_DATA_DIR` and `OLYMPUS_PORT`.
    if (rel === 'packages/memory-core/src/limits.ts') {
      const m = /export\s+const\s+DEFAULT_LIMITS\s*=\s*\{([\s\S]*?)\}\s*as\s+const/.exec(scanned.noComments);
      const count = m ? (m[1]!.match(/^\s*[A-Z][A-Z0-9_]+\s*:/gm) ?? []).length : 0;
      if (count > LIMITS_CAP) add(9, rel, 1, `DEFAULT_LIMITS has ${count} entries (exceeds cap of ${LIMITS_CAP})`);
    }

    if (isCode && isSrcFile(rel) && !isTestOrConformance(rel) && rel !== 'packages/memory-core/src/limits.ts') {
      const timerCallRe = /\b(?:setTimeout|setInterval)\s*\([^,\n]+,\s*(\d[\d_]*)\s*[,)]|\bAbortSignal\.timeout\s*\(\s*(\d[\d_]*)\s*\)/;
      const knobAssignRe =
        /\b([a-zA-Z_$][a-zA-Z0-9_$]*(?:Timeout|Stall|Delay|Interval|Ttl|TTL|Backoff|Wait|Budget|Window|Expiry|IdleShutdown|MaxRetries|Retries|MaxAttempts|MaxItems|MaxChars|MaxBytes|MaxLimit|MaxParts|MaxSections|MaxCandidates|MaxMessages|BatchSize|ChunkSize|OverlapChars|CapMicrousd|MinBytes|MinEdge|timeout_ms|stall_ms|delay_ms|interval_ms|ttl_ms|backoff_ms|wait_ms|budget_ms|window_ms|expiry_ms|max_retries|max_attempts|max_items|max_chars|max_bytes|max_limit|batch_size|chunk_size|cap_microusd|min_bytes))\s*[:=]\s*(\d[\d_]*)\b/;
      const byteSizeCheckRe = /\.byteLength\s*(?:>=|<=|>|<)\s*(\d[\d_]*)\b/;

      for (let i = 0; i < codeOnlyLines.length; i += 1) {
        const lineText = codeOnlyLines[i]!;
        const tm = timerCallRe.exec(lineText);
        if (tm && Number((tm[1] ?? tm[2] ?? '').replace(/_/g, '')) > 1) {
          add(9, rel, i + 1, `bare timer literal (${tm[1] ?? tm[2]}) outside memory-core/src/limits.ts`);
        }
        const km = knobAssignRe.exec(lineText);
        if (km && Number(km[2]!.replace(/_/g, '')) > 1) {
          add(9, rel, i + 1, `bare limit/timer/retry/size literal (${km[1]} = ${km[2]}) outside memory-core/src/limits.ts`);
        }
        const bm = byteSizeCheckRe.exec(lineText);
        if (bm && Number(bm[1]!.replace(/_/g, '')) > 1) {
          add(9, rel, i + 1, `bare byteLength size check (${bm[1]}) outside memory-core/src/limits.ts`);
        }
      }
    }

    if (isCode && (rel.startsWith('packages/') || rel.startsWith('connectors/') || rel.startsWith('tools/'))) {
      const envDotRe = /\b(?:process|Bun)\.env\.([A-Z_][A-Z0-9_]*)\b/g;
      const envIdxRe = /\b(?:process|Bun)\.env\[['"]([A-Z_][A-Z0-9_]*)['"]\]/g;
      for (let i = 0; i < codeOnlyLines.length; i += 1) {
        let em: RegExpExecArray | null;
        while ((em = envDotRe.exec(codeOnlyLines[i]!)) !== null) {
          if (!ALLOWED_ENV_VARS.has(em[1]!)) {
            add(9, rel, i + 1, `reads disallowed env var "${em[1]}" (only OLYMPUS_DATA_DIR and OLYMPUS_PORT are allowed)`);
          }
        }
        if (/\b(?:process|Bun)\.env\[/.test(codeOnlyLines[i]!)) {
          while ((em = envIdxRe.exec(noCommentLines[i]!)) !== null) {
            if (!ALLOWED_ENV_VARS.has(em[1]!)) {
              add(9, rel, i + 1, `reads disallowed env var "${em[1]}" (only OLYMPUS_DATA_DIR and OLYMPUS_PORT are allowed)`);
            }
          }
        }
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

  // --- Rule 10: Protected-file checksums ---
  if (!options.checksumsPath) {
    notes.push('rule 10: skipped (no --checksums file provided)');
  } else {
    const rawChecksums = readFileSync(options.checksumsPath, 'utf8').trim();
    const expectedEntries: [string, string][] = [];
    if (rawChecksums.startsWith('{')) {
      for (const [k, v] of Object.entries(JSON.parse(rawChecksums) as Record<string, string>)) expectedEntries.push([k, v]);
    } else {
      for (const line of rawChecksums.split('\n')) {
        const m = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line.trim());
        if (m) expectedEntries.push([m[2]!.trim(), m[1]!.toLowerCase()]);
      }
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

  return { breaches, warnings, notes };
}

function writeFixture(baseDir: string, relPath: string, content: string): void {
  const full = join(baseDir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function runSelfTest(): boolean {
  const tempRoot = mkdtempSync(join(tmpdir(), 'olympus-boundaries-selftest-'));
  let ok = true;
  try {
    const makeCleanTree = (name: string): string => {
      const dir = join(tempRoot, name);
      writeFixture(dir, 'testkit.ts', "export const ok = 'ok';\n");
      writeFixture(dir, 'packages/memory-core/src/types.ts', 'export type Level = 0 | 10 | 20 | 30;\n');
      writeFixture(dir, 'packages/memory-core/src/limits.ts', 'export const DEFAULT_LIMITS = { LIST_DEFAULT_LIMIT: 20 } as const;\n');
      writeFixture(dir, 'packages/memory-core/src/connectors/registry.ts', 'export const CONNECTOR_REGISTRY = [];\n');
      writeFixture(dir, 'packages/memory-core/src/store/db.ts', 'export const ok = true;\n');
      writeFixture(dir, 'packages/olympus/src/gate/scope.ts', 'export const ok = true;\n');
      writeFixture(dir, 'packages/olympus/src/surfaces/cli/main.ts', 'export const ok = true;\n');
      writeFixture(dir, 'packages/models/src/index.ts', 'export const ok = true;\n');
      return dir;
    };

    const cleanReport = runChecks({ rootDir: makeCleanTree('clean') });
    if (cleanReport.breaches.length === 0) console.log('SELF-TEST PASS [clean tree]: 0 breaches');
    else { ok = false; console.error('SELF-TEST FAIL [clean tree]: unexpected breaches:', cleanReport.breaches); }

    const scenarios: readonly { rule: number; label: string; setup: (dir: string) => CheckOptions }[] = [
      {
        rule: 1, label: 'v1 import escaping v2/',
        setup: (dir) => {
          writeFixture(dir, 'packages/olympus/src/bad.ts', "import x from '../../../../src/cli.ts';\nexport { x };\n");
          return { rootDir: dir };
        },
      },
      {
        rule: 2, label: 'surface importing store',
        setup: (dir) => {
          writeFixture(dir, 'packages/olympus/src/surfaces/cli/bad.ts', "import { db } from '../../../memory-core/src/store/db.ts';\nexport { db };\n");
          return { rootDir: dir };
        },
      },
      {
        rule: 3, label: 'ReadScope level 10 built outside gate',
        setup: (dir) => {
          writeFixture(dir, 'packages/olympus/src/engine/bad.ts', "import { createElevatedReadScope } from '@olympus/memory-core';\nexport const s = createElevatedReadScope({ maxLevel: 10, callerId: 'x', reason: 'bad' });\n");
          return { rootDir: dir };
        },
      },
      {
        rule: 4, label: 'source id outside connector folder and registry',
        setup: (dir) => {
          writeFixture(dir, 'connectors/acme-chat/src/index.ts', 'export const id = "acme-chat";\n');
          writeFixture(dir, 'packages/olympus/src/engine/bad.ts', 'export const src = "acme-chat";\n');
          return { rootDir: dir };
        },
      },
      {
        rule: 5, label: 'model/provider name outside models.yaml and providers/',
        setup: (dir) => {
          writeFixture(dir, 'packages/models/models.yaml', 'models:\n  demo-fast:\n    short_name: demo-fast\n    provider: acme-inference\n    url: https://api.acme-inference.example\n');
          writeFixture(dir, 'packages/models/src/providers/acme-inference.ts', 'export const p = 1;\n');
          writeFixture(dir, 'packages/olympus/src/engine/bad.ts', 'export const m = "demo-fast";\n');
          return { rootDir: dir };
        },
      },
      {
        rule: 6, label: 'banned old level name',
        setup: (dir) => {
          writeFixture(dir, 'packages/olympus/src/engine/bad.ts', `export const tier = '${['pers', 'onal'].join('')}';\n`);
          return { rootDir: dir };
        },
      },
      {
        rule: 7, label: 'practice ask text in src/',
        setup: (dir) => {
          const asksFile = join(dir, 'asks.md');
          writeFileSync(asksFile, '- What did Dr. Novak say about the Lisbon invoice?\n', 'utf8');
          writeFixture(dir, 'packages/olympus/src/engine/bad.ts', 'export const q = "What did Dr. Novak say about the Lisbon invoice?";\n');
          return { rootDir: dir, asksPath: asksFile };
        },
      },
      {
        rule: 8, label: 'file exceeding 800 lines in src/',
        setup: (dir) => {
          writeFixture(dir, 'packages/olympus/src/engine/huge.ts', Array.from({ length: 805 }, (_, i) => `export const v${i} = ${i};`).join('\n'));
          return { rootDir: dir };
        },
      },
      {
        rule: 9, label: 'timeout number outside limits.ts and disallowed env var',
        setup: (dir) => {
          writeFixture(dir, 'packages/olympus/src/engine/bad.ts', 'export const t = setTimeout(() => {}, 30000);\nexport const e = process.env.OLYMPUS_SECRET_FLAG;\n');
          return { rootDir: dir };
        },
      },
      {
        rule: 10, label: 'protected-file checksum mismatch',
        setup: (dir) => {
          const checksumsFile = join(dir, 'checksums.json');
          writeFileSync(checksumsFile, JSON.stringify({ 'packages/olympus/src/gate/scope.ts': '0'.repeat(64) }), 'utf8');
          return { rootDir: dir, checksumsPath: checksumsFile };
        },
      },
    ];

    for (const s of scenarios) {
      const report = runChecks(s.setup(makeCleanTree(`rule-${s.rule}`)));
      const matched = report.breaches.filter((b) => b.rule === s.rule);
      if (matched.length > 0) {
        const b = matched[0]!;
        console.log(`SELF-TEST PASS [rule ${s.rule} — ${s.label}]: caught -> rule ${b.rule}: ${b.path}:${b.line}: ${b.reason}`);
      } else {
        ok = false;
        console.error(`SELF-TEST FAIL [rule ${s.rule} — ${s.label}]: expected rule ${s.rule} breach, got ${report.breaches.length}`);
      }
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
  return ok;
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
  if (args.selfTest) process.exit(runSelfTest() ? 0 : 1);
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
