import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_SECRET } from '@olympus/memory-core';
import { writeV1Ledger, writeV1Store } from '../../../proving-ground/archive/v1-writer.ts';
import { test, withTempDir } from '../../../testkit.ts';
import { createV1Reader } from '../src/read/index.ts';
import {
  BODY,
  doorDeps,
  ledgerRow,
  makePaths,
  storeRows,
  storeStem,
} from './reader-door-fixtures.ts';
import { type Case, oracleCases, oracleFor } from './settings-oracle-cases.ts';
import { plantSettingsCopy } from './settings-writer-fixtures.ts';

const tierFloor = {
  public: LEVEL_PRIVATE,
  private: LEVEL_PRIVATE,
  secure: LEVEL_SECURE,
  secrets: LEVEL_SECRET,
};

function plant(scenario: Case, paths: ReturnType<typeof makePaths>) {
  const sources = [...new Set(scenario.items.map(({ source }) => source))];
  for (const source of sources) {
    const fixtures = scenario.items.flatMap((item, index) => {
      if (item.source !== source) return [];
      const subject = {
        id: `oracle-item-${index}`,
        provider: item.provider,
        conversation: item.folders?.at(-1) ?? 'other-chat',
      };
      const rows = storeRows(subject, BODY, index + 1, undefined, item.mimeType);
      return [
        {
          ...rows,
          items: rows.items.map((row) => ({
            ...row,
            locator_uri: item.path ?? null,
            authored_at: new Date(item.received).toISOString(),
            fetched_at: new Date(item.received).toISOString(),
            sender_id: item.sender,
            sender_label: item.sender,
            source_scope_folder_keys_json: JSON.stringify(item.folders ?? []),
            classification_labels_json: JSON.stringify(item.labels),
            size_bytes: item.sizeBytes ?? null,
          })),
          ledger: ledgerRow(subject),
        },
      ];
    });
    const stem = storeStem(paths.root, undefined, source);
    writeV1Store(`${stem}.sqlite`, {
      sync_runs: fixtures.flatMap(({ sync_runs }) => sync_runs),
      items: fixtures.flatMap(({ items }) => items),
      chunks: fixtures.flatMap(({ chunks }) => chunks),
    });
    writeV1Ledger(`${stem}.tier-ledger.sqlite`, {
      tier_items: fixtures.map(({ ledger }) => ledger),
    });
  }
  return sources;
}

function read(paths: ReturnType<typeof makePaths>, ownerConfigDir: string, v1Sources: string[]) {
  const reader = createV1Reader({ ...doorDeps(paths), ownerConfigDir });
  const result = new Map<string, { hasText: boolean; tier: number }>();
  for (const { batch, settlements } of reader.readDataRoot(paths.root, { v1Sources }).batches()) {
    for (const [index, item] of batch.items.entries()) {
      const settlement = settlements[index]!;
      result.set(item.external_id, {
        hasText: Boolean(item.body_text) || settlement.chunks.some(({ text }) => Boolean(text)),
        tier: settlement.tier,
      });
    }
  }
  return result;
}

function checkCases(cases: readonly Case[], unchosen: boolean) {
  return withTempDir('l8-settings-oracle-', (dir) => {
    const failures: string[] = [];

    const archives = new Map<
      string,
      {
        paths: ReturnType<typeof makePaths>;
        sources: string[];
        chosen: string;
        baseline?: ReturnType<typeof read>;
      }
    >();
    for (const scenario of cases) {
      const fixtureKey = JSON.stringify(scenario.items);
      let fixture = archives.get(fixtureKey);
      if (!fixture) {
        const paths = makePaths(join(dir, String(archives.size)));
        const sources = plant(scenario, paths);
        const chosen = join(paths.root, 'olympus-config');
        const empty = scenario.kind.endsWith('_scopes')
          ? { approvals: [] }
          : scenario.kind === 'chat_floors'
            ? { floors: [] }
            : { rules: [] };
        let baseline: ReturnType<typeof read> | undefined;
        if (unchosen) {
          plantSettingsCopy(chosen, scenario.file, empty);
          baseline = read(paths, chosen, sources);
        }
        fixture = { paths, sources, chosen, baseline };
        archives.set(fixtureKey, fixture);
      }
      const { paths, chosen, sources, baseline } = fixture;
      const copy = plantSettingsCopy(unchosen ? paths.root : chosen, scenario.file, {
        exact: scenario.doc,
      });
      const output = read(paths, chosen, sources);
      unlinkSync(copy);
      let violations = 0;
      for (const [i, facts] of scenario.items.entries()) {
        const id = `oracle-item-${i}`;
        const permitted = oracleFor(scenario, facts);
        const actual = output.get(id);
        const earlier = baseline?.get(id);
        if (!actual) continue;
        if (
          (actual.hasText && (permitted.access !== 'whole' || (baseline && !earlier?.hasText))) ||
          actual.tier < Math.max(tierFloor[permitted.tier], earlier?.tier ?? 0)
        )
          violations++;
      }
      if (violations) failures.push(`${scenario.name}: ${violations} item(s) exceeded the policy`);
    }
    assert.deepEqual(failures, []);
  });
}

for (const kind of new Set(oracleCases.map(({ kind }) => kind))) {
  const cases = oracleCases.filter((scenario) => scenario.kind === kind);
  test(`Wall 6: chosen ${kind} cannot give more than v1's matcher`, () => checkCases(cases, false));
  test(`Wall 6: unchosen ${kind} can only protect`, () => checkCases(cases, true));
}

test('Wall 6 audit: an application/pdf media-only exclusion yields names only', () =>
  withTempDir('l8-pdf-exclusion-', (dir) => {
    const original = oracleCases.find(
      ({ kind, name }) => kind === 'ingestion_exclusions' && name === '* + mime_prefixes',
    )!;
    const scenario = {
      ...original,
      items: [original.items.find((item) => item.mimeType === 'application/pdf')!],
    };
    const paths = makePaths(dir);
    const sources = plant(scenario, paths);
    assert.equal(read(paths, paths.root, sources).get('oracle-item-0')?.hasText, true);
    plantSettingsCopy(paths.root, scenario.file, scenario.doc);
    const pdf = read(paths, paths.root, sources).get('oracle-item-0');
    assert.ok(pdf, 'the names-only PDF still has an identity');
    assert.equal(pdf.hasText, false);
  }));
