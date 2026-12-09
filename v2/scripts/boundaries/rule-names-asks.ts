// Rules 4, 5, 6 & 7 boundary checks:
// - Rule 4: source ids outside connectors/ and registry
// - Rule 5: model and provider names outside models.yaml and providers/
// - Rule 6: banned legacy v1 level and lane names
// - Rule 7: question-classifier patterns and practice ask text in code

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import {
  isModuleSpecifierNode,
  parseSourceFile,
  staticStringValue,
  toPosix,
} from '../check-boundaries-ast.ts';
import { walkFiles, type AddBreach } from './types.ts';

/** Rule 5's one exempt file: v1's vector facts, constants only (L0 Amendment 45). */
export const RULE_5_EXEMPT: ReadonlySet<string> = new Set([
  'tools/migrate-v1/src/write/v1-vector-facts.ts',
]);

const RULE_6_EXEMPT = new Set([
  'tools/migrate-v1/src/read/v1-levels.ts',
  'proving-ground/archive/v1-names.ts',
  'proving-ground/archive/V1_FIXTURE.md',
]);

// Constructed dynamically so this module itself holds zero banned tokens.
const BANNED_OLD_PATTERNS: readonly { readonly regex: RegExp; readonly label: string }[] = [
  { regex: new RegExp(`\\b${['pers', 'onal'].join('')}\\b`, 'i'), label: 'old lowest-level name' },
  {
    regex: new RegExp(`\\b${['clo', 'ud'].join('')}[ _-]?${['mod', 'el'].join('')}s?\\b`, 'i'),
    label: 'old private-model name',
  },
  {
    regex: new RegExp(`\\b${['clo', 'ud'].join('')}[ _-]?${['age', 'nt'].join('')}s?\\b`, 'i'),
    label: 'old private-agent name',
  },
  {
    regex: new RegExp(`\\b${['front', 'ier'].join('')}[ _-]${['clo', 'ud'].join('')}\\b`, 'i'),
    label: 'old frontier lane name',
  },
  { regex: /\bS[0-3]\b/, label: 'legacy S-code' },
];

const CLASSIFIER_NAMES = new Set([
  'classifyQuestion',
  'questionClassifier',
  'matchQuestionTemplate',
  'answerTemplate',
  'parseQuestionIntent',
]);
const QUESTION_PATTERN_RE = /\b(?:what|when|who|where|how\s+many|list\s+my|show\s+my|find\s+my)\b/i;
const JSON_QUESTION_KEYS = new Set(['question', 'questions']);

function splitCompoundWords(line: string): string {
  return line
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/_/g, ' ');
}

export function collectSourceIds(rootDir: string): string[] {
  const ids = new Set<string>();
  const connectorsDir = join(rootDir, 'connectors');
  if (existsSync(connectorsDir)) {
    for (const entry of readdirSync(connectorsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) ids.add(entry.name);
    }
  }
  const registryFile = join(rootDir, 'packages/memory-core/src/connectors/registry.ts');
  if (existsSync(registryFile)) {
    const sf = parseSourceFile(
      'packages/memory-core/src/connectors/registry.ts',
      readFileSync(registryFile, 'utf8'),
    );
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

export function collectModelAndProviderTokens(rootDir: string): string[] {
  const tokens = new Set<string>();
  const ignoreGeneric = new Set(['local', 'server', 'index', 'types', 'base', 'default']);
  const hostRe = /https?:\/\/([a-z0-9.-]+\.[a-z]{2,})/gi;

  const providersDir = join(rootDir, 'packages/models/src/providers');
  if (existsSync(providersDir)) {
    for (const file of walkFiles(providersDir)) {
      const stem = toPosix(relative(providersDir, file))
        .split('/')[0]!
        .replace(/\.(ts|js|mjs)$/, '');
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
        const field = /^(?:short_name|provider|provider_model_id)\s*:\s*['"]?([^'"\s]+)['"]?/i.exec(
          line,
        );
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

function collectQuestionStringsFromJson(
  value: unknown,
  out: string[],
  inQuestionContext: boolean,
): void {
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

export function collectAskStrings(asksPath: string): string[] {
  const raw = readFileSync(asksPath, 'utf8');
  const asks: string[] = [];
  if (asksPath.toLowerCase().endsWith('.json')) {
    const parsed: unknown = JSON.parse(raw);
    const isTopLevelStringList =
      Array.isArray(parsed) && parsed.every((x) => typeof x === 'string');
    collectQuestionStringsFromJson(parsed, asks, isTopLevelStringList);
    return [...new Set(asks)];
  }
  for (const rawLine of raw.split('\n')) {
    const cleaned = rawLine
      .replace(/^\s*[-*0-9.)#]+\s*/, '')
      .replace(/^["']|["']$/g, '')
      .trim();
    if (cleaned.length >= 16) asks.push(cleaned);
  }
  return [...new Set(asks)];
}

export function checkRule4AstNode(
  node: ts.Node,
  rel: string,
  line: number,
  sourceIds: readonly string[],
  add: AddBreach,
): void {
  if (isModuleSpecifierNode(node)) return;
  const strVal = staticStringValue(node);
  if (strVal !== null) {
    const lower = strVal.toLowerCase();
    for (const sourceId of sourceIds) {
      const sid = sourceId.toLowerCase();
      if (lower === sid || lower.startsWith(`${sid}.`)) {
        add(
          4,
          rel,
          line,
          `references source id "${sourceId}" outside connector folder and registry`,
        );
      }
    }
  }
}

export function checkRule5AstNode(
  node: ts.Node,
  rel: string,
  line: number,
  modelTokens: readonly string[],
  add: AddBreach,
): void {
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
            new RegExp(
              `(?:^|[^a-z0-9_-])${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9_-])`,
              'i',
            ).test(text));
        if (hit)
          add(
            5,
            rel,
            line,
            `references model or provider "${token}" outside models.yaml and providers/`,
          );
      }
    }
  }
}

export function checkRule7AstNode(node: ts.Node, rel: string, line: number, add: AddBreach): void {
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

export function checkRule4Yaml(
  rel: string,
  rawLines: readonly string[],
  sourceIds: readonly string[],
  add: AddBreach,
): void {
  if (
    (rel.endsWith('.yaml') || rel.endsWith('.yml')) &&
    rel.startsWith('packages/') &&
    sourceIds.length > 0
  ) {
    for (let i = 0; i < rawLines.length; i += 1) {
      const vm = /:\s*['"]?([a-z0-9._-]+)['"]?\s*$/i.exec(rawLines[i]!.replace(/#.*$/, ''));
      if (!vm) continue;
      const val = vm[1]!.toLowerCase();
      for (const sourceId of sourceIds) {
        const sid = sourceId.toLowerCase();
        if (val === sid || val.startsWith(`${sid}.`)) {
          add(
            4,
            rel,
            i + 1,
            `YAML references source id "${sourceId}" outside connector folder and registry`,
          );
        }
      }
    }
  }
}

export function checkRule6Lines(rel: string, rawLines: readonly string[], add: AddBreach): void {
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
}

export function checkRule7AskText(
  rel: string,
  abs: string,
  raw: string,
  rawLines: readonly string[],
  askStrings: readonly string[],
  asksAbs: string | null,
  add: AddBreach,
): void {
  if (askStrings.length > 0 && (!asksAbs || abs !== asksAbs)) {
    const normalizedFile = raw.replace(/\s+/g, ' ').toLowerCase();
    for (const ask of askStrings) {
      const normAsk = ask.replace(/\s+/g, ' ').toLowerCase();
      if (normalizedFile.includes(normAsk)) {
        const idx = rawLines.findIndex((l) =>
          l.toLowerCase().includes(normAsk.slice(0, Math.min(24, normAsk.length))),
        );
        add(7, rel, idx >= 0 ? idx + 1 : 1, `contains practice ask text "${ask.slice(0, 48)}..."`);
      }
    }
  }
}
