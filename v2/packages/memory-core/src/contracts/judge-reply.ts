// The judge's reply: one definition (L0 Amendment 52). The prompt the sort job sends ends with
// `JUDGE_REPLY_FORMAT`; every text codec reads a reply only through `readJudgeReply`. No lane holds
// a tier word, a list or a verdict rule of its own.

import { LEVEL_PRIVATE, LEVEL_SECURE } from '../types.ts';

/** The two tier words a reply may give, and the level each means. `private` is the lowest level. */
export const JUDGE_TIER_WORDS = {
  private: LEVEL_PRIVATE,
  secure: LEVEL_SECURE,
} as const;
export type JudgeTierWord = keyof typeof JUDGE_TIER_WORDS;

/** The topic list. `category` is the item's topic, never a level decision. */
export const JUDGE_CATEGORIES = [
  'health',
  'therapy',
  'financial',
  'legal',
  'identity',
  'intimate',
  'family',
  'work',
  'reference',
  'ordinary',
  'other',
] as const;
export type JudgeCategory = (typeof JUDGE_CATEGORIES)[number];

/**
 * The kinds of Secure information an item can hold under the owner's policy (`secureKind` in the
 * reply). `none` means it holds none.
 */
export const JUDGE_SECURE_KINDS = [
  'none',
  'health',
  'therapy',
  'financial',
  'legal',
  'identity',
  'intimate',
  'family',
  'other',
] as const;
export type JudgeSecureKind = (typeof JUDGE_SECURE_KINDS)[number];

/**
 * Words a model uses for a listed category, read only for a Secure verdict (carried from v1's
 * calibration of 5 Oct 2026). The key is the model's word after normalising (see `readJudgeReply`).
 */
export const JUDGE_CATEGORY_SYNONYMS: Readonly<Record<string, JudgeCategory>> = {
  insurance: 'financial',
  money: 'financial',
  finance: 'financial',
  tax: 'financial',
  medical: 'health',
  mental_health: 'therapy',
  contract: 'legal',
  contracts: 'legal',
  immigration: 'legal',
  relationship: 'intimate',
  relationships: 'intimate',
};

const quotedChoices = (words: readonly string[]): string => words.map((w) => `"${w}"`).join('|');

/** The prompt's last line: the one reply shape, built from the lists above. */
export const JUDGE_REPLY_FORMAT = `{"verdicts":[{"i":1,"category":${quotedChoices(JUDGE_CATEGORIES)},"ownRecord":true|false,"secureKind":${quotedChoices(JUDGE_SECURE_KINDS)},"confidence":<number from 0 to 1>,"tier":${quotedChoices(Object.keys(JUDGE_TIER_WORDS))}}]}`;

/** One item's verdict, as read from a reply. */
export interface JudgeReplyVerdict {
  /** The item index the prompt asked about (`i`). */
  readonly index: number;
  /** `LEVEL_PRIVATE` or `LEVEL_SECURE`, after the rules below. */
  readonly level: typeof LEVEL_PRIVATE | typeof LEVEL_SECURE;
  /** From the list; for a Secure verdict an unlisted word is normalised, then mapped (see below). */
  readonly category: JudgeCategory;
  /** A number from 0 to 1. */
  readonly confidence: number;
}

/**
 * Reads a judge's reply. Carries v1's parser whole (tag `v1.5.0`, translated in one pass: v1's
 * lowest word is `private`, v1's `private` is `secure`, and v1's `privateKind` field is
 * `secureKind`, because in 2.0 `private` names the lowest level).
 *
 * - The reply is one JSON object (a code fence around it is removed) with a `verdicts` array;
 *   anything else has no verdicts.
 * - Per entry: `i` is an integer in `expected`; an index answered twice has no verdict.
 * - The tier is one of the two words in `JUDGE_TIER_WORDS`.
 * - The category is a string. A word exactly on the list is kept at either level. Otherwise, for
 *   the lowest level there is no verdict; for Secure the word is trimmed, lower-cased and each run
 *   of spaces and hyphens becomes `_`, and then a listed word is kept, else its entry in
 *   `JUDGE_CATEGORY_SYNONYMS`, else `other`.
 * - The confidence is a finite number from 0 to 1.
 * - `ownRecord` is a boolean and `secureKind` is in `JUDGE_SECURE_KINDS`, except that a Secure
 *   verdict with both absent is kept as Secure. A reply field named `privateKind` is not read: an
 *   entry carrying it and no `secureKind` has the kind absent.
 * - A lowest-level verdict with `ownRecord` false and a kind other than `none` is no verdict.
 * - A verdict with `ownRecord` true and a kind other than `none` is Secure whatever its tier word.
 * - The lowest level is answered only when the tier word says so and `secureKind` is `none`.
 * - An entry that is no verdict leaves its item without one; one bad entry never fails the others.
 *
 * The map holds only the items that have a verdict. Pure: no I/O, no clock, no model.
 */
export function readJudgeReply(
  text: string,
  expected: ReadonlySet<number>,
): ReadonlyMap<number, JudgeReplyVerdict> {
  const verdicts = new Map<number, JudgeReplyVerdict>();
  const record = parseStrictJsonObject(text);
  if (!record || !Array.isArray(record.verdicts)) return verdicts;

  const seen = new Set<number>();
  const repeated = new Set<number>();

  for (const entry of record.verdicts) {
    if (!isRecord(entry)) continue;
    const i = entry.i;
    if (typeof i !== 'number' || !Number.isInteger(i) || !expected.has(i)) continue;
    if (seen.has(i)) {
      repeated.add(i);
      continue;
    }
    seen.add(i);

    const tier = entry.tier;
    if (!isJudgeTierWord(tier)) continue;
    const rawLevel = JUDGE_TIER_WORDS[tier];

    if (typeof entry.category !== 'string') continue;
    const category = resolveJudgeCategory(entry.category, rawLevel);
    if (!category) continue;

    if (!isUnitConfidence(entry.confidence)) continue;

    let ownRecord: boolean;
    let secureKind: JudgeSecureKind;
    if (
      rawLevel === LEVEL_SECURE &&
      entry.ownRecord === undefined &&
      entry.secureKind === undefined
    ) {
      ownRecord = false;
      secureKind = 'other';
    } else if (typeof entry.ownRecord === 'boolean' && isJudgeSecureKind(entry.secureKind)) {
      ownRecord = entry.ownRecord;
      secureKind = entry.secureKind;
    } else {
      continue;
    }

    if (rawLevel === LEVEL_PRIVATE && !ownRecord && secureKind !== 'none') continue;

    const level = recordRequiresSecure(ownRecord, secureKind) ? LEVEL_SECURE : rawLevel;
    verdicts.set(i, { index: i, level, category, confidence: entry.confidence });
  }

  for (const i of repeated) verdicts.delete(i);
  return verdicts;
}

const JUDGE_CATEGORY_SET: ReadonlySet<string> = new Set(JUDGE_CATEGORIES);
const JUDGE_SECURE_KIND_SET: ReadonlySet<string> = new Set(JUDGE_SECURE_KINDS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStrictJsonObject(text: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripCodeFences(text.trim()));
  } catch {
    return undefined;
  }
  return isRecord(parsed) ? parsed : undefined;
}

function stripCodeFences(text: string): string {
  if (!text.startsWith('```')) return text;
  const withoutOpen = text.replace(/^```[a-zA-Z]*\s*\n?/, '');
  return withoutOpen.replace(/\n?```\s*$/, '').trim();
}

function isUnitConfidence(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function isJudgeTierWord(value: unknown): value is JudgeTierWord {
  return typeof value === 'string' && Object.hasOwn(JUDGE_TIER_WORDS, value);
}

function isJudgeCategory(value: string): value is JudgeCategory {
  return JUDGE_CATEGORY_SET.has(value);
}

function isJudgeSecureKind(value: unknown): value is JudgeSecureKind {
  return typeof value === 'string' && JUDGE_SECURE_KIND_SET.has(value);
}

function resolveJudgeCategory(
  raw: string,
  level: typeof LEVEL_PRIVATE | typeof LEVEL_SECURE,
): JudgeCategory | undefined {
  if (isJudgeCategory(raw)) return raw;
  if (level !== LEVEL_SECURE) return undefined;
  const key = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (isJudgeCategory(key)) return key;
  if (Object.hasOwn(JUDGE_CATEGORY_SYNONYMS, key)) {
    return JUDGE_CATEGORY_SYNONYMS[key] ?? 'other';
  }
  return 'other';
}

function recordRequiresSecure(ownRecord: boolean, secureKind: JudgeSecureKind): boolean {
  return ownRecord && secureKind !== 'none';
}
