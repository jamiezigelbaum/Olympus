// Runs L0 Store and VectorIndex conformance suites on SqliteStore and ExactFloat32VectorIndex.

import { runStoreConformance } from '../../conformance/store.ts';
import { runVectorIndexConformance } from '../../conformance/vector-index.ts';
import {
  createExactFloat32VectorIndex,
  openStore,
  openStoreWithVectorIndex,
} from '../../src/store/index.ts';

runStoreConformance((dir, options) => openStore(dir, options), 'SqliteStore', {
  openWithVectors: async (dir, options) => {
    const { store, vectorIndex } = await openStoreWithVectorIndex(dir, options);
    return {
      store,
      searchVectors: async (scope, queryVector, limit, filter) => {
        const candidateIds = await store.listMatchingItemIds(scope, filter);
        const scopedItems = await store.getItems(scope, [...candidateIds]);
        const allowed = new Set(
          scopedItems.filter((it) => !it.content_withheld).map((it) => it.id),
        );
        return vectorIndex.search(queryVector, limit, { allowed_item_ids: allowed });
      },
    };
  },
});
runVectorIndexConformance(() => createExactFloat32VectorIndex(), 'ExactFloat32VectorIndex');
