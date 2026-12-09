import type { OpenStore } from '../../../../memory-core/src/index.ts';

export const openLaneStore: OpenStore = async (dataDir, deps) => {
  const { openStore } = await import(
    // @ts-ignore On the pre-merge head, supply the L1 Store in a test snapshot.
    '../../../../memory-core/src/store/index.ts'
  );
  return openStore(dataDir, deps);
};
