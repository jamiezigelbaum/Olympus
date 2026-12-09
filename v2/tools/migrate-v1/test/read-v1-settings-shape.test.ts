import { readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { writeV1Ledger, writeV1Store } from '../../../proving-ground/archive/v1-writer.ts';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { createV1Reader } from '../src/read/index.ts';
import {
  BODY,
  doorDeps,
  ledgerRow,
  locator,
  makePaths,
  storeRows,
  storeStem,
} from './reader-door-fixtures.ts';
import { plantSettingsCopy, settingsFixtures } from './settings-writer-fixtures.ts';

type Fixture = (typeof settingsFixtures)[number];
type Place = readonly (string | number)[];
type StopCode =
  | 'not a document'
  | 'wrong type'
  | 'unknown field'
  | 'unknown value'
  | 'missing field'
  | 'no_member';
type Mutation = {
  place: Place;
  code: StopCode;
  value: unknown;
  remove?: boolean;
  optional?: boolean;
};

const item = { id: 'settings-whole-copy-file' };
const unknownKey = 'planted-unknown-property';
const unknownValue = 'planted-unknown-value';

function setup(dir: string) {
  const paths = makePaths(dir);
  const stem = storeStem(paths.root);
  writeV1Store(`${stem}.sqlite`, storeRows(item, BODY));
  writeV1Ledger(`${stem}.tier-ledger.sqlite`, { tier_items: [ledgerRow(item)] });
  return paths;
}

function formatPlace(place: Place, template = false) {
  return place.reduce<string>((path, key) => {
    if (typeof key === 'number') return path + (template ? '[]' : `[${key}]`);
    return path ? `${path}.${key}` : key;
  }, '');
}

function* mutations(value: unknown, fixture: Fixture, place: Place = []): Generator<Mutation> {
  const code = place.length ? 'wrong type' : 'not a document';
  yield { place, code, value: typeof value === 'string' ? 42 : unknownValue };
  const finite = fixture.finite[formatPlace(place, true)];
  if (finite) {
    const outside = typeof finite[0] === 'number' ? 42 : unknownValue;
    expect(finite).not.toContain(outside);
    yield { place, code: 'unknown value', value: outside };
  }
  if (Array.isArray(value)) {
    for (const [index, child] of value.entries())
      yield* mutations(child, fixture, [...place, index]);
  } else if (value !== null && typeof value === 'object') {
    yield { place, code, value: [] };
    // Report the container for an unknown key, since printing the key would leak it.
    yield { place, code: 'unknown field', value: { ...value, [unknownKey]: unknownValue } };
    const fields = Object.entries(value);
    const match = fields.length === 1 && place.at(-1) === 'match';
    const media = fixture.kind === 'ingestion_exclusions' && place.at(-1) === 'media';
    if (match || media) yield { place, code: 'no_member', value: {} };
    for (const [key, child] of fields) {
      const field = [...place, key];
      if (!match) {
        yield {
          place: field,
          code:
            fixture.kind === 'ingestion_exclusions' && key === 'media'
              ? 'no_member'
              : 'missing field',
          value: undefined,
          remove: true,
          optional: fixture.optional?.includes(formatPlace(field, true)),
        };
      }
      yield* mutations(child, fixture, field);
    }
  }
}

function change(document: unknown, { place, value, remove }: Mutation): unknown {
  if (place.length === 0) return value;
  const copy = structuredClone(document) as Record<string | number, unknown>;
  let parent = copy;
  for (const key of place.slice(0, -1)) parent = parent[key] as typeof copy;
  const field = place[place.length - 1]!;
  if (remove) delete parent[field];
  else parent[field] = value;
  return copy;
}

function plantedStrings(value: unknown): string[] {
  if (typeof value === 'string') return value ? [value] : [];
  if (value && typeof value === 'object') return Object.values(value).flatMap(plantedStrings);
  return [];
}

function readAll(
  paths: ReturnType<typeof setup>,
  ownerConfigDir: string,
  yielded: string[],
  onRules?: (count: number) => void,
) {
  const reader = createV1Reader({ ...doorDeps(paths), ownerConfigDir });
  const snapshot = reader.readDataRoot(paths.root);
  onRules?.(snapshot.ownerRules.length);
  for (const { batch } of snapshot.batches()) {
    yielded.push(...batch.items.map(({ external_id }) => external_id));
  }
}

function stopViolations(
  paths: ReturnType<typeof setup>,
  fixture: Fixture,
  path: string,
  chosen: string,
  mutation: Pick<Mutation, 'code' | 'place'>,
  planted: readonly string[],
) {
  const yielded: string[] = [];
  let message = '';
  let publishedRules = 0;
  try {
    readAll(paths, chosen, yielded, (count) => {
      publishedRules = count;
    });
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  const violations = [];
  if (!message) violations.push('reader continued');
  if (yielded.length > 0) violations.push(`yielded ${yielded.length} item(s)`);
  if (publishedRules > 0) violations.push(`published ${publishedRules} rule(s)`);
  if (!message) return violations;
  const real = realpathSync(path);
  if (!message.includes(path) && !message.includes(real)) violations.push('missing path');
  const diagnostic = message.replaceAll(real, '').replaceAll(path, '');
  const words = diagnostic.replace(/[_-]/g, ' ').toLowerCase();
  if (!words.includes(fixture.kind.replaceAll('_', ' '))) violations.push('missing kind');
  const codeText = mutation.code === 'no_member' ? diagnostic : words;
  if (!new RegExp(`\\b${mutation.code}\\b`).test(codeText)) violations.push('missing closed code');
  const place = formatPlace(mutation.place);
  // Accept JSONPath and JSON Pointer spelling, with a root marker for document-level failures.
  const pointer = '/' + mutation.place.join('/');
  const mentionsPlace = (spelling: string) =>
    mutation.code === 'no_member'
      ? new RegExp(
          `(?:^|[^\\w./]|\\$\\.)${spelling.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w/\\[]|\\.\\w)`,
        ).test(diagnostic)
      : diagnostic.includes(spelling);
  if (
    place
      ? !mentionsPlace(place) && !mentionsPlace(pointer)
      : !/\$|\broot\b|(?:^|\s)\/(?:\s|$)/i.test(diagnostic)
  ) {
    violations.push('missing place');
  }
  const disclosed = planted.some((value) =>
    new RegExp(`(?<![\\w])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`, 'i').test(
      diagnostic,
    ),
  );
  if (disclosed) violations.push('diagnostic disclosed planted content');
  return violations;
}

test('Wall 6: every writer document is accepted whole, including optional and legacy writer forms', () =>
  withTempDir('l8-valid-writer-settings-', (dir) => {
    const violations = [];
    for (const fixture of settingsFixtures) {
      const full = [fixture.populated, ...fixture.other];
      const variants = full.flatMap((document) => [
        document,
        ...[...mutations(document, fixture)]
          .filter(({ optional }) => optional)
          .map((mutation) => change(document, mutation) as Record<string, unknown>),
      ]);
      for (const [index, document] of variants.entries()) {
        const paths = setup(join(dir, fixture.kind, String(index)));
        plantSettingsCopy(paths.root, fixture.file, { exact: document });
        const yielded: string[] = [];
        try {
          readAll(paths, paths.root, yielded);
          if (yielded.length !== 1)
            violations.push({ file: fixture.file, index, yielded: yielded.length });
        } catch (error) {
          violations.push({ file: fixture.file, index, error: String(error) });
        }
      }
    }
    expect(violations).toEqual([]);
  }));

for (const position of ['chosen', 'unchosen'] as const) {
  test(`Wall 6: recursively corrupting any ${position} settings copy stops the move with a redacted diagnostic`, () =>
    withTempDir('l8-settings-mutations-', (dir) => {
      const failures = new Map<string, { count: number; first: string }>();
      for (const fixture of settingsFixtures) {
        const paths = setup(join(dir, fixture.kind));
        const other = join(paths.root, 'olympus-config');
        const damaged = position === 'chosen' ? paths.root : other;
        const path = plantSettingsCopy(damaged, fixture.file, { exact: fixture.populated });
        const document = JSON.parse(readFileSync(path, 'utf8')) as unknown;
        if (position === 'unchosen')
          plantSettingsCopy(paths.root, fixture.file, { exact: fixture.populated });
        const full = [
          document,
          ...fixture.other.filter((variant) => 'carried_owner_rules' in variant),
        ];
        for (const original of full) {
          for (const mutation of mutations(original, fixture)) {
            if (mutation.optional) continue;
            const corrupted = change(original, mutation);
            unlinkSync(path);
            plantSettingsCopy(damaged, fixture.file, { exact: corrupted });
            const problems = stopViolations(paths, fixture, path, paths.root, mutation, [
              unknownKey,
              ...plantedStrings(original),
              ...plantedStrings(corrupted),
            ]);
            for (const problem of problems) {
              const key = `${fixture.file}: ${mutation.code}: ${problem}`;
              const entry = failures.get(key);
              if (entry) entry.count++;
              else failures.set(key, { count: 1, first: formatPlace(mutation.place) || '$' });
            }
          }
        }
        // A syntax error is different from syntactically valid JSON with the wrong root.
        unlinkSync(path);
        plantSettingsCopy(damaged, fixture.file, {
          exact: Buffer.from('{"planted-unknown-property": "planted-unknown-value"'),
        });
        const invalidJson = stopViolations(
          paths,
          fixture,
          path,
          paths.root,
          {
            place: [],
            code: 'not a document',
          },
          [unknownKey, unknownValue],
        );
        for (const problem of invalidJson) {
          failures.set(`${fixture.file}: invalid JSON: ${problem}`, { count: 1, first: '$' });
        }
      }
      expect(Object.fromEntries(failures)).toEqual({});
    }));
}

for (const example of [
  {
    title: 'selections: 42 inside an approval',
    kind: 'file_source_scopes',
    place: ['approvals', 1, 'selections'],
  },
  { title: 'non-string rule source', kind: 'tier_rules', place: ['rules', 0, 'source'] },
] as const) {
  test(`Wall 6 audit: ${example.title} stops even beside a valid chosen copy`, () =>
    withTempDir('l8-settings-audit-', (dir) => {
      const paths = setup(dir);
      const fixture = settingsFixtures.find(({ kind }) => kind === example.kind)!;
      const chosen = join(paths.root, 'olympus-config');
      const valid = structuredClone(fixture.populated);
      if (example.kind === 'file_source_scopes') {
        const [protective] = valid.approvals as Record<string, unknown>[];
        protective!.source_id = 'local.files';
        protective!.selections = [{ key: locator(item.id), state: 'metadata_only' }];
      }
      plantSettingsCopy(chosen, fixture.file, { exact: valid });
      const mutation = { place: example.place, code: 'wrong type', value: 42 } as const;
      const corrupted = change(valid, mutation);
      const path = plantSettingsCopy(paths.root, fixture.file, { exact: corrupted });
      expect(
        stopViolations(paths, fixture, path, chosen, mutation, plantedStrings(corrupted)),
      ).toEqual([]);
    }));
}
