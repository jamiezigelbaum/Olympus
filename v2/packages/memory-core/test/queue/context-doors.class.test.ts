import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { mkdir, open, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { describe, expect, test } from '../../../../testkit.ts';
import { accountHelperFolder } from '../../src/account-files.ts';
import type { ConnectorContext } from '../../src/contracts/connector.ts';
import type { CredentialStore } from '../../src/contracts/credential-store.ts';
import { createQueue } from '../../src/queue/index.ts';
import { observeStore } from './class-store.ts';
import {
  addAccount,
  descriptor,
  item,
  limits,
  queueDeps,
  queueRoots,
  scriptedConnector,
  signal,
  until,
  withStore,
} from './fixture.ts';

const origin = 'https://context-fixture.invalid';
const local = { helper: 'fixture-bridge', handover: 'handover' };
const file = 'handover/fixture.txt';
const key = 'fixture';
const finished = { outcome: 'ok', items_emitted: 0 } as const;

type MethodCases<T, Prefix extends string = ''> = {
  [K in keyof T & string as T[K] extends (...args: never[]) => unknown
    ? `${Prefix}${K}`
    : never]: T[K] extends (...args: infer Args) => unknown
    ? Omit<DoorCase, 'args'> & { readonly args: Args }
    : never;
};

interface DoorCase {
  readonly args: readonly unknown[];
  readonly pause?: string;
  readonly synchronous?: true;
}

const cases = {
  // The clock is synchronous, so there is no pending call to drain.
  nowMs: { args: [], synchronous: true },
  http: {
    args: [
      {
        method: 'GET',
        url: `${origin}/records`,
        spend: { max_cost_microusd: 1, billed: () => ({ units: 1, cost_microusd: 1 }) },
      },
    ],
    pause: 'store.recordSpending',
  },
  getCursor: { args: [], pause: 'store.getAccount' },
  isKnownExternalId: { args: ['fixture'], pause: 'store.getItem' },
  emit: {
    args: [{ items: [item('fixture')], cursor: { fixture: true } }],
    pause: 'store.upsertItem',
  },
  'sessionStore.get': { args: [key], pause: 'credentials.get' },
  'sessionStore.set': { args: [key, 'fixture-write'], pause: 'credentials.set' },
  'sessionStore.delete': { args: [key], pause: 'credentials.delete' },
  'sessionStore.keys': { args: [], pause: 'credentials.listKeys' },
  'local.list': { args: [local.handover] },
  'local.read': { args: [file], pause: 'file.read' },
  'local.remove': { args: [file] },
  'local.run': { args: ['probe'], pause: 'store.getAccount' },
} satisfies MethodCases<ConnectorContext> &
  MethodCases<NonNullable<ConnectorContext['sessionStore']>, 'sessionStore.'> &
  MethodCases<NonNullable<ConnectorContext['local']>, 'local.'>;

type Door = (...args: readonly unknown[]) => unknown;

function ownDoors(handle: object, prefix = ''): [string, Door][] {
  return Reflect.ownKeys(handle).flatMap((key): [string, Door][] => {
    const value: unknown = Reflect.get(handle, key);
    const path = prefix + String(key);
    if (typeof value === 'function') {
      return [[path, (...args) => Reflect.apply(value, handle, args)]];
    }
    if ((key === 'sessionStore' || key === 'local') && value && typeof value === 'object') {
      return ownDoors(value, `${path}.`);
    }
    return [];
  });
}

type Mode = 'withConnector' | 'scheduled sync';

async function exercise(mode: Mode, name: string, door: DoorCase, scenario: 'drain' | 'reuse') {
  return withStore(async (store, dir) => {
    const account = await addAccount(store);
    const root = accountHelperFolder(dir, account.id);
    const path = join(root, file);
    await mkdir(join(root, local.handover), { recursive: true });
    await writeFile(path, 'fixture-file');
    await writeFile(join(dir, 'probe.js'), 'process.stdout.write("fixture-helper");');
    const reached = signal();
    const release = signal();
    const callbackReturned = signal();
    let callbackReady = false;
    const invoking = new AsyncLocalStorage<'drain' | 'stale'>();
    let held = false;
    let didStop = false;
    let settled = false;
    let completed = false;
    let now = account.created_at;
    let fromUnitA: Door | undefined;
    let doorResult: Promise<unknown> | undefined;
    const staleCalls: string[] = [];
    const writesAfterStop: string[] = [];
    const contexts: string[][] = [];

    function observe(resource: string) {
      if (invoking.getStore() === 'stale') staleCalls.push(resource);
    }

    async function access<T>(resource: string, write: boolean, run: () => T | Promise<T>) {
      observe(resource);
      if (invoking.getStore() === 'drain' && resource === door.pause && !held) {
        held = true;
        reached.resolve();
        await release.promise;
      }
      const result = await run();
      if (write && didStop) writesAfterStop.push(resource);
      return result;
    }

    const readMethods = /^(get|list|find|count|search|check|inspect|nextPending)/;
    const observedStore = observeStore(store, async (method, _args, run) => {
      const result = await access(`store.${method}`, !readMethods.test(method), run);
      if (method === 'updateAccountHealth' && scenario === 'reuse' && fromUnitA && !completed) {
        // Make the next interval due as soon as the first scheduled sync records its result.
        now = account.created_at + limits.SYNC_INTERVAL_DAILY_MS;
      }
      return result;
    });

    let staleResult: unknown;
    let refused = false;
    let sessionValue: string | null | undefined;
    let filesystem: unknown;
    async function callback(ctx: ConnectorContext) {
      const doors = new Map(ownDoors(ctx));
      contexts.push([...doors.keys()].sort());
      const invoke = doors.get(name);
      if (!invoke) throw new Error(`Fixture did not receive ${name}`);
      if (scenario === 'drain') {
        doorResult = Promise.resolve(invoking.run('drain', () => invoke(...door.args))).finally(
          () => {
            settled = true;
          },
        );
        void doorResult.catch(() => undefined);
        if (door.pause) await reached.promise;
        callbackReady = true;
        callbackReturned.resolve();
        return finished;
      }
      if (!fromUnitA) {
        fromUnitA = invoke;
        return finished;
      }
      const before = await Promise.all(
        [path, join(root, local.handover)].map(async (target) => {
          await utimes(target, 1, 2);
          return (await stat(target)).atimeMs;
        }),
      );
      const retained = fromUnitA;
      try {
        staleResult = await invoking.run('stale', () => retained(...door.args));
      } catch {
        refused = true;
      }
      if (name === 'sessionStore.set') sessionValue = await ctx.sessionStore!.get(key);
      const after = await Promise.all(
        [path, join(root, local.handover)].map((target) =>
          stat(target).then(
            ({ atimeMs }) => atimeMs,
            () => 'missing',
          ),
        ),
      );
      filesystem = { unchanged: JSON.stringify(before) === JSON.stringify(after) };
      completed = true;
      return finished;
    }

    const connector = scriptedConnector(callback, {
      ...descriptor,
      auth: { kind: 'custom_session', label: 'Fixture session' },
      http: { signed: [origin] },
      local,
      parts: [
        {
          ...descriptor.parts[0]!,
          freshness:
            mode === 'scheduled sync'
              ? { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_DAILY_MS' }
              : { mode: 'on_ask' },
          costModel: {
            kind: 'metered',
            bucket: 'fixture',
            daily_cap_limit_name: 'PROVIDER_DAILY_CAP_MICROUSD',
          },
        },
      ],
    });
    const deps = queueDeps(observedStore, [connector]);
    const backing = deps.credentialStore;
    const credentials: CredentialStore = {
      ...backing,
      get: (name) => access('credentials.get', false, () => backing.get(name)),
      set: (name, value, metadata) =>
        access('credentials.set', true, () => backing.set(name, value, metadata)),
      delete: (name) => access('credentials.delete', true, () => backing.delete(name)),
      listKeys: (prefix) => access('credentials.listKeys', false, () => backing.listKeys(prefix)),
    };
    await backing.set(`${account.id}.session.${key}`, 'fixture-original');

    const fetch = globalThis.fetch;
    const probe = await open(path);
    const methods: typeof probe = Object.getPrototypeOf(probe);
    const originalRead = methods.read;
    const originalStat = methods.stat;
    const { ino, dev } = await probe.stat();
    await probe.close();
    if (name === 'local.read') {
      methods.read = async function (this: typeof probe, ...args: unknown[]) {
        const fileStat = await originalStat.call(this);
        const run = () => Reflect.apply(originalRead, this, args);
        return fileStat.ino === ino && fileStat.dev === dev
          ? access('file.read', false, run)
          : run();
      } as typeof originalRead;
    }
    globalThis.fetch = Object.assign(async () => {
      observe('fetch');
      return Response.json({ fixture: true });
    }, fetch);

    const queue = createQueue({
      ...deps,
      ...queueRoots(dir),
      credentialStore: credentials,
      nowMs: () => {
        observe('clock');
        return now;
      },
      helpers: {
        [local.helper]: {
          program: process.execPath,
          actions: { probe: { args: [join(dir, 'probe.js')], wait: true } },
        },
      },
    });
    const runUnit = () => queue.withConnector(account.id, (_connector, ctx) => callback(ctx));
    let admitted: Promise<unknown> | undefined;
    try {
      if (scenario === 'reuse') {
        if (mode === 'scheduled sync') {
          await queue.start();
          await until(() => completed, 'second scheduled unit to use the first unit’s door');
        } else {
          await runUnit();
          await runUnit();
        }
        expect(contexts).toEqual([Object.keys(cases).sort(), Object.keys(cases).sort()]);
        const diagnostic = staleResult === undefined ? {} : { staleResult };
        expect({ refused, staleCalls, filesystem, sessionValue, ...diagnostic }).toEqual({
          refused: true,
          staleCalls: [],
          filesystem: { unchanged: true },
          sessionValue: name === 'sessionStore.set' ? 'fixture-original' : undefined,
        });
        return;
      }

      admitted = mode === 'scheduled sync' ? queue.start() : runUnit();
      void admitted.catch(() => undefined);
      if (door.pause) await until(() => callbackReady, `callback to return after ${door.pause}`);
      else await callbackReturned.promise;
      const pendingAtStop = !settled;
      const stopping = queue.stop().then(() => {
        didStop = true;
        return { settled, filePresent: name === 'local.remove' && existsSync(path) };
      });
      // With the resource held, the queue can finish teardown only if it lost the door.
      if (door.pause) await setImmediate();
      const stoppedBeforeRelease = door.pause ? didStop : false;
      release.resolve();
      const atStop = await stopping;
      const [result] = await Promise.allSettled([doorResult]);
      if (atStop.filePresent && !existsSync(path)) writesAfterStop.push('file.remove');
      expect({
        pendingAtStop,
        stoppedBeforeRelease,
        settledAtStop: atStop.settled,
        writesAfterStop,
      }).toEqual({
        pendingAtStop: true,
        stoppedBeforeRelease: false,
        settledAtStop: true,
        writesAfterStop: [],
      });
      expect(contexts).toEqual([Object.keys(cases).sort()]);
      if (name === 'emit') {
        expect(result).toEqual({ status: 'fulfilled', value: { accepted: 1 } });
      }
      if (name === 'local.remove') {
        expect(result).toEqual({ status: 'fulfilled', value: { outcome: 'ok', removed: true } });
      }
    } finally {
      release.resolve();
      reached.resolve();
      try {
        await admitted?.catch(() => undefined);
        await queue.stop();
        await doorResult?.catch(() => undefined);
      } finally {
        methods.read = originalRead;
        globalThis.fetch = fetch;
      }
    }
  });
}

describe('connector doors belong to one queue unit', () => {
  for (const mode of ['withConnector', 'scheduled sync'] as const) {
    for (const [name, door] of Object.entries<DoorCase>(cases)) {
      if (!door.synchronous) {
        test(`${mode} drains an unawaited ${name} before stop resolves`, () =>
          exercise(mode, name, door, 'drain'));
      }
      test(`${mode} refuses unit A's ${name} during unit B`, () =>
        exercise(mode, name, door, 'reuse'));
    }
  }
});
