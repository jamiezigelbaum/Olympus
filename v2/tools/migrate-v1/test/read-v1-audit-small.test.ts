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
  writeV1OwnerConfig,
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
      for (const counts of Object.values(snapshot.report.levelRecordCounts)) {
        expect(counts.recordsHandedOff).toBe(counts.recordsRead);
      }
    };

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
      );
    }

    // 2. Ledger content/metadata tiers, target tiers, overrides, owner rules across all 3 levels
    for (const lvl of LEVELS) {
      check(
        `ledger-content-${lvl}`,
        (root, subject) => {
          const stem = storeStem(root);
          writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
          writeV1Ledger(`${stem}.tier-ledger.sqlite`, {
            tier_items: [{ ...ledgerRow(subject), content_tier: TIER_BY_LEVEL[lvl] }],
          });
        },
        lvl,
        false,
      );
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
      );
      check(
        `owner-rule-${lvl}`,
        (root, subject) => {
          const stem = storeStem(root);
          writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
          writeV1Ledger(`${stem}.tier-ledger.sqlite`, { tier_items: [ledgerRow(subject)] });
          writeV1OwnerConfig(root, 'tier-rules.json', {
            rules: [
              {
                id: `rule-${lvl}`,
                tier: TIER_BY_LEVEL[lvl],
                match: { pathPrefix: locator(subject.id) },
              },
            ],
          });
        },
        lvl,
        false,
      );
      check(
        `chat-floor-${lvl}`,
        (root, subject) => {
          const stem = storeStem(root);
          writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
          writeV1Ledger(`${stem}.tier-ledger.sqlite`, { tier_items: [ledgerRow(subject)] });
          writeV1OwnerConfig(root, 'chat-floors.json', {
            floors: [{ chat: CONVERSATION, tier: TIER_BY_LEVEL[lvl] }],
          });
        },
        lvl,
        false,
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
        );
      }
    }

    // 3. Sniffer verdict, secret location, write intent, media judgment, privacy profile
    check(
      'sniffer-high',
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
              tier: V1_SNIFFER_TIERS.high,
              category: 'fixture',
              confidence: 1,
              decided_at: TIMESTAMP,
              model_subject: subjectHash(subject),
            },
          ],
        });
      },
      LEVEL_SECURE,
      true,
    );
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
    );
    check(
      'write-intent-secret',
      (root, subject) => {
        const stem = storeStem(root);
        writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
        writeV1Ledger(`${stem}.tier-ledger.sqlite`, {
          tier_items: [ledgerRow(subject)],
          tier_write_intents: [{ ...keyed(subject), kind: 'secret', created_at: TIMESTAMP }],
        });
      },
      LEVEL_SECRET,
      false,
    );
    check(
      'media-sensitive',
      (root, subject) => {
        const stem = storeStem(root);
        const rows = storeRows(subject, BODY);
        writeV1Store(`${stem}.sqlite`, {
          ...rows,
          chunks: rows.chunks.map((c) => ({ ...c, media_sha256: 'sha-media' })),
          media_judgments: [
            {
              media_sha256: 'sha-media',
              verdict: 'sensitive',
              judge_id: MODEL,
              judged_at: TIMESTAMP,
            },
          ],
        });
        writeV1Ledger(`${stem}.tier-ledger.sqlite`, { tier_items: [ledgerRow(subject)] });
      },
      LEVEL_SECURE,
      false,
    );
    check(
      'privacy-profile',
      (root, subject) => {
        const stem = storeStem(root);
        writeV1Store(`${stem}.sqlite`, storeRows(subject, BODY));
        writeV1Ledger(`${stem}.tier-ledger.sqlite`, { tier_items: [ledgerRow(subject)] });
        writeV1OwnerConfig(root, 'privacy.json', {
          rules: [{ kind: 'label', key: 'archive-label' }],
        });
      },
      LEVEL_SECURE,
      false,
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
