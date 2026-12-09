import type { Store, UpsertItemInput } from '../../src/contracts/store.ts';
import { LEVEL_PRIVATE, LEVEL_SECRET, type Level } from '../../src/types.ts';
import { float32ToBytes, makeVector, settlePrivate } from './helpers.ts';

export interface StoreRead {
  method: keyof Store;
  query: unknown;
  result: unknown;
  rows: number;
}

interface StoreCall {
  readonly method: keyof Store;
  readonly args: readonly unknown[];
}

export function collections(result: unknown): readonly [string, number][] {
  if (Array.isArray(result)) return [['rows', result.length]];
  if (result instanceof Map || result instanceof Set) return [['rows', result.size]];
  if (!result || typeof result !== 'object') return [];
  if ('id' in result || 'item_id' in result) return [['rows', 1]];
  return Object.entries(result).flatMap(([key, value]) => {
    if (Array.isArray(value)) return [[key, value.length] as const];
    if (key === 'facets') return collections(value);
    return [];
  });
}

export function observeStore(store: Store) {
  const reads: StoreRead[] = [];
  const calls: StoreCall[] = [];
  const observed = new Proxy(
    { ...store },
    {
      get(target, key: keyof Store) {
        const method = target[key];
        if (typeof method !== 'function') return method;
        return async (...args: unknown[]) => {
          calls.push({ method: key, args });
          const result: unknown = await Reflect.apply(method, store, args);
          const rows = collections(result).reduce((sum, [, count]) => sum + count, 0);
          reads.push({ method: key, query: args[1], result, rows });
          return result;
        };
      },
    },
  );
  return { store: observed, reads, calls };
}

export function done<T>(
  outcome: T & { status: 'done' | 'running' },
): Extract<T, { status: 'done' }> {
  if (outcome.status !== 'done') throw new Error('Expected the synthetic verb call to complete');
  return outcome as Extract<T, { status: 'done' }>;
}

const version = 'observed-fixture-v1';

export async function makeArchive(store: Store) {
  const source = 'syn-src';
  const account = await store.upsertAccount({
    source,
    external_account_id: 'observed',
    display_name: 'Synthetic archive',
  });
  let sequence = 0;
  async function add(
    options: {
      body?: string;
      title?: string;
      tier?: Level;
      vector?: boolean;
      item?: Partial<UpsertItemInput>;
    } = {},
  ) {
    sequence += 1;
    const hash = `fixture-${sequence}`;
    const date = Date.UTC(2025, 0, sequence);
    const tier = options.tier ?? LEVEL_PRIVATE;
    const body = tier === LEVEL_SECRET ? 'SECRET_CANARY_TOKEN ' + options.body : options.body;
    const result = await store.upsertItem({
      source,
      account_id: account.id,
      external_id: hash,
      media_kind: 'document',
      title: options.title,
      body_text: body,
      body_hash: hash,
      authored_at: date,
      saved_at: date,
      extract_status: 'ready',
      chunks: body
        ? [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: body.length,
              text: body,
              text_hash: hash,
              index_version: version,
              ...(options.vector
                ? {
                    embedding: float32ToBytes(makeVector(1)),
                    embedding_model: 'fake-embed-model',
                    embedding_dim: 4,
                  }
                : {}),
            },
          ]
        : [],
      ...options.item,
    });
    if (tier === LEVEL_PRIVATE) await settlePrivate(store, result.item_id, hash);
    return { id: result.item_id, tier, body, title: options.title, date };
  }
  return { add, account, activateVectors: () => store.setActiveIndexVersion(version) };
}
