import type { Store } from '../../src/contracts/store.ts';

// Decorate the real store. In particular, leave absent methods absent.
export function observeStore(
  store: Store,
  observe: (method: keyof Store, args: readonly unknown[], run: () => unknown) => unknown,
): Store {
  return new Proxy(Object.create(store) as Store, {
    get(_target, method: keyof Store) {
      const value = store[method];
      if (typeof value !== 'function') {
        return value;
      }
      return (...args: unknown[]) => observe(method, args, () => Reflect.apply(value, store, args));
    },
  });
}
