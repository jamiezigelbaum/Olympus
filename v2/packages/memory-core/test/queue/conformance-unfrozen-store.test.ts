// Verifies all 10 queue conformance cases (queue.ts + queue-stages.ts) with an unfrozen
// store wrapper carrying settleJournal while L0 Proxy-on-frozen-store and L1 settleJournal land.

import { runQueueConformance, type QueueConformanceFactory } from '../../conformance/queue.ts';
import type { Store } from '../../src/contracts/store.ts';
import { createQueue } from '../../src/queue/index.ts';
import { makeCredentials, openFixtureStore } from './fixture.ts';

const harness: QueueConformanceFactory = async (dir) => {
  const real = await openFixtureStore(dir);
  const store: Store = {
    ...real,
    settleJournal:
      typeof real.settleJournal === 'function'
        ? real.settleJournal.bind(real)
        : async () => ({ clear_owed_since: null }),
  };
  return {
    store,
    createQueue,
    credentialStore: makeCredentials(),
    cleanup: () => real.close(),
  };
};

runQueueConformance(harness, 'L11 queue (unfrozen store shim)');
