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
 * The kinds of Secure information an item can hold under the owner's policy (`privateKind` in the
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
 * calibration of 5 Oct 2026). The key is the model's word lower-cased, with spaces and hyphens as
 * `_`.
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
export const JUDGE_REPLY_FORMAT = `{"verdicts":[{"i":1,"category":${quotedChoices(JUDGE_CATEGORIES)},"ownRecord":true|false,"privateKind":${quotedChoices(JUDGE_SECURE_KINDS)},"confidence":<number from 0 to 1>,"tier":${quotedChoices(Object.keys(JUDGE_TIER_WORDS))}}]}`;

/** One item's verdict, as read from a reply. */
export interface JudgeReplyVerdict {
  /** The item index the prompt asked about (`i`). */
  readonly index: number;
  /** `LEVEL_PRIVATE` or `LEVEL_SECURE`, after the rules below. */
  readonly level: typeof LEVEL_PRIVATE | typeof LEVEL_SECURE;
  /** From the list; for a Secure verdict an unlisted word maps through the synonyms, else `other`. */
  readonly category: JudgeCategory;
  /** A number from 0 to 1. */
  readonly confidence: number;
}

/**
 * Reads a judge's reply. Carries v1's parser whole (tag `v1.5.0`, translated in one pass: v1's
 * lowest word is `private`, v1's `private` is `secure`).
 *
 * - The reply is one JSON object (a code fence around it is removed) with a `verdicts` array;
 *   anything else has no verdicts.
 * - Per entry: `i` is an integer in `expected`; an index answered twice has no verdict.
 * - The tier is one of the two words in `JUDGE_TIER_WORDS`.
 * - The category is a string. For the lowest level it must be on the list. For Secure, a listed
 *   word is kept, else it is mapped through `JUDGE_CATEGORY_SYNONYMS`, else it is `other`.
 * - The confidence is a finite number from 0 to 1.
 * - `ownRecord` is a boolean and `privateKind` is in `JUDGE_SECURE_KINDS`, except that a Secure
 *   verdict with both absent is kept as Secure.
 * - A lowest-level verdict with `ownRecord` false and a kind other than `none` is no verdict.
 * - A verdict with `ownRecord` true and a kind other than `none` is Secure whatever its tier word.
 * - The lowest level is answered only when the tier word says so and the kind is `none`.
 * - An entry that is no verdict leaves its item without one; one bad entry never fails the others.
 *
 * The map holds only the items that have a verdict. Pure: no I/O, no clock, no model.
 */
export function readJudgeReply(
  text: string,
  expected: ReadonlySet<number>,
): ReadonlyMap<number, JudgeReplyVerdict> {
  void text;
  void expected;
  throw new Error('readJudgeReply: body not built yet (Amendment 52, Neon job on lane/l0)');
}
