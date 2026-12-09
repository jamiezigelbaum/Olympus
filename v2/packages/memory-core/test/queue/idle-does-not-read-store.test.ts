import { setImmediate } from 'node:timers/promises';
import { expect, test } from '../../../../testkit.ts';
import type { Store } from '../../src/contracts/store.ts';
import { createQueue } from '../../src/queue/index.ts';
import {
  addAccount,
  descriptor,
  item,
  limits,
  queueDeps,
  scriptedConnector,
  source,
  storedItems,
  until,
  withStore,
} from './fixture.ts';

function virtualTimers(start: number) {
  type Handle = ReturnType<typeof setTimeout>;
  const originals = { setTimeout, clearTimeout, setInterval, clearInterval };
  const pending = new Map<
    Handle,
    {
      due: number;
      interval?: number;
      run: () => void;
    }
  >();
  let now = start;
  function schedule(run: () => void, delay: number, repeat: boolean): Handle {
    const handle = originals.setTimeout(() => {}, 2 ** 30);
    handle.unref();
    const step = Math.max(1, delay);
    pending.set(handle, { due: now + step, interval: repeat ? step : undefined, run });
    return handle;
  }
  function clear(handle: Parameters<typeof clearTimeout>[0]) {
    pending.delete(handle as Handle);
    originals.clearTimeout(handle);
  }

  globalThis.setTimeout = Object.assign(
    (run: () => void, delay = 0) => schedule(run, delay, false),
    originals.setTimeout,
  );
  globalThis.setInterval = Object.assign(
    (run: () => void, delay = 0) => schedule(run, delay, true),
    originals.setInterval,
  );
  globalThis.clearTimeout = clear;
  globalThis.clearInterval = clear;

  return {
    nowMs: () => now,
    async advance(ms: number, onTick?: () => void) {
      const target = now + ms;
      for (;;) {
        const first = [...pending].sort((a, b) => a[1].due - b[1].due)[0];
        if (!first || first[1].due > target) {
          break;
        }
        const [handle, task] = first;
        now = task.due;
        if (task.interval === undefined) {
          clear(handle);
        } else {
          task.due += task.interval;
        }
        task.run();
        await setImmediate();
        onTick?.();
      }
      now = target;
      await setImmediate();
    },
    restore() {
      Object.assign(globalThis, originals);
      for (const handle of pending.keys()) {
        clear(handle);
      }
    },
  };
}

test('idle queue performs no store reads over a quiet minute and wakes for an emit and a due sync', async () => {
  await withStore(async (store) => {
    const start = Date.now();
    const quietMinute = 60_000;
    const interval = 2 * quietMinute;
    const account = await addAccount(store);
    await store.updateAccountHealth(account.id, {
      last_success_at: start,
      last_attempt_at: start,
    });

    const reads: string[] = [];
    let settled = 0;
    let syncs = 0;
    const observed = new Proxy<Store>(
      { ...store },
      {
        get(target, property: keyof Store) {
          const method = target[property];
          if (
            typeof method === 'function' &&
            /^(get|list|find|count|search|nextPending|settleJournal)/.test(property)
          ) {
            return (...args: unknown[]) => {
              reads.push(property);
              if (property === 'settleJournal') {
                settled += 1;
              }
              return Reflect.apply(method, target, args);
            };
          }
          return method;
        },
      },
    );
    const connector = scriptedConnector(
      async (ctx) => {
        syncs += 1;
        const { accepted } = await ctx.emit({ items: [item(`record-${syncs}`)] });
        return { outcome: 'ok', items_emitted: accepted };
      },
      {
        ...descriptor,
        parts: descriptor.parts.map((part) => ({
          ...part,
          freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
        })),
      },
    );
    const clock = virtualTimers(start);
    let queue: ReturnType<typeof createQueue> | undefined;
    try {
      queue = createQueue({
        ...queueDeps(observed, [connector]),
        nowMs: clock.nowMs,
        limits: Object.freeze({ ...limits, SYNC_INTERVAL_FREQUENT_MS: interval }),
      });
      await queue.start();
      await until(() => settled > 0, 'the startup cycle to settle the journal');
      await setImmediate();
      expect(syncs).toBe(0);
      reads.length = 0;

      await clock.advance(quietMinute, () => expect(reads).toEqual([]));
      expect(reads).toEqual([]);
      expect(syncs).toBe(0);

      await queue.requestFreshness({ source }, { force: true });
      await until(async () => {
        const [row] = await storedItems(store);
        return row?.external_id === 'record-1' && row.tier_source === 'judge';
      }, 'a successful emit to wake derived work');
      expect(syncs).toBe(1);
      expect(reads).toContain('nextPendingWork');

      // The explicit sync can reschedule the interval, so advance one full interval after it.
      await clock.advance(interval);
      await until(() => syncs === 2, 'the scheduled sync to wake the queue');
    } finally {
      try {
        await queue?.stop();
      } finally {
        clock.restore();
      }
    }
  });
});
