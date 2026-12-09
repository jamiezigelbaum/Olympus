// The store package export exists in L0. Its implementation lands from L1.
declare module '@olympus/memory-core/store' {
  export const openStore: import('@olympus/memory-core/conformance/store').StoreFactory;
}
