import { runQueueConformance, type QueueConformanceFactory } from '../../conformance/queue.ts';
import type { CreateQueue } from '../../src/contracts/queue.ts';
import { createQueue } from '../../src/queue/index.ts';
import { makeCredentials, openFixtureStore } from './fixture.ts';

const factory: CreateQueue = createQueue;
const harness: QueueConformanceFactory = async (dir) => {
  const store = await openFixtureStore(dir);
  return {
    store,
    createQueue: factory,
    credentialStore: makeCredentials(),
    cleanup: () => store.close(),
  };
};

// The frozen runner calls registerQueueStageConformance with its shared harness.
runQueueConformance(harness, 'L11 queue');
