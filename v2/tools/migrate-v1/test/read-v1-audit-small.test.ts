// Door tests for "From the audit, small": Wall 1 place x level x about matrix through createV1Reader,
// multi-root reporting (two named roots), and the free-room stop through the door.

import { realpathSync, statSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE, type Level } from '@olympus/memory-core';
import {
  V1_DOMAINS,
  V1_SNIFFER_TIERS,
  V1_TIERS,
  V1_TRUST,
} from '../../../proving-ground/archive/v1-names.ts';
import {
  writeV1Ledger,
  writeV1Root,
  writeV1SecretLocations,
  writeV1Sniffer,
  writeV1Store,
  writeV1WalSnapshot,
} from '../../../proving-ground/archive/v1-writer.ts';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { createV1Reader } from '../src/read/index.ts';
import {
  BODY,
  CONVERSATION,
  MODEL,
  TIMESTAMP,
  doorDeps,
  keyed,
  ledgerRow,
  locationRow,
  locator,
  makePaths,
  readFixture,
  refusal,
  storeRows,
  storeStem,
  subjectHash,
  windowRow,
  yieldedItem,
} from './reader-door-fixtures.ts';
import { plantSettingsCopy } from './settings-writer-fixtures.ts';

const TIER_BY_LEVEL: Readonly<Record<Level, string>> = {
  [LEVEL_PRIVATE]: V1_TIERS.low,
  [LEVEL_SECURE]: V1_TIERS.mid,
  20: V1_TIERS.mid,
  [LEVEL_SECRET]: V1_TIERS.secret,
};
const LEVELS: readonly Level[] = [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_SECRET];

test('Audit-small: Wall 1 place x level x about matrix through the door', () =>
  withTempDir('l8-door-matrix-', (dir) => {
    const check = (
      tag: string,
      plant: (root: string, subject: { id: string }) => void,
      expectedMinTier: Level,
      expectPending: boolean,
      planted: Record<string, number>,
      expectedRecord: { place: string; claim: Level; about: string },
    ) => {
      const sub = join(dir, tag);
      const paths = makePaths(sub);
      const subject = { id: tag };
      plant(paths.root, subject);
      const snapshot = readFixture(paths);
      const { item, settlement } = yieldedItem(snapshot, subject.id);
      expect(settlement.tier).toBeGreaterThanOrEqual(expectedMinTier);
      expect(settlement.rejudge_pending).toBe(expectPending);
      if (expectedMinTier === LEVEL_SECRET) {
        expect(settlement.secret_tombstone).toBe(true);
        expect(Object.keys(item).sort()).toEqual([
          'authored_at',
          'external_id',
          'part',
          'saved_at',
        ]);
      }
      const counts = Object.fromEntries(
        Object.entries(snapshot.report.levelRecordCounts).filter(
          ([, count]) => count.recordsRead !== 0 || count.recordsHandedOff !== 0,
        ),
      );
      const expectedCounts = Object.fromEntries(
        Object.entries({ store_domain: 1, store_trust_tier: 1, ...planted }).map(
          ([place, count]) => [place, { recordsRead: count, recordsHandedOff: count }],
        ),
      );
      expect({ tag, counts }).toEqual({ tag, counts: expectedCounts });
      expect(
        settlement.level_records.some(
          ({ place, claim, about }) =>
            place === expectedRecord.place &&
            claim === expectedRecord.claim &&
            about === expectedRecord.about,
        ),
      ).toBe(true);
    };

    const ledger = { ledger_metadata_tier: 1, ledger_content_tier: 1 };
    // 1. Store domain & trust tier: current vs older copy (both ways round)
    for (const olderHigher of [false, true]) {
      check(
        `store-copy-${olderHigher ? 'older-hi' : 'cur-hi'}`,
        (root, subject) => {
          const lowStem = storeStem(root, V1_DOMAINS.internal);
          const hiStem = storeStem(root, V1_DOMAINS.secureLocal);
          writeV1Store(
            `${lowStem}.sqlite`,
            storeRows(subject, BODY, 1, V1_TRUST[V1_DOMAINS.internal]),
          );
          writeV1Store(
            `${hiStem}.sqlite`,
            storeRows(subject, BODY, 1, V1_TRUST[V1_DOMAINS.secureLocal]),
          );
          writeV1Ledger(`${lowStem}.tier-ledger.sqlite`, {
            tier_items: [ledgerRow(subject)],
            tier_copies: [
              {
                ...keyed(subject),
                corpus_id: 'cur',
                trust_domain: olderHigher ? V1_DOMAINS.internal : V1_DOMAINS.secureLocal,
                layers: 'both',
                copy_state: 'current',
                updated_at: TIMESTAMP,
              },
              {
                ...keyed(subject),
                corpus_id: 'old',
                trust_domain: olderHigher ? V1_DOMAINS.secureLocal : V1_DOMAINS.internal,
                layers: 'both',
                copy_state: 'superseded',
                updated_at: TIMESTAMP,
              },
            ],
          });
        },
        LEVEL_SECURE,
        true,
        { ...ledger, store_domain: 2, store_trust_tier: 2, tier_copy_domain: 2 },
        {
          place: 'tier_copy_domain',
          claim: LEVEL_SECURE,
          about: olderHigher ? 'older_copy' : 'current_body',
        },
      );
      for (const tier of LEVELS) {
        const trust =
          tier === LEVEL_SECRET
            ? 'S5'
            : V1_TRUST[tier === LEVEL_SECURE ? V1_DOMAINS.secureLocal : V1_DOMAINS.internal];
        check(
          `trust-${tier}-${olderHigher ? 'older' : 'current'}`,
          (root, subject) => {
            const primary = storeStem(root);
            const other = storeStem(root, V1_DOMAINS.publicSafe);
            writeV1Store(
              `${primary}.sqlite`,
              storeRows(subject, BODY, 1, olderHigher ? undefined : trust),
            );
            writeV1Store(
              `${other}.sqlite`,
              storeRows(subject, `${BODY} alternate copy`, 1, olderHigher ? trust : undefined),
            );
            writeV1Ledger(`${primary}.tier-ledger.sqlite`, {
              tier_items: [ledgerRow(subject)],
              tier_copies: [V1_DOMAINS.internal, V1_DOMAINS.publicSafe].map((domain, index) => ({
                ...keyed(subject),
                corpus_id: domain,
                trust_domain: domain,
                layers: 'both',
                copy_state: index === 0 ? 'current' : 'superseded',
                updated_at: TIMESTAMP,
              })),
            });
          },
          tier,
          tier === LEVEL_SECURE,
          { ...ledger, store_domain: 2, store_trust_tier: 2, tier_copy_domain: 2 },
          {
            place: 'store_trust_tier',
            claim: tier,
            about: olderHigher ? 'older_copy' : 'current_body',
          },
        );
      }
    }

    // 2. Ledger content/metadata tiers, target tiers, overrides, owner rules across all 3 levels
    for (const lvl of LEVELS) {
      for (const field of [
        'metadata_tier',
        'content_tier',
        'target_metadata_tier',
        'target_content_tier',
      ] as const) {
        const place = `ledger_${field}`;
        const target = field.startsWith('target_');
        check(
          `${place}-${lvl}`,
          (root, subject) => {
            const stem = storeStem(root);
            writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
            writeV1Ledger(`${stem}.tier-ledger.sqlite`, {
              tier_items: [{ ...ledgerRow(subject), [field]: TIER_BY_LEVEL[lvl] }],
            });
          },
          lvl,
          target && lvl === LEVEL_SECURE,
          { ...ledger, [place]: 1 },
          { place, claim: lvl, about: 'current_body' },
        );
      }
      for (const [decision, place] of [
        ['override', 'ledger_override'],
        ['owner_rule', 'ledger_owner_rule'],
      ] as const) {
        check(
          `${place}-${lvl}`,
          (root, subject) => {
            const stem = storeStem(root);
            writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
            writeV1Ledger(`${stem}.tier-ledger.sqlite`, {
              tier_items: [
                { ...ledgerRow(subject), content_tier: TIER_BY_LEVEL[lvl], decided_by: decision },
              ],
            });
          },
          lvl,
          false,
          { [place]: 2 },
          { place, claim: lvl, about: 'item' },
        );
      }
      check(
        `tier-override-${lvl}`,
        (root, subject) => {
          const stem = storeStem(root);
          writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
          writeV1Ledger(`${stem}.tier-ledger.sqlite`, {
            tier_items: [ledgerRow(subject)],
            tier_overrides: [
              {
                ...keyed(subject),
                override_json: JSON.stringify({ kind: 'tier', tier: TIER_BY_LEVEL[lvl] }),
                set_at: TIMESTAMP,
              },
            ],
          });
        },
        lvl,
        false,
        { ...ledger, tier_override: 1 },
        { place: 'tier_override', claim: lvl, about: 'item' },
      );
      check(
        `owner-rule-${lvl}`,
        (root, subject) => {
          const stem = storeStem(root);
          writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
          writeV1Ledger(`${stem}.tier-ledger.sqlite`, { tier_items: [ledgerRow(subject)] });
          plantSettingsCopy(root, 'tier-rules.json', {
            rules: [
              {
                id: `rule-${lvl}`,
                strength: 'prior',
                tier: TIER_BY_LEVEL[lvl],
                match: { pathPrefix: locator(subject.id) },
              },
            ],
          });
        },
        lvl,
        false,
        { ...ledger, owner_tier_rule: 1 },
        { place: 'owner_tier_rule', claim: lvl, about: 'item' },
      );
      check(
        `chat-floor-${lvl}`,
        (root, subject) => {
          const stem = storeStem(root);
          writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
          writeV1Ledger(`${stem}.tier-ledger.sqlite`, { tier_items: [ledgerRow(subject)] });
          plantSettingsCopy(root, 'chat-floors.json', {
            floors: [{ chat: CONVERSATION, tier: TIER_BY_LEVEL[lvl] }],
          });
        },
        lvl,
        false,
        { ...ledger, source_scope_rule: 1 },
        { place: 'source_scope_rule', claim: lvl, about: 'item' },
      );
      for (const about of ['current', 'older'] as const) {
        check(
          `window-${about}-${lvl}`,
          (root, subject) => {
            const stem = storeStem(root);
            writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
            writeV1Ledger(`${stem}.tier-ledger.sqlite`, { tier_items: [ledgerRow(subject)] });
            const winBody = about === 'current' ? BODY : `${BODY} older copy`;
            writeV1Sniffer(`${stem}.tier-sniffer.sqlite`, {
              chunk_window_verdicts: [windowRow(subject, winBody, TIER_BY_LEVEL[lvl], 'v1')],
            });
          },
          lvl,
          about === 'older' && lvl === LEVEL_SECURE,
          { ...ledger, chunk_window_verdict: 1 },
          {
            place: 'chunk_window_verdict',
            claim: lvl,
            about: about === 'older' ? 'older_copy' : 'current_body',
          },
        );
      }
    }

    // 3. Sniffer verdict, secret location, write intent, media judgment, privacy profile
    for (const [tier, rank] of [
      [V1_SNIFFER_TIERS.low, LEVEL_PRIVATE],
      [V1_SNIFFER_TIERS.high, LEVEL_SECURE],
    ] as const) {
      check(
        `sniffer-${rank}`,
        (root, subject) => {
          const stem = storeStem(root);
          writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
          writeV1Ledger(`${stem}.tier-ledger.sqlite`, { tier_items: [ledgerRow(subject)] });
          writeV1Sniffer(`${stem}.tier-sniffer.sqlite`, {
            sniffer_verdicts: [
              {
                material_hash: 'mat',
                model_id: MODEL,
                prompt_version: 'v1',
                map_revision: 'v1',
                tier,
                category: 'fixture',
                confidence: 1,
                decided_at: TIMESTAMP,
                model_subject: subjectHash(subject),
              },
            ],
          });
        },
        rank,
        rank === LEVEL_SECURE,
        { ...ledger, sniffer_verdict: 1 },
        { place: 'sniffer_verdict', claim: rank, about: 'current_body' },
      );
    }
    check(
      'secret-location',
      (root, subject) => {
        const stem = storeStem(root);
        writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
        writeV1SecretLocations(`${stem}.secret-locations.sqlite`, {
          secret_locations: [locationRow(subject, 1)],
        });
      },
      LEVEL_SECRET,
      false,
      { secret_location: 1 },
      { place: 'secret_location', claim: LEVEL_SECRET, about: 'item' },
    );
    check(
      'write-intent-secret',
      (root, subject) => {
        const stem = storeStem(root);
        writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
        writeV1Ledger(`${stem}.tier-ledger.sqlite`, {
          tier_items: [ledgerRow(subject)],
          // v1-archive: src/workers/classification/tier-ledger.ts:6828.
          tier_write_intents: [{ ...keyed(subject), kind: 'secret', written_at: TIMESTAMP }],
        });
      },
      LEVEL_SECRET,
      false,
      { ...ledger, tier_write_intent: 1 },
      { place: 'tier_write_intent', claim: LEVEL_SECRET, about: 'item' },
    );
    for (const [verdict, claim] of [
      ['ordinary', LEVEL_PRIVATE],
      ['sensitive', LEVEL_SECURE],
      ['unjudged', LEVEL_SECURE],
    ] as const) {
      for (const older of [false, true]) {
        check(
          `media-${verdict}-${older ? 'older' : 'current'}`,
          (root, subject) => {
            const primary = storeStem(root);
            const other = storeStem(root, V1_DOMAINS.publicSafe);
            const rows = storeRows(subject, older ? `${BODY} alternate copy` : BODY);
            writeV1Store(`${older ? other : primary}.sqlite`, {
              ...rows,
              chunks: rows.chunks.map((row) => ({ ...row, media_sha256: 'sha-media' })),
              media_judgments: [
                { media_sha256: 'sha-media', verdict, judge_id: MODEL, judged_at: TIMESTAMP },
              ],
            });
            if (older) writeV1Store(`${primary}.sqlite`, storeRows(subject, BODY));
            writeV1Ledger(`${primary}.tier-ledger.sqlite`, {
              tier_items: [ledgerRow(subject)],
              ...(older
                ? {
                    tier_copies: [V1_DOMAINS.internal, V1_DOMAINS.publicSafe].map(
                      (domain, index) => ({
                        ...keyed(subject),
                        corpus_id: domain,
                        trust_domain: domain,
                        layers: 'both',
                        copy_state: index === 0 ? 'current' : 'superseded',
                        updated_at: TIMESTAMP,
                      }),
                    ),
                  }
                : {}),
            });
          },
          claim,
          claim === LEVEL_SECURE && (older || verdict === 'unjudged'),
          {
            ...ledger,
            store_domain: older ? 2 : 1,
            store_trust_tier: older ? 2 : 1,
            media_judgment: 1,
            ...(older ? { tier_copy_domain: 2 } : {}),
          },
          { place: 'media_judgment', claim, about: older ? 'older_copy' : 'current_body' },
        );
      }
    }
    check(
      'privacy-profile',
      (root, subject) => {
        const stem = storeStem(root);
        const mail = { ...subject, provider: 'gmail' };
        writeV1Store(`${stem}.sqlite`, storeRows(mail, BODY));
        writeV1Ledger(`${stem}.tier-ledger.sqlite`, { tier_items: [ledgerRow(mail)] });
        plantSettingsCopy(root, 'privacy.json', {
          rules: [
            { kind: 'label', source_id: 'gmail.email', key: 'archive-label', value: 'Archive' },
          ],
        });
      },
      LEVEL_SECURE,
      false,
      { ...ledger, privacy_profile_rule: 1 },
      { place: 'privacy_profile_rule', claim: LEVEL_SECURE, about: 'item' },
    );
    for (const [place, field, value, claim] of [
      ['ledger_stored_domain', 'stored_trust_domain', V1_DOMAINS.internal, LEVEL_PRIVATE],
      ['ledger_stored_domain', 'stored_trust_domain', V1_DOMAINS.secureLocal, LEVEL_SECURE],
      [
        'ledger_stored_trust_tier',
        'stored_trust_tier',
        V1_TRUST[V1_DOMAINS.internal],
        LEVEL_PRIVATE,
      ],
      [
        'ledger_stored_trust_tier',
        'stored_trust_tier',
        V1_TRUST[V1_DOMAINS.secureLocal],
        LEVEL_SECURE,
      ],
      ['ledger_stored_trust_tier', 'stored_trust_tier', 'S5', LEVEL_SECRET],
      ['ledger_pending', 'metadata_pending', 1, LEVEL_SECURE],
    ] as const) {
      check(
        `${place}-${claim}`,
        (root, subject) => {
          const stem = storeStem(root);
          writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
          writeV1Ledger(`${stem}.tier-ledger.sqlite`, {
            tier_items: [{ ...ledgerRow(subject), [field]: value }],
          });
        },
        claim,
        claim === LEVEL_SECURE,
        { ...ledger, [place]: 1 },
        { place, claim, about: 'current_body' },
      );
    }
    check(
      'unreadable-manual-choice',
      (root, subject) => {
        const stem = storeStem(root);
        writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
        writeV1Ledger(`${stem}.tier-ledger.sqlite`, {
          tier_items: [ledgerRow(subject)],
          tier_overrides: [{ ...keyed(subject), override_json: '{', set_at: TIMESTAMP }],
        });
      },
      LEVEL_SECURE,
      true,
      { ...ledger, unreadable_record: 1 },
      { place: 'unreadable_record', claim: LEVEL_SECURE, about: 'item' },
    );
  }));

test('Audit-small: with two roots named, the report lists both real paths', () =>
  withTempDir('l8-two-roots-', (dir) => {
    const paths = makePaths(dir);
    const secondRoot = writeV1Root(join(dir, 'v1-second'));
    const reader = createV1Reader({
      ...doorDeps(paths),
      v1Roots: [paths.root, secondRoot],
    });
    const snapshot = reader.readDataRoot(paths.root);
    expect([...snapshot.report.roots].sort()).toEqual(
      [realpathSync(paths.root), realpathSync(secondRoot)].sort(),
    );
  }));

test('Audit-small: insufficient free space stops staging through the door and names bytes needed', () =>
  withTempDir('l8-free-room-door-', (dir) => {
    const paths = makePaths(dir);
    const walFiles = writeV1WalSnapshot(
      `${storeStem(paths.root)}.sqlite`,
      storeRows({ id: 'first' }, BODY),
      storeRows({ id: 'second' }, BODY, 2),
    );
    const hugeBytes = 1_000_000_000_000_000; // number-ok: 1 PB sparse WAL size
    truncateSync(walFiles.walPath, hugeBytes);
    const expectedNeeded = statSync(walFiles.dbPath).size + statSync(walFiles.walPath).size;
    const error = refusal(() => [...readFixture(paths).batches()]);
    expect(error).toMatch(/v1_stage_insufficient_space/);
    expect(error).toContain(String(expectedNeeded));
  }));
