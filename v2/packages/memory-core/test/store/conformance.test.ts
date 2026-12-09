// Runs L0 Store and Store module exports conformance suites.

import { runStoreConformance, runStoreExportsConformance } from '../../conformance/store.ts';
import * as storeModule from '../../src/store/index.ts';

// The Store suite registers both Amendment 18 groups (aliases and originals).
runStoreConformance((dir, options) => storeModule.openStore(dir, options), 'SqliteStore');
runStoreExportsConformance(storeModule, 'SqliteStore');
