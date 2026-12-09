import type { NormalizedBatch } from '../../src/contracts/connector.ts';
import type { Store } from '../../src/contracts/store.ts';
import { item, storedItems } from '../queue/fixture.ts';

type BatchPair = readonly [NormalizedBatch, NormalizedBatch];
type Emit = (batch: NormalizedBatch) => Promise<{ readonly accepted: number }>;

export function* batchPairs() {
  for (const size of [1, 2]) {
    const batch = (group: string, page: number): NormalizedBatch => ({
      items: Array.from({ length: size }, (_, index) => item(`${group}-${index + 1}`)),
      cursor: { page },
    });
    const cases: Record<string, BatchPair> = {
      'same cursor, different items': [batch('first', 1), batch('second', 1)],
      'same items and cursor': [batch('first', 1), batch('first', 1)],
      'same items, different cursor': [batch('first', 1), batch('first', 2)],
    };
    for (const [label, batches] of Object.entries(cases)) {
      yield { label: `${label} (batch size ${size})`, batches };
    }
  }
}

export async function observeBatchPair(store: Store, batches: BatchPair, emit: Emit) {
  const expectedIds = new Set<string>();
  const differences: string[] = [];
  let totalAccepted = 0;
  let storedCount = 0;
  for (const [index, batch] of batches.entries()) {
    for (const row of batch.items) {
      expectedIds.add(row.external_id);
    }
    const { accepted } = await emit(batch);
    totalAccepted += accepted;
    const actual = (await storedItems(store)).map((row) => row.external_id).sort();
    const expected = [...expectedIds].sort();
    const newlyStored = actual.length - storedCount;
    storedCount = actual.length;
    if (JSON.stringify(actual) !== JSON.stringify(expected) || accepted !== newlyStored) {
      differences.push(
        `emit ${index + 1}: stored [${actual}], expected [${expected}]; accepted ${accepted}, newly stored ${newlyStored}`,
      );
    }
  }
  return { differences, totalAccepted };
}
