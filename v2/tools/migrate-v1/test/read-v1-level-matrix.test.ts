import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE, type Level } from '@olympus/memory-core';
import { sha256Hex } from '../../../proving-ground/archive/formats.ts';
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
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import type { V1LevelPlaceId, V1LevelRecord, V1RecordAbout } from '../src/read/index.ts';
import {
  ACCOUNT,
  BODY,
  EXCERPT_CHARS,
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
} from './reader-door-fixtures.ts';
import { plantSettingsCopy } from './settings-writer-fixtures.ts';

type Values = Readonly<Partial<Record<Level, string>>>;
type Place = Exclude<V1LevelPlaceId, 'display_level'>;
type MatrixRow = { values: Values; about: readonly V1RecordAbout[]; complete?: boolean };
const tierValues = {
  [LEVEL_PRIVATE]: V1_TIERS.low,
  [LEVEL_SECURE]: V1_TIERS.mid,
  [LEVEL_SECRET]: V1_TIERS.secret,
};
const domainValues = {
  [LEVEL_PRIVATE]: V1_DOMAINS.internal,
  [LEVEL_SECURE]: V1_DOMAINS.secureLocal,
};
const trustValues = {
  [LEVEL_PRIVATE]: V1_TRUST[V1_DOMAINS.internal],
  [LEVEL_SECURE]: V1_TRUST[V1_DOMAINS.secureLocal],
  [LEVEL_SECRET]: 'S5', // v1's highest store trust code
};
const current = ['current_body'] as const;
const copies = ['current_body', 'older_copy'] as const;
const item = ['item'] as const;
const secureOnly = { [LEVEL_SECURE]: 'present' };
const secretOnly = { [LEVEL_SECRET]: 'present' };
const matrix: Record<Place, MatrixRow> = {
  store_domain: { values: domainValues, about: copies },
  store_trust_tier: { values: trustValues, about: copies },
  tier_copy_domain: { values: domainValues, about: copies },
  ledger_metadata_tier: { values: tierValues, about: current, complete: true },
  ledger_content_tier: { values: tierValues, about: current, complete: true },
  ledger_target_metadata_tier: { values: tierValues, about: current },
  ledger_target_content_tier: { values: tierValues, about: current },
  ledger_stored_domain: { values: domainValues, about: current },
  ledger_stored_trust_tier: { values: trustValues, about: current },
  ledger_pending: { values: secureOnly, about: current },
  ledger_override: { values: tierValues, about: item, complete: true },
  ledger_owner_rule: { values: tierValues, about: item, complete: true },
  tier_override: { values: tierValues, about: item, complete: true },
  tier_write_intent: { values: secretOnly, about: item, complete: true },
  sniffer_verdict: {
    values: { [LEVEL_PRIVATE]: V1_SNIFFER_TIERS.low, [LEVEL_SECURE]: V1_SNIFFER_TIERS.high },
    about: copies,
  },
  chunk_window_verdict: { values: tierValues, about: copies, complete: true },
  secret_location: { values: secretOnly, about: item, complete: true },
  media_judgment: {
    values: { [LEVEL_PRIVATE]: 'ordinary', [LEVEL_SECURE]: 'sensitive' },
    about: copies,
    complete: true,
  },
  owner_tier_rule: { values: tierValues, about: item, complete: true },
  privacy_profile_rule: { values: secureOnly, about: item, complete: true },
  source_scope_rule: { values: tierValues, about: item, complete: true },
  unreadable_record: { values: secureOnly, about: item },
};

// The display map names vocabulary only. Other cells are restricted by the
// columns, check constraints and owning record's scope in real v1 archives.
const ledgerFields = {
  ledger_metadata_tier: 'metadata_tier',
  ledger_content_tier: 'content_tier',
  ledger_target_metadata_tier: 'target_metadata_tier',
  ledger_target_content_tier: 'target_content_tier',
  ledger_stored_domain: 'stored_trust_domain',
  ledger_stored_trust_tier: 'stored_trust_tier',
} as const;
type Cell = {
  place: Place;
  about: V1RecordAbout;
  claim: Level;
  raw: string;
  complete: boolean;
};

function plantCell(root: string, cell: Cell, pk: number, anchor: 'none' | 'low' | 'secure') {
  const { place, about, claim, raw, complete } = cell;
  const subject = {
    id: `cell-${pk}-${place}`,
    conversation: `thread-${pk}`,
    ...(place === 'privacy_profile_rule' ? { provider: 'telegram' } : {}),
  };
  const expected: V1LevelRecord[] = [];
  const add = (place: V1LevelPlaceId, claim: Level, about: V1RecordAbout, complete = false) =>
    expected.push({ place, claim, about, complete });
  const primary = storeStem(root);
  const older = about === 'older_copy';
  const twoCopies = matrix[place].about.includes('older_copy');
  // A cached sniffer verdict covers an excerpt here, rather than a whole body.
  const body = place === 'sniffer_verdict' ? BODY.padEnd(EXCERPT_CHARS + 1, 'x') : BODY;
  const pastBody = `Previous copy. ${body}`;
  function storeCopy(
    when: 'current_body' | 'older_copy',
    content: string,
    stem: string,
    domain: string,
  ) {
    const target = about === when;
    const rows = storeRows(
      subject,
      content,
      pk,
      target && place === 'store_trust_tier' ? raw : V1_TRUST[V1_DOMAINS.internal],
    );
    const media = target && place === 'media_judgment' ? `media-${pk}` : null;
    writeV1Store(
      `${stem}.sqlite`,
      media
        ? {
            ...rows,
            chunks: rows.chunks.map((chunk) => ({ ...chunk, media_sha256: media })),
            media_judgments: [
              { media_sha256: media, verdict: raw, judge_id: MODEL, judged_at: TIMESTAMP },
            ],
          }
        : rows,
    );
    add('store_domain', domain === V1_DOMAINS.secureLocal ? LEVEL_SECURE : LEVEL_PRIVATE, when);
    add('store_trust_tier', target && place === 'store_trust_tier' ? claim : LEVEL_PRIVATE, when);
  }
  const activeDomain = place === 'store_domain' && !older ? raw : V1_DOMAINS.internal;
  const oldDomain =
    place === 'store_domain' && older && raw !== V1_DOMAINS.internal ? raw : V1_DOMAINS.publicSafe;
  const currentStem = storeStem(root, activeDomain);
  const olderStem = storeStem(root, oldDomain);
  storeCopy('current_body', body, currentStem, activeDomain);
  if (twoCopies) storeCopy('older_copy', pastBody, olderStem, oldDomain);

  const base = ledgerRow(subject);
  if (twoCopies) {
    const copy = (domain: string, active: boolean, corpus_id: string) => ({
      ...keyed(subject),
      corpus_id,
      trust_domain: domain,
      layers: 'both',
      copy_state: active ? 'current' : 'superseded',
      updated_at: TIMESTAMP,
    });
    writeV1Ledger(`${primary}.tier-ledger.sqlite`, {
      tier_copies: [
        copy(activeDomain, true, 'active'),
        ...(twoCopies ? [copy(oldDomain, false, 'older')] : []),
        ...(place === 'tier_copy_domain'
          ? [copy(raw, !older, 'separate-metadata-copy')].map((r) => ({ ...r, layers: 'metadata' }))
          : []),
      ],
    });
    add(
      'tier_copy_domain',
      activeDomain === V1_DOMAINS.secureLocal ? LEVEL_SECURE : LEVEL_PRIVATE,
      'current_body',
    );
    if (twoCopies)
      add(
        'tier_copy_domain',
        oldDomain === V1_DOMAINS.secureLocal ? LEVEL_SECURE : LEVEL_PRIVATE,
        'older_copy',
      );
    if (place === 'tier_copy_domain') add(place, claim, about);
  }

  if (
    place in ledgerFields ||
    place === 'ledger_pending' ||
    place === 'ledger_override' ||
    place === 'ledger_owner_rule' ||
    twoCopies
  ) {
    const decision =
      place === 'ledger_override'
        ? 'override'
        : place === 'ledger_owner_rule'
          ? 'owner_rule'
          : 'judge';
    const pending = place === 'ledger_pending' || (twoCopies && anchor === 'none');
    const field = ledgerFields[place as keyof typeof ledgerFields];
    writeV1Ledger(`${primary}.tier-ledger.sqlite`, {
      tier_items: [
        {
          ...base,
          decided_by: decision,
          content_pending: Number(pending),
          ...(decision !== 'judge' ? { content_tier: raw, metadata_tier: raw } : {}),
          ...(field ? { [field]: raw } : {}),
        },
      ],
    });
    if (decision !== 'judge') {
      add(place, claim, 'item', true);
      add(place, claim, 'item', true);
    } else {
      add(
        'ledger_metadata_tier',
        field === 'metadata_tier' ? claim : LEVEL_PRIVATE,
        'current_body',
        !pending && body.length <= EXCERPT_CHARS,
      );
      add(
        'ledger_content_tier',
        field === 'content_tier' ? claim : LEVEL_PRIVATE,
        'current_body',
        !pending && body.length <= EXCERPT_CHARS,
      );
      if (field && field !== 'metadata_tier' && field !== 'content_tier') add(place, claim, about);
      if (pending) add('ledger_pending', LEVEL_SECURE, 'current_body');
    }
  }

  switch (place) {
    case 'tier_override':
    case 'unreadable_record':
      writeV1Ledger(`${primary}.tier-ledger.sqlite`, {
        tier_overrides: [
          {
            ...keyed(subject),
            override_json:
              place === 'tier_override' ? JSON.stringify({ kind: 'tier', tier: raw }) : '{',
            set_at: TIMESTAMP,
          },
        ],
      });
      add(place, claim, about, complete);
      break;
    case 'tier_write_intent':
      writeV1Ledger(`${primary}.tier-ledger.sqlite`, {
        // v1-archive: src/workers/classification/tier-ledger.ts:6828.
        tier_write_intents: [{ ...keyed(subject), kind: 'secret', written_at: TIMESTAMP }],
      });
      add(place, claim, about, complete);
      break;
    case 'sniffer_verdict':
      writeV1Sniffer(`${older ? olderStem : currentStem}.tier-sniffer.sqlite`, {
        sniffer_verdicts: [
          {
            material_hash: `material-${pk}`,
            model_id: MODEL,
            prompt_version: 'fixture',
            map_revision: 'fixture',
            tier: raw,
            category: 'fixture',
            confidence: 1,
            decided_at: TIMESTAMP,
            model_subject: subjectHash(subject),
            content_hash: sha256Hex(older ? pastBody : body),
          },
        ],
      });
      add(place, claim, about, complete);
      break;
    case 'chunk_window_verdict':
      writeV1Sniffer(`${older ? olderStem : currentStem}.tier-sniffer.sqlite`, {
        chunk_window_verdicts: [windowRow(subject, older ? pastBody : body, raw, 'fixture')],
      });
      add(place, claim, about, complete);
      break;
    case 'secret_location':
      writeV1SecretLocations(`${currentStem}.secret-locations.sqlite`, {
        secret_locations: [locationRow(subject, 1)],
      });
      add(place, claim, about, complete);
      break;
    case 'media_judgment':
      add(place, claim, about, complete);
      break;
  }
  const rule = (tier: string) => ({
    id: `rule-${pk}-${tier}`,
    strength: 'prior',
    tier,
    match: { pathPrefix: locator(subject.id) },
  });
  const rules = [];
  if (place === 'owner_tier_rule') {
    rules.push(rule(raw));
    add(place, claim, about, complete);
  }
  if (anchor !== 'none') {
    rules.push(rule(anchor === 'low' ? V1_TIERS.low : V1_TIERS.mid));
    add('owner_tier_rule', anchor === 'low' ? LEVEL_PRIVATE : LEVEL_SECURE, 'item', true);
  }
  return {
    subject,
    expected,
    rules,
    privacy:
      place === 'privacy_profile_rule'
        ? [{ kind: 'chat', source_id: 'telegram.messages', key: subject.conversation }]
        : [],
    floors: place === 'source_scope_rule' ? [{ chat: subject.conversation, tier: raw }] : [],
  };
}

function sorted(records: readonly V1LevelRecord[]) {
  return records
    .map(({ place, claim, about, complete }) => `${place}/${claim}/${about}/${complete}`)
    .sort();
}

test('Wall 1 matrix: every v1 place hands off each representable level and subject with its planted count', () =>
  withTempDir('l8-wall-one-matrix-', (dir) => {
    const paths = makePaths(dir);
    // Keep an empty internal store for the shared ledger even if a cell's content is elsewhere.
    writeV1Store(`${storeStem(paths.root)}.sqlite`, {});
    let pk = 0;
    const plants = (Object.entries(matrix) as [Place, MatrixRow][]).flatMap(([place, spec]) =>
      Object.entries(spec.values).flatMap(([level, raw]) =>
        spec.about.flatMap((about) => {
          const claim = Number(level) as Level;
          const complete =
            Boolean(spec.complete) &&
            about !== 'older_copy' &&
            (place !== 'media_judgment' || claim === LEVEL_SECURE);
          const anchors = spec.about.includes('older_copy')
            ? (['none', 'low', 'secure'] as const)
            : (['none'] as const);
          return anchors.map((anchor) => {
            const cell = { place, raw, claim, about, complete };
            const plant = plantCell(paths.root, cell, ++pk, anchor);
            if (place === 'privacy_profile_rule' || place === 'source_scope_rule') {
              plant.expected.push({ place, claim, about, complete });
            }
            return { cell, ...plant };
          });
        }),
      ),
    );
    plantSettingsCopy(paths.root, 'tier-rules.json', {
      rules: plants.flatMap(({ rules }) => rules),
    });
    plantSettingsCopy(paths.root, 'privacy.json', {
      rules: plants.flatMap(({ privacy }) => privacy),
    });
    plantSettingsCopy(paths.root, 'chat-floors.json', {
      floors: plants.flatMap(({ floors }) => floors),
    });
    const snapshot = readFixture(paths);
    const results = new Map(
      [...snapshot.batches()].flatMap(({ account_external_id, batch, settlements }) =>
        settlements.map(
          (settlement, i) =>
            [
              settlement.external_id,
              { settlement, item: batch.items[i]!, account: account_external_id },
            ] as const,
        ),
      ),
    );
    expect(results.size).toBe(plants.length);
    const counts = new Map<V1LevelPlaceId, number>();
    const differences = [];
    for (const { subject, expected, cell } of plants) {
      const actual = results.get(subject.id) ?? fail(`No yield for ${subject.id}`);
      expect([actual.item.external_id, actual.account]).toEqual([subject.id, ACCOUNT]);
      for (const { place } of expected) counts.set(place, (counts.get(place) ?? 0) + 1);
      const whole = expected.filter((r) => r.complete && r.about !== 'older_copy');
      const floor = Math.max(...expected.map(({ claim }) => claim));
      const tier =
        whole.length > 0 || floor === LEVEL_SECRET ? floor : Math.max(floor, LEVEL_SECURE);
      const secret = tier === LEVEL_SECRET;
      const pending = !secret && !whole.some(({ claim }) => claim === tier);
      if (secret) {
        expect([
          actual.item.body_text,
          actual.item.title,
          actual.item.canonical_url,
          actual.item.conversation_external_id,
          actual.item.folder_external_ids,
        ]).toEqual([undefined, undefined, undefined, undefined, undefined]);
      }
      expect(actual.settlement.secret_tombstone).toBe(secret);
      expect([actual.settlement.tier, actual.settlement.rejudge_pending]).toEqual([tier, pending]);
      const seen = sorted(actual.settlement.level_records);
      const wanted = sorted(expected);
      if (JSON.stringify(seen) !== JSON.stringify(wanted)) differences.push({ cell, wanted, seen });
    }
    expect(snapshot.report.levelRecordCounts).toEqual(
      Object.fromEntries(
        ([...Object.keys(matrix), 'display_level'] as V1LevelPlaceId[]).map((place) => {
          const count = counts.get(place) ?? 0;
          return [place, { recordsRead: count, recordsHandedOff: count }];
        }),
      ),
    );
    expect(differences).toEqual([]);
  }));
