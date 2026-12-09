import { setImmediate } from 'node:timers/promises';
import { describe, expect, test } from '../../../../testkit.ts';
import { QUEUE_CONTRACT_METHODS } from '../../conformance/no-side-doors.ts';
import type { ConnectorContext } from '../../src/contracts/connector.ts';
import type { Queue } from '../../src/contracts/queue.ts';
import type { Store } from '../../src/contracts/store.ts';
import { makeIndexVersion } from '../../src/index-version.ts';
import { createQueue } from '../../src/queue/index.ts';
import { observeStore } from './class-store.ts';
import {
  addAccount,
  descriptor,
  item,
  queueDeps,
  queueRoots,
  scriptedConnector,
  signal,
  source,
  storedItems,
  until,
  withStore,
} from './fixture.ts';

type PublicDoor = Exclude<keyof Queue, 'stop' | 'status'>;

type QueueCall = (
  queue: Queue,
  accountId: string,
  marker: string,
  pause: () => Promise<void>,
) => Promise<boolean>;

const calls: Partial<Record<PublicDoor, QueueCall>> = {
  async start(queue) {
    await queue.start();
    // A no-op start is a valid refusal. The store observer detects a second prelude.
    return false;
  },
  async requestFreshness(queue, accountId) {
    const report = await queue.requestFreshness({ account_id: accountId }, { force: true });
    return report.sources.some(({ outcome }) => outcome !== 'skipped');
  },
  async withConnector(queue, accountId, marker, pause) {
    return queue.withConnector(accountId, async (_connector, ctx) => {
      await pause();
      await ctx.emit({ items: [item(marker)], cursor: { marker } }).catch(() => undefined);
      return true;
    });
  },
};

type PausePoint = keyof Store | 'connector callback' | 'sync callback';

const publicPauses: Partial<Record<PublicDoor, PausePoint>> = {
  start: 'setActiveIndexVersion',
  requestFreshness: 'sync callback',
  withConnector: 'connector callback',
};

const publicDoors = QUEUE_CONTRACT_METHODS.filter(
  (method): method is PublicDoor => method !== 'stop' && method !== 'status',
).map((method) => ({
  name: method === 'start' ? 'start prelude' : method,
  method,
  pauseAt: publicPauses[method],
}));

const loopDoors = [
  { name: 'scheduled sync', pauseAt: 'sync callback' },
  { name: 'judge stage', pauseAt: 'recordJudgeVerdict' },
  { name: 'journal settle', pauseAt: 'settleJournal' },
  { name: 'freshness before sync', pauseAt: 'listAccounts', method: 'requestFreshness' },
] as const satisfies readonly { name: string; pauseAt: PausePoint; method?: PublicDoor }[];

const noPause = async () => {};

function callFor(method: PublicDoor): QueueCall {
  return (
    calls[method] ??
    (async (queue) => {
      await Reflect.apply(queue[method], queue, []);
      return true;
    })
  );
}

function recordWrites(store: Store, observe: (method: keyof Store) => void): Store {
  const reads = /^(get|list|find|count|search|check|inspect|nextPending)/;
  return observeStore(store, async (method, _args, run) => {
    const result = await run();
    if (!reads.test(method)) observe(method);
    return result;
  });
}

describe('L11 stop drains queue-owned work', () => {
  for (const door of [...loopDoors, ...publicDoors]) {
    test(door.name, async () => {
      await withStore(async (store, dir) => {
        const account = await addAccount(store);
        if (door.name === 'judge stage') {
          await store.upsertItem({
            ...item('stage-input'),
            source,
            account_id: account.id,
            extract_status: 'ready',
          });
        }

        const release = signal();
        const writesAfterStop: string[] = [];
        let stopping: Promise<void> | undefined;
        let stopped = false;
        let held = false;
        let secondStart = false;
        async function pause() {
          held = true;
          await release.promise;
        }
        const recorded = recordWrites(store, (method) => {
          if (stopped) writesAfterStop.push(method);
        });
        const paused = observeStore(recorded, async (method, _args, run) => {
          if (door.pauseAt === undefined || method === door.pauseAt) {
            if (!held) {
              await pause();
            } else if (method === 'setActiveIndexVersion') {
              secondStart = true;
            }
          }
          return run();
        });
        const scheduled = door.name === 'scheduled sync';
        const connector = scriptedConnector(
          async (ctx) => {
            if (door.pauseAt === 'sync callback') await pause();
            const result = await ctx.emit({ items: [item('sync-input')] });
            return { outcome: 'ok', items_emitted: result.accepted };
          },
          scheduled
            ? {
                ...descriptor,
                parts: [
                  {
                    ...descriptor.parts[0]!,
                    freshness: { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
                  },
                ],
              }
            : descriptor,
        );
        const method = 'method' in door ? door.method : 'start';
        const lateMethod = 'method' in door ? door.method : 'requestFreshness';
        const queue = createQueue({
          ...queueDeps(paused, [connector]),
          ...queueRoots(dir),
          nowMs: () => account.created_at,
          ...(door.name === 'start prelude'
            ? { activeIndexVersion: makeIndexVersion('fixture-start') }
            : {}),
        });
        const admitted = Promise.allSettled([
          callFor(method)(
            queue,
            account.id,
            'admitted',
            door.pauseAt === 'connector callback' ? pause : noPause,
          ),
        ]);
        try {
          await until(() => held, `pause in ${door.name}`);
          stopping = queue.stop().then(() => {
            stopped = true;
          });
          const late = callFor(lateMethod)(queue, account.id, 'late', noPause).catch(() => false);
          await setImmediate();
          const stoppedWhileHeld = stopped;
          release.resolve();
          const [lateAccepted] = await Promise.all([late, admitted, stopping]);
          await setImmediate();

          expect({ stoppedWhileHeld, lateAccepted, secondStart, writesAfterStop }).toEqual({
            stoppedWhileHeld: false,
            lateAccepted: false,
            secondStart: false,
            writesAfterStop: [],
          });
        } finally {
          release.resolve();
          await admitted;
          await (stopping ?? queue.stop());
          await queue.stop();
        }
      });
    });
  }

  test('a connector cannot write through a context kept after withConnector returns', async () => {
    await withStore(async (store, dir) => {
      const account = await addAccount(store);
      const writes: string[] = [];
      const recorded = recordWrites(store, (method) => writes.push(method));
      const queue = createQueue({
        ...queueDeps(recorded, [
          scriptedConnector(async () => ({ outcome: 'ok', items_emitted: 0 })),
        ]),
        ...queueRoots(dir),
      });
      try {
        let kept: ConnectorContext | undefined;
        expect(
          await queue.withConnector(account.id, async (_connector, ctx) => {
            kept = ctx;
            return ctx.emit({ items: [item('inside-callback')], cursor: { inside: true } });
          }),
        ).toEqual({ accepted: 1 });
        if (!kept) throw new Error('Fixture callback did not receive a context');
        writes.length = 0;
        await kept
          .emit({ items: [item('outside-callback')], cursor: { outside: true } })
          .catch(() => undefined);
        expect({
          writes,
          ids: (await storedItems(store)).map(({ external_id }) => external_id),
          cursor: JSON.parse((await store.getAccount(account.id))!.cursor_json),
        }).toEqual({ writes: [], ids: ['inside-callback'], cursor: { inside: true } });
      } finally {
        await queue.stop();
      }
    });
  });
});
