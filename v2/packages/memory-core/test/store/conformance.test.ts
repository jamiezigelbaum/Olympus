// Runs L0 Store, Store module exports, and VectorIndex conformance suites.

import { runStoreConformance, runStoreExportsConformance } from '../../conformance/store.ts';
import { runVectorIndexConformance } from '../../conformance/vector-index.ts';
import * as storeModule from '../../src/store/index.ts';
import { createExactFloat32VectorIndex } from '../../src/store/vectors.ts';

// The Store suite registers both Amendment 18 groups (aliases and originals).
runStoreConformance((dir, options) => storeModule.openStore(dir, options), 'SqliteStore');
runStoreExportsConformance(storeModule, 'SqliteStore');
runVectorIndexConformance(() => createExactFloat32VectorIndex(), 'ExactFloat32VectorIndex');
