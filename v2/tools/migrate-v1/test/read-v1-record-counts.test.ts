import {
  V1_DOMAINS,
  V1_SNIFFER_TIERS,
  V1_TIERS,
  V1_TRUST,
} from '../../../proving-ground/archive/v1-names.ts';
import {
  writeV1Ledger,
  writeV1SecretLocations,
  writeV1Sniffer,
  writeV1Store,
} from '../../../proving-ground/archive/v1-writer.ts';
import { expect, test, withTempDir } from '../../../testkit.ts';
import {
  BODY,
  CONVERSATION,
  MODEL,
  TIMESTAMP,
  keyed,
  ledgerRow,
  locationRow,
  locator,
  makePaths,
  readFixture,
  storeRows,
  storeStem,
  subjectHash,
  windowRow,
  yieldedItem,
} from './reader-door-fixtures.ts';
import { plantSettingsCopy } from './settings-writer-fixtures.ts';

test('Wall 1: the report counts each planted record before and after the level handoff', () =>
  withTempDir('l8-record-counts-', (dir) => {
    const paths = makePaths(dir);
    const stem = storeStem(paths.root);
    const otherStem = storeStem(paths.root, V1_DOMAINS.publicSafe);
    writeV1Store(`${otherStem}.sqlite`, {});

    const main = { id: 'all-places', provider: 'gmail' };
    const manual = { conversation: 'conversation-manual-ledger', id: 'manual-ledger' };
    const rule = { conversation: 'conversation-rule-ledger', id: 'rule-ledger' };
    const malformed = { conversation: 'conversation-malformed-override', id: 'malformed-override' };
    let pk = 0;
    for (const subject of [main, manual, rule, malformed]) {
      pk += 1;
      const rows = storeRows(subject, BODY, pk);
      if (subject !== main) for (const row of rows.items) row.classification_labels_json = '[]';
      writeV1Store(
        `${stem}.sqlite`,
        subject === main
          ? {
              ...rows,
              chunks: rows.chunks.map((row) => ({ ...row, media_sha256: 'media-digest' })),
              media_judgments: [
                {
                  media_sha256: 'media-digest',
                  verdict: 'sensitive',
                  judge_id: MODEL,
                  judged_at: TIMESTAMP,
                },
              ],
            }
          : rows,
      );
    }
    writeV1Ledger(`${stem}.tier-ledger.sqlite`, {
      tier_items: [
        {
          ...ledgerRow(main),
          target_metadata_tier: V1_TIERS.low,
          target_content_tier: V1_TIERS.mid,
          stored_trust_domain: V1_DOMAINS.internal,
          stored_trust_tier: V1_TRUST[V1_DOMAINS.internal],
          metadata_pending: 1,
        },
        { ...ledgerRow(manual), decided_by: 'override' },
        { ...ledgerRow(rule), decided_by: 'owner_rule' },
      ],
      tier_copies: [
        {
          ...keyed(main),
          corpus_id: 'main-corpus',
          trust_domain: V1_DOMAINS.internal,
          layers: 'both',
          copy_state: 'current',
          updated_at: TIMESTAMP,
        },
      ],
      tier_overrides: [
        {
          ...keyed(main),
          override_json: JSON.stringify({ kind: 'tier', tier: V1_TIERS.low }),
          set_at: TIMESTAMP,
        },
        { ...keyed(malformed), override_json: '{', set_at: TIMESTAMP },
      ],
      // v1-archive: src/workers/classification/tier-ledger.ts:6828.
      tier_write_intents: [{ ...keyed(main), kind: 'secret', written_at: TIMESTAMP }],
    });
    writeV1Sniffer(`${stem}.tier-sniffer.sqlite`, {
      sniffer_verdicts: [
        {
          material_hash: 'material',
          model_id: MODEL,
          prompt_version: 'fixture',
          map_revision: 'fixture',
          tier: V1_SNIFFER_TIERS.low,
          category: 'fixture',
          confidence: 1,
          decided_at: TIMESTAMP,
          model_subject: subjectHash(main),
        },
      ],
      chunk_window_verdicts: [windowRow(main, BODY, V1_TIERS.low, 'first')],
    });
    writeV1Sniffer(`${otherStem}.tier-sniffer.sqlite`, {
      chunk_window_verdicts: [windowRow(main, BODY, V1_TIERS.mid, 'second')],
    });
    writeV1SecretLocations(`${stem}.secret-locations.sqlite`, {
      secret_locations: [locationRow(main, 0)],
    });
    plantSettingsCopy(paths.root, 'tier-rules.json', {
      rules: [
        {
          id: 'owner-level',
          strength: 'prior',
          tier: V1_TIERS.low,
          match: { pathPrefix: locator(main.id) },
        },
      ],
    });
    plantSettingsCopy(paths.root, 'privacy.json', {
      rules: [{ kind: 'label', source_id: 'gmail.email', key: 'archive-label', value: 'Archive' }],
    });
    plantSettingsCopy(paths.root, 'chat-floors.json', {
      floors: [{ chat: CONVERSATION, tier: V1_TIERS.mid }],
    });

    const snapshot = readFixture(paths);
    expect(
      [...snapshot.batches()]
        .flatMap(({ batch }) => batch.items)
        .map((item) => item.external_id)
        .sort(),
    ).toEqual([main.id, manual.id, rule.id, malformed.id].sort());

    const planted = {
      store_domain: pk,
      store_trust_tier: pk,
      tier_copy_domain: 1,
      ledger_metadata_tier: 1,
      ledger_content_tier: 1,
      ledger_target_metadata_tier: 1,
      ledger_target_content_tier: 1,
      ledger_stored_domain: 1,
      ledger_stored_trust_tier: 1,
      ledger_pending: 1,
      ledger_override: 2,
      ledger_owner_rule: 2,
      tier_override: 1,
      tier_write_intent: 1,
      sniffer_verdict: 1,
      chunk_window_verdict: 2,
      secret_location: 1,
      media_judgment: 1,
      owner_tier_rule: 1,
      privacy_profile_rule: 1,
      source_scope_rule: 1,
      display_level: 0, // A vocabulary mapper, with no independently stored records.
      unreadable_record: 1,
    };
    const expected = Object.fromEntries(
      Object.entries(planted).map(([place, count]) => [
        place,
        { recordsRead: count, recordsHandedOff: count },
      ]),
    );
    const report = snapshot.report as typeof snapshot.report & { levelRecordCounts?: unknown };
    expect(report.levelRecordCounts).toEqual(expected);
  }));

for (const order of ['prior first', 'force first'] as const) {
  test(`Wall 1: equivalent rules with distinct IDs both reach the reader output (${order})`, () =>
    withTempDir('l8-equivalent-rules-', (dir) => {
      const paths = makePaths(dir);
      const subject = { id: 'matching-item' };
      writeV1Store(`${storeStem(paths.root)}.sqlite`, storeRows(subject, BODY));
      const rules = ['prior', 'force'].map((strength) => ({
        id: `owner-${strength}`,
        strength,
        tier: V1_TIERS.mid,
        match: { pathPrefix: locator(subject.id) },
      }));
      if (order === 'force first') rules.reverse();
      plantSettingsCopy(paths.root, 'tier-rules.json', { rules });
      const snapshot = readFixture(paths);
      yieldedItem(snapshot, subject.id);
      const ids = rules.map(({ id }) => id).sort();
      expect(snapshot.ownerRules.map(({ ruleInput }) => ruleInput.id).sort()).toEqual(ids);
      const report = snapshot.report as typeof snapshot.report & {
        levelRecordCounts?: Record<string, { recordsRead: number; recordsHandedOff: number }>;
      };
      expect(report.levelRecordCounts?.owner_tier_rule).toEqual({
        recordsRead: rules.length,
        recordsHandedOff: rules.length,
      });
    }));
}
