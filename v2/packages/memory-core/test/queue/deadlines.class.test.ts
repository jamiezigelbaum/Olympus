import { setImmediate } from 'node:timers/promises';
import { expect, test, withTempDir } from '../../../../testkit.ts';
import { createQueue } from '../../src/queue/index.ts';
import { observeStore } from './class-store.ts';
import {
  addAccount,
  descriptor,
  epoch,
  item,
  limits,
  openFixtureStore,
  part,
  queueDeps,
  queueRoots,
  scriptedConnector,
  source,
  withStore,
} from './fixture.ts';

function virtualTimers() {
  const originalSet = globalThis.setTimeout;
  const originalClear = globalThis.clearTimeout;
  const timers = new Map<number, { at: number; fire: () => void }>();
  let next = 0;
  let now = epoch;
  globalThis.setTimeout = ((fn: () => void, delay = 0) => {
    next += 1;
    timers.set(next, { at: now + delay, fire: fn });
    return next;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => timers.delete(id)) as typeof clearTimeout;
  return {
    now: () => now,
    deadlines: () => [...timers.values()].map(({ at }) => at - epoch),
    async advanceTo(target: number) {
      let dispatched = 0;
      while (true) {
        const earliest = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!earliest || earliest[1].at > target) {
          break;
        }
        if (earliest[1].at < now) {
          throw new Error('Virtual timer went backwards');
        }
        dispatched += 1;
        if (dispatched > 100) {
          throw new Error('Virtual scheduler did not settle');
        }
        const [id, timer] = earliest;
        now = timer.at;
        timers.delete(id);
        timer.fire();
        await setImmediate();
      }
      now = target;
      await setImmediate();
    },
    restore() {
      globalThis.setTimeout = originalSet;
      globalThis.clearTimeout = originalClear;
    },
  };
}

test('(c) no retry or scheduled source is lost after the first timer fires', async () => {
  await withStore(async (store, dir) => {
    const events: string[] = [];
    const settings = { ...limits, SYNC_INTERVAL_FREQUENT_MS: 100, SYNC_INTERVAL_DAILY_MS: 200 };
    const connectors = [
      { id: source, intervalLimit: 'SYNC_INTERVAL_FREQUENT_MS', due: 8 },
      { id: 'fixture-other', intervalLimit: 'SYNC_INTERVAL_DAILY_MS', due: 30 },
    ] as const;
    for (const entry of connectors) {
      const account = await store.upsertAccount({
        source: entry.id,
        part,
        external_account_id: entry.id,
        display_name: entry.id,
      });
      await store.updateAccountHealth(account.id, {
        last_success_at: epoch + entry.due - settings[entry.intervalLimit],
      });
    }
    const account = (await store.listAccounts({ source }))[0]!;
    const attemptNames = new Map<string, string>();
    const deadlines = [5, 10, 20];
    for (const [retry, offset] of deadlines.entries()) {
      const name = `retry@+${offset}`;
      const saved = await store.upsertItem({
        ...item(name),
        body_text: null,
        media_kind: 'document',
        account_id: account.id,
        source,
        extract_status: 'pending',
      });
      for (let attempt = 0; attempt <= retry; attempt += 1) {
        const failure = await store.recordWorkFailure({
          item_id: saved.item_id,
          stage: 'extract',
          error: 'extract_failed',
          now_ms: epoch,
        });
        if (attempt === retry) {
          expect(failure.next_attempt_at).toBe(epoch + offset);
        }
      }
      attemptNames.set(saved.item_id, name);
    }

    const clock = virtualTimers();
    const recorded = observeStore(store, (method, args, run) => {
      if (method === 'recordExtractResult') {
        const input = args[0] as { item_id: string };
        events.push(`${attemptNames.get(input.item_id)} at ${clock.now() - epoch}`);
      }
      return run();
    });
    const queue = createQueue({
      ...queueDeps(
        recorded,
        connectors.map(({ id, intervalLimit }) =>
          scriptedConnector(
            async (ctx) => {
              events.push(`${id} at ${ctx.nowMs() - epoch}`);
              return { outcome: 'ok', items_emitted: 0 };
            },
            {
              ...descriptor,
              sourceId: id,
              parts: [{ ...descriptor.parts[0]!, freshness: { mode: 'interval', intervalLimit } }],
            },
          ),
        ),
      ),
      ...queueRoots(dir),
      limits: settings,
      nowMs: clock.now,
    });
    try {
      await queue.start();
      await clock.advanceTo(epoch);
      await clock.advanceTo(epoch + 30);
      expect(events).toEqual([
        'retry@+5 at 5',
        'fixture-source at 8',
        'retry@+10 at 10',
        'retry@+20 at 20',
        'fixture-other at 30',
      ]);
    } finally {
      try {
        await queue.stop();
      } finally {
        clock.restore();
      }
    }
  });
});

test('restart arms one timer and services retry debt beyond LIST_MAX_LIMIT without a sync', async () => {
  await withTempDir('olympus-l11-retries-', async (dir) => {
    const settings = { ...limits, LIST_MAX_LIMIT: 2 };
    const deadlines = [5, 10, 20];
    const names = new Map<string, number>();
    const before = await openFixtureStore(dir);
    try {
      const account = await addAccount(before);
      for (const [retry, offset] of deadlines.entries()) {
        const saved = await before.upsertItem({
          ...item(`retry-${offset}`),
          body_text: null,
          media_kind: 'document',
          account_id: account.id,
          source,
          extract_status: 'pending',
        });
        names.set(saved.item_id, offset);
        for (let attempt = 0; attempt <= retry; attempt += 1) {
          const failure = await before.recordWorkFailure({
            item_id: saved.item_id,
            stage: 'extract',
            error: 'extract_failed',
            now_ms: epoch,
          });
          if (attempt === retry) expect(failure.next_attempt_at).toBe(epoch + offset);
        }
      }
    } finally {
      await before.close();
    }

    const store = await openFixtureStore(dir);
    const clock = virtualTimers();
    const attempts: [number | undefined, number][] = [];
    const armed: number[][] = [];
    const recorded = observeStore(store, (method, args, run) => {
      if (method === 'recordExtractResult') {
        const { item_id } = args[0] as Parameters<typeof store.recordExtractResult>[0];
        attempts.push([names.get(item_id), clock.now() - epoch]);
      }
      return run();
    });
    const queue = createQueue({
      ...queueDeps(recorded),
      ...queueRoots(dir),
      limits: settings,
      nowMs: clock.now,
    });
    try {
      await queue.start();
      await clock.advanceTo(epoch);
      for (const offset of deadlines) {
        armed.push(clock.deadlines());
        await clock.advanceTo(epoch + offset);
      }
      expect({ armed, attempts, remaining: clock.deadlines() }).toEqual({
        armed: [[5], [10], [20]],
        attempts: [
          [5, 5],
          [10, 10],
          [20, 20],
        ],
        remaining: [],
      });
    } finally {
      try {
        await queue.stop();
      } finally {
        clock.restore();
        await store.close();
      }
    }
  });
});
