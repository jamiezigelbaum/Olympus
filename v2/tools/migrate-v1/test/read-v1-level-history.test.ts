import { join } from 'node:path';
import { V1_DOMAINS, V1_TIERS } from '../../../proving-ground/archive/v1-names.ts';
import { writeV1Ledger, writeV1Store } from '../../../proving-ground/archive/v1-writer.ts';
import { test, withTempDir } from '../../../testkit.ts';
import { prepareReader, runReaderProbe } from './prepared-reader.ts';
import {
  BODY,
  TIMESTAMP,
  doorDeps,
  keyed,
  ledgerRow,
  makePaths,
  storeRows,
  storeStem,
} from './reader-door-fixtures.ts';

test('Rule 8: one item with 2,050 extra history rows yields level facts reduced in SQL', () =>
  withTempDir('l8-level-history-', (dir) => {
    const paths = makePaths(dir);
    const subject = { id: 'item-with-history' };
    const stem = storeStem(paths.root);
    const item = storeRows(subject, BODY);
    // Each group crosses a 500-row SQL page. The 2,050 extra rows share one item ID.
    const history = Array.from({ length: 512 }, (_, index) => ({
      ...subject,
      conversation: `older-conversation-${index}`,
    }));
    const last = { ...subject, conversation: 'last-ledger-conversation' };
    const copies = history.map((copy, index) => storeRows(copy, '', index + 2));
    writeV1Store(stem + '.sqlite', {
      sync_runs: [...item.sync_runs, ...copies.flatMap(({ sync_runs }) => sync_runs)],
      items: [...item.items, ...copies.flatMap(({ items }) => items)],
      chunks: item.chunks,
    });
    writeV1Ledger(stem + '.tier-ledger.sqlite', {
      tier_items: [subject, ...history, last].map(ledgerRow),
      tier_copies: [...history, last].map((copy, index) => ({
        ...keyed(copy),
        corpus_id: `fixture-copy-${index}`,
        trust_domain: V1_DOMAINS.internal,
        layers: 'both',
        copy_state: 'superseded',
        updated_at: TIMESTAMP,
      })),
      tier_overrides: history.map((copy, index) => ({
        ...keyed(copy),
        override_json: JSON.stringify({
          kind: 'tier',
          tier: index === history.length - 1 ? V1_TIERS.mid : V1_TIERS.low,
        }),
        set_at: TIMESTAMP,
      })),
    });

    const probeDir = join(dir, 'reader-probe');
    prepareReader(probeDir);
    runReaderProbe(probeDir, 'checkLevelHistory', doorDeps(paths), subject.id);
  }));
