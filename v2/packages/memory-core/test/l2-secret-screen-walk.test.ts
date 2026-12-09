import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FIXTURE_CFG } from '../../../proving-ground/archive/formats.ts';
import { buildCanaries, PLANTED_FACTS } from '../../../proving-ground/archive/world.ts';
import { SeededRng } from '../../../proving-ground/m0/lib/rng.ts';
import { expect, test, withTempDir } from '../../../testkit.ts';
import type { SecretScreenInput } from '../src/contracts/secret-screen.ts';
import { defaultSecretScreen } from '../src/secrets/index.ts';
import {
  hasSecretPatternHit,
  secretScreeningVariants,
  SHARED_SECRET_PATTERNS,
} from '../src/secrets/patterns.ts';

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
type Metadata = Record<string, Json>;

const MASK = '[REDACTED]';
const FIRST_SECRET_KEY = 'password: saffron42!';
const SECOND_SECRET_KEY = 'password: orchid93!';
const LUNCH = 'Lunch at noon!';

function detectorFires(text: string): boolean {
  const variants = secretScreeningVariants(text);
  return SHARED_SECRET_PATTERNS.some((pattern) => hasSecretPatternHit(text, pattern, variants));
}

function nextMask(occupied: Set<string>): string {
  if (!occupied.has(MASK)) return MASK;
  for (let suffix = 2; ; suffix++) {
    const candidate = `[REDACTED ${suffix}]`;
    if (!occupied.has(candidate)) return candidate;
  }
}

function referenceMetadata(metadata: Metadata) {
  let replaced = false;
  function redact(): string {
    replaced = true;
    return MASK;
  }
  function walk(value: Json, key?: string): Json {
    if (Array.isArray(value)) return value.map((child) => walk(child, key));
    if (value !== null && typeof value === 'object') {
      const entries = Object.entries(value).map(([name, child]) => ({
        name,
        child,
        hit: detectorFires(name),
      }));
      const occupied = new Set(entries.filter(({ hit }) => !hit).map(({ name }) => name));
      return Object.fromEntries(
        entries.map(({ name, child, hit }) => {
          const outputKey = hit ? nextMask(occupied) : name;
          if (hit) replaced = true;
          occupied.add(outputKey);
          return [outputKey, walk(child, hit ? undefined : name)];
        }),
      );
    }
    const hasText = typeof value === 'string' || typeof value === 'number';
    const ownHit = typeof value === 'string' && detectorFires(value);
    const pairHit = hasText && key !== undefined && detectorFires(`${key}: ${value}`);
    return ownHit || pairHit ? redact() : value;
  }
  const masked = walk(metadata);
  return { masked, replaced };
}

interface Row {
  readonly label: string;
  readonly metadata: Metadata;
  readonly body: string | null;
}

async function checkRows(rows: Iterable<Row>): Promise<void> {
  await withTempDir('l2-secret-screen-walk-', async (dir) => {
    const path = join(dir, 'metadata-trees.json');
    await writeFile(path, JSON.stringify([...rows]));
    const recorded: Row[] = JSON.parse(await readFile(path, 'utf8'));
    const violations: { row: string; properties: string[] }[] = [];
    for (const { label, metadata, body } of recorded) {
      const input: SecretScreenInput = { title: null, body_text: body, metadata };
      const expected = referenceMetadata(metadata);
      const actual = defaultSecretScreen.screen(input);
      const properties = [];
      if (
        actual.secret_detected !== (expected.replaced || (body !== null && detectorFires(body)))
      ) {
        properties.push('Secret flag disagrees with the reference walk and body');
      }
      // JSON serialization compares values, member counts and ordering at every depth.
      if (JSON.stringify(actual.masked_metadata) !== JSON.stringify(expected.masked)) {
        properties.push('metadata disagrees with the reference walk on masking or ordered shape');
      }
      if (properties.length) violations.push({ row: label, properties });
    }
    expect(violations[0] ?? null).toEqual(null);
  });
}

test('wall 2 walk preserves both members when two metadata keys need redaction', async () => {
  await checkRows([
    {
      label: 'two matching keys',
      metadata: { [FIRST_SECRET_KEY]: 'a', [SECOND_SECRET_KEY]: 'b' },
      body: null,
    },
  ]);
});

test('wall 2 walk screens only the colon pair and leaves an ordinary API-key note clear', async () => {
  await checkRows([{ label: 'ordinary API-key note', metadata: { api_key: LUNCH }, body: null }]);
});

function* generatedRows(): Generator<Row> {
  const archiveSecrets = buildCanaries(new SeededRng(42))
    .filter(({ level_name }) => level_name === 'Secret')
    .map(({ token }) => 'Password: ' + token);
  const keys = ['note', 'password', 'api_key', 'backup_codes', FIRST_SECRET_KEY, ...archiveSecrets];
  const values = [
    null,
    false,
    true,
    '',
    0,
    48291735,
    'pancakes',
    'required',
    LUNCH,
    'correct horse battery staple',
    PLANTED_FACTS.pdfClause,
    ...FIXTURE_CFG.nearMisses,
    ...archiveSecrets,
  ];
  for (const [keyIndex, key] of keys.entries()) {
    for (const [valueIndex, value] of values.entries()) {
      const entry = { [key]: value };
      const label = `key ${keyIndex}, leaf ${valueIndex}`;
      yield { label: label + ', flat', metadata: entry, body: null };
      yield {
        label: label + ', nearest key in nested lists',
        metadata: { row: [{ [key]: [[value], { note: value }] }] },
        body: archiveSecrets[0]!,
      };
      yield {
        label: label + ', redaction names already occupied',
        metadata: {
          nested: [
            {
              [FIRST_SECRET_KEY]: entry,
              [MASK]: false,
              [SECOND_SECRET_KEY]: value,
              '[REDACTED 3]': null,
            },
          ],
        },
        body: PLANTED_FACTS.voiceTranscript,
      };
    }
  }
}

test('wall 2 generated JSON trees match the three detector questions and preserve ordered shape', async () => {
  await checkRows(generatedRows());
});
