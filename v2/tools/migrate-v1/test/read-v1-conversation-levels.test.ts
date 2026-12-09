import assert from 'node:assert/strict';
import { LEVEL_SECRET, LEVEL_SECURE } from '@olympus/memory-core';
import { V1_DOMAINS, V1_TIERS } from '../../../proving-ground/archive/v1-names.ts';
import {
  writeV1Ledger,
  writeV1Sniffer,
  writeV1Store,
} from '../../../proving-ground/archive/v1-writer.ts';
import { test, withTempDir } from '../../../testkit.ts';
import { createV1Reader } from '../src/read/index.ts';
import { V1_READ_PAGE_SIZE } from '../src/read/v1-sql.ts';
import {
  BODY,
  TIMESTAMP,
  doorDeps,
  keyed,
  ledgerRow,
  makePaths,
  storeRows,
  storeStem,
  windowRow,
} from './reader-door-fixtures.ts';

for (const table of ['tier_items', 'tier_copies'] as const) {
  for (const [label, v1Tier, level] of [
    ['Secret', V1_TIERS.secret, LEVEL_SECRET],
    ['Secure', V1_TIERS.mid, LEVEL_SECURE],
  ] as const) {
    for (const count of [1, 2, 3, 5, V1_READ_PAGE_SIZE + 1]) {
      test(`Every ${label} window verdict survives across ${count} ${table} conversation keys`, () =>
        withTempDir('l8-conversation-levels-', (dir) => {
          const paths = makePaths(dir);
          const stem = storeStem(paths.root);
          // Each draw has its own item and exactly one verdict, moved through every position.
          // The store uses a separate conversation so only the table under test supplies these keys.
          const keys = Array.from(
            { length: count },
            (_, n) => `history-${String(n).padStart(String(count).length, '0')}`,
          );
          const draws = keys.map((conversation, position) => ({
            subject: { id: `verdict-at-${position}`, account: `archive-draw-${position}` },
            conversation,
          }));
          const rows = draws.map(({ subject }, index) => storeRows(subject, BODY, index + 1));
          writeV1Store(stem + '.sqlite', {
            sync_runs: rows.flatMap(({ sync_runs }) => sync_runs),
            items: rows.flatMap(({ items }) => items),
            chunks: rows.flatMap(({ chunks }) => chunks),
          });
          // These are the tagged v1 tier_items, tier_copies and window-verdict shapes
          // inventoried in v1-archive-schema.json.
          const history = draws.flatMap(({ subject }) =>
            keys.map((conversation) => ({ ...subject, conversation })),
          );
          writeV1Ledger(
            stem + '.tier-ledger.sqlite',
            table === 'tier_items'
              ? { tier_items: history.map(ledgerRow) }
              : {
                  // A short body with its ordinary ledger verdict has no Secure fallback.
                  // This ledger row uses the store conversation, outside the keys under test.
                  tier_items: draws.map(({ subject }) => ledgerRow(subject)),
                  tier_copies: history.map((subject) => ({
                    ...keyed(subject),
                    corpus_id: `copy-${subject.conversation}`,
                    trust_domain: V1_DOMAINS.internal,
                    layers: 'both',
                    copy_state: 'current',
                    updated_at: TIMESTAMP,
                  })),
                },
          );
          writeV1Sniffer(stem + '.tier-sniffer.sqlite', {
            chunk_window_verdicts: draws.map(({ subject, conversation }) =>
              windowRow({ ...subject, conversation }, BODY, v1Tier, 'fixture'),
            ),
          });

          const snapshot = createV1Reader(doorDeps(paths)).readDataRoot(paths.root);
          const expected = new Set(draws.map(({ subject }) => subject.id));
          const secret = level === LEVEL_SECRET;
          const failures = [];
          for (const { batch, settlements } of snapshot.batches()) {
            for (const item of batch.items) {
              assert.ok(expected.delete(item.external_id), `Unexpected item ${item.external_id}`);
              const settlement = settlements.find(
                ({ external_id }) => external_id === item.external_id,
              );
              if (
                settlement?.tier !== level ||
                settlement.secret_tombstone !== secret ||
                (secret &&
                  (item.body_text != null || item.title != null || settlement.chunks.length !== 0))
              ) {
                failures.push({
                  id: item.external_id,
                  level: settlement?.tier,
                  tombstone: settlement?.secret_tombstone,
                  hasText: Boolean(item.body_text),
                  chunks: settlement?.chunks.length,
                });
              }
            }
          }
          assert.deepEqual([...expected], [], 'Every planted draw must yield exactly one item');
          assert.equal(
            failures.length,
            0,
            `Expected level ${level}, tombstone ${secret}. First mismatches: ${JSON.stringify(failures.slice(0, 2))}`,
          );
        }));
    }
  }
}
