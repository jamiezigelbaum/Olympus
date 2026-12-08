// Runs L0 Store and VectorIndex conformance suites on SqliteStore and ExactFloat32VectorIndex.

import { runStoreConformance } from '../../conformance/store.ts';
import { runVectorIndexConformance } from '../../conformance/vector-index.ts';
import { createExactFloat32VectorIndex, openStore } from '../../src/store/index.ts';

runStoreConformance((dir, options) => openStore(dir, options), 'SqliteStore');
runVectorIndexConformance(() => createExactFloat32VectorIndex(), 'ExactFloat32VectorIndex');
