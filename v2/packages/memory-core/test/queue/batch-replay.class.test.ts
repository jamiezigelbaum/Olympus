import { expect, test } from '../../../../testkit.ts';
import { createQueue } from '../../src/queue/index.ts';
import { batchPairs, observeBatchPair } from '../connectors/batch-pair-fixture.ts';
import { addAccount, queueDeps, scriptedConnector, withStore } from './fixture.ts';

test('(f) connector batches preserve the item union and count each newly stored item once', async () => {
  const failures: string[] = [];
  for (const { label, batches } of batchPairs()) {
    await withStore(async (store) => {
      const { id } = await addAccount(store);
      const connector = scriptedConnector(async (ctx) => {
        const { differences, totalAccepted } = await observeBatchPair(store, batches, (batch) =>
          ctx.emit(batch),
        );
        failures.push(...differences.map((difference) => `${label}, ${difference}`));
        return { outcome: 'ok', items_emitted: totalAccepted };
      });
      const queue = createQueue(queueDeps(store, [connector]));
      try {
        const report = await queue.requestFreshness({ account_id: id }, { force: true });
        expect(report.sources.map(({ outcome }) => outcome)).toEqual(['synced']);
      } finally {
        await queue.stop();
      }
    });
  }
  expect(failures).toEqual([]);
});
