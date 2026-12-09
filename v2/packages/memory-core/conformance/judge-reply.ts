import { describe, expect, test } from '../../../testkit.ts';
import {
  JUDGE_REPLY_FORMAT,
  JUDGE_SECURE_KINDS,
  type JudgeCategory,
  type JudgeReplyVerdict,
  readJudgeReply,
} from '../src/contracts/judge-reply.ts';
import { LEVEL_PRIVATE, LEVEL_SECURE } from '../src/types.ts';

type Tier = 'private' | 'secure';
type Level = JudgeReplyVerdict['level'];

// Tagged parser outcomes, translated into the current wire words. Tuple columns are:
// kind none, any other listed kind, an unlisted kind, and absent kind.
type KindOutcomes = readonly [Level?, Level?, Level?, Level?];
const records: readonly {
  readonly value: unknown;
  readonly label: string;
  readonly private: KindOutcomes;
  readonly secure: KindOutcomes;
}[] = [
  {
    value: true,
    label: 'true',
    private: [LEVEL_PRIVATE, LEVEL_SECURE],
    secure: [LEVEL_SECURE, LEVEL_SECURE],
  },
  {
    value: false,
    label: 'false',
    private: [LEVEL_PRIVATE],
    secure: [LEVEL_SECURE, LEVEL_SECURE],
  },
  {
    value: undefined,
    label: 'absent',
    private: [],
    secure: [undefined, undefined, undefined, LEVEL_SECURE],
  },
  { value: 'true', label: 'string', private: [], secure: [] },
];

const kinds = [
  ...JUDGE_SECURE_KINDS.map((value) => ({ value, label: value, column: value === 'none' ? 0 : 1 })),
  { value: 'unlisted', label: 'unlisted', column: 2 },
  { value: undefined, label: 'absent', column: 3 },
];

const tiers: readonly { value: string | undefined; label: string; column?: Tier }[] = [
  { value: 'private', label: 'private', column: 'private' },
  { value: 'secure', label: 'secure', column: 'secure' },
  { value: 'other', label: 'other' },
  { value: undefined, label: 'absent' },
];

const categories: readonly {
  readonly value: unknown;
  readonly label: string;
  readonly private?: JudgeCategory;
  readonly secure?: JudgeCategory;
}[] = [
  { value: 'work', label: 'listed', private: 'work', secure: 'work' },
  { value: 'Health', label: 'Health', secure: 'health' },
  { value: ' health ', label: 'health with surrounding spaces', secure: 'health' },
  { value: 'Mental Health', label: 'Mental Health', secure: 'therapy' },
  { value: 'mental-health', label: 'mental-health', secure: 'therapy' },
  { value: ' Mental-Health ', label: 'synonym', secure: 'therapy' },
  { value: 'unlisted', label: 'unlisted', secure: 'other' },
  { value: undefined, label: 'absent' },
  { value: 1, label: 'number' },
];

const confidences = [
  { value: 0, label: '0', expected: 0 },
  { value: 0.5, label: '0.5', expected: 0.5 },
  { value: 1, label: '1', expected: 1 },
  { value: -0.01, label: 'below 0' },
  { value: 1.01, label: 'above 1' },
  { value: Number.NaN, label: 'NaN (JSON null)' },
  { value: undefined, label: 'absent' },
];

const reply = (...verdicts: unknown[]): string => JSON.stringify({ verdicts });

const privateEntry = {
  i: 1,
  tier: 'private',
  category: 'work',
  ownRecord: false,
  secureKind: 'none',
  confidence: 0.5,
};
const secureEntry = {
  i: 2,
  tier: 'secure',
  category: 'health',
  ownRecord: true,
  secureKind: 'health',
  confidence: 1,
};
const privateVerdict: JudgeReplyVerdict = {
  index: 1,
  level: LEVEL_PRIVATE,
  category: 'work',
  confidence: 0.5,
};
const secureVerdict: JudgeReplyVerdict = {
  index: 2,
  level: LEVEL_SECURE,
  category: 'health',
  confidence: 1,
};

const replyCases: readonly {
  readonly name: string;
  readonly text: string;
  readonly wanted: readonly JudgeReplyVerdict[];
  readonly indices?: readonly number[];
}[] = [
  { name: 'rejects non-JSON text', text: 'a reply', wanted: [] },
  {
    name: 'accepts a fenced JSON object',
    text: ['', '```json', reply(privateEntry), '```', ''].join('\n'),
    wanted: [privateVerdict],
  },
  { name: 'rejects a top-level array', text: JSON.stringify([privateEntry]), wanted: [] },
  { name: 'rejects a missing verdicts field', text: '{}', wanted: [] },
  {
    name: 'rejects a verdicts object',
    text: JSON.stringify({ verdicts: privateEntry }),
    wanted: [],
  },
  {
    name: 'ignores an index that was not asked',
    text: reply(privateEntry, { ...secureEntry, i: 3 }),
    wanted: [privateVerdict],
  },
  {
    name: 'rejects a non-integer index even when asked',
    text: reply(privateEntry, { ...secureEntry, i: 1.5 }),
    indices: [1, 1.5],
    wanted: [privateVerdict],
  },
  {
    name: 'discards both answers to a duplicate index and keeps the distinct index',
    text: reply(privateEntry, secureEntry, { ...privateEntry, confidence: 0 }),
    wanted: [secureVerdict],
  },
  {
    name: 'a malformed first answer still counts toward a duplicate index',
    text: reply({ i: 1 }, secureEntry, privateEntry),
    wanted: [secureVerdict],
  },
  {
    name: 'a malformed second answer still counts toward a duplicate index',
    text: reply(privateEntry, secureEntry, { i: 1 }),
    wanted: [secureVerdict],
  },
  {
    name: 'keeps good entries on both sides of a malformed entry',
    text: reply(privateEntry, { ...secureEntry, i: 3, confidence: '1' }, secureEntry),
    indices: [1, 2, 3],
    wanted: [privateVerdict, secureVerdict],
  },
  {
    name: 'rejects a bare NaN token as malformed JSON',
    text: reply(privateEntry).replace('"confidence":0.5', '"confidence":NaN'),
    wanted: [],
  },
  {
    name: 'drops a non-finite confidence decoded from valid JSON',
    text: reply(privateEntry, secureEntry).replace('"confidence":0.5', '"confidence":1e999'),
    wanted: [secureVerdict],
  },
  {
    name: 'returns normalized listed categories and maps Secure synonyms and unknown words',
    text: reply(
      { ...secureEntry, i: 1, category: ' CONTRACTS ' },
      { ...secureEntry, category: '  HEALTH ' },
      { ...secureEntry, i: 3, category: 'unlisted' },
      { ...privateEntry, i: 4, category: 'unlisted' },
      { ...secureEntry, i: 5, category: 'constructor' },
    ),
    indices: [1, 2, 3, 4, 5],
    wanted: [
      { ...secureVerdict, index: 1, category: 'legal' },
      secureVerdict,
      { ...secureVerdict, index: 3, category: 'other' },
      { ...secureVerdict, index: 5, category: 'other' },
    ],
  },
];

export function runJudgeReplyConformance(read = readJudgeReply): void {
  describe('Judge reply conformance (Amendment 52)', () => {
    test('format line matches the translated prompt character for character', () => {
      expect(JUDGE_REPLY_FORMAT).toBe(
        [
          '{"verdicts":[{"i":1,"category":',
          '"health"|"therapy"|"financial"|"legal"|"identity"|"intimate"|"family"|',
          '"work"|"reference"|"ordinary"|"other","ownRecord":true|false,"secureKind":',
          '"none"|"health"|"therapy"|"financial"|"legal"|"identity"|"intimate"|"family"|"other",',
          '"confidence":<number from 0 to 1>,"tier":"private"|"secure"}]}',
        ].join(''),
      );
    });

    for (const { name, text, wanted, indices = [1, 2] } of replyCases) {
      test(name, () => {
        expect(read(text, new Set(indices))).toEqual(new Map(wanted.map((v) => [v.index, v])));
      });
    }

    for (const tier of tiers) {
      for (const record of records) {
        test(`legacy privateKind is absent for tier=${tier.label}, ownRecord=${record.label}`, () => {
          const text = reply({
            i: 1,
            tier: tier.value,
            ownRecord: record.value,
            privateKind: 'none',
            category: 'health',
            confidence: 1,
          });
          const wanted =
            tier.value === 'secure' && record.value === undefined
              ? new Map([[1, { ...secureVerdict, index: 1 }]])
              : new Map();
          expect(read(text, new Set([1]))).toEqual(wanted);
        });
      }
    }

    // The lowest level is answered only when the tier is `private` and `secureKind` is `none`.
    for (const tier of tiers) {
      for (const record of records) {
        for (const kind of kinds) {
          for (const category of categories) {
            for (const confidence of confidences) {
              const label = [
                `tier=${tier.label}`,
                `ownRecord=${record.label}`,
                `secureKind=${kind.label}`,
                `category=${category.label}`,
                `confidence=${confidence.label}`,
              ].join(', ');
              test(label, () => {
                const text = reply({
                  i: 1,
                  tier: tier.value,
                  ownRecord: record.value,
                  secureKind: kind.value,
                  category: category.value,
                  confidence: confidence.value,
                });
                const actual = read(text, new Set([1]));
                if ([...actual.values()].some((verdict) => verdict.level === LEVEL_PRIVATE)) {
                  expect(tier.value === 'private' && kind.value === 'none').toBe(true);
                }

                const level = tier.column && record[tier.column][kind.column];
                const listedCategory = tier.column && category[tier.column];
                const expected = new Map<number, JudgeReplyVerdict>();
                if (level !== undefined && listedCategory && confidence.expected !== undefined) {
                  expected.set(1, {
                    index: 1,
                    level,
                    category: listedCategory,
                    confidence: confidence.expected,
                  });
                }
                expect(actual).toEqual(expected);
              });
            }
          }
        }
      }
    }
  });
}
