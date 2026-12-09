/// <reference path="./engine-store-fixture.d.ts" />

import { Server, ServerResponse } from 'node:http';
import { basename, join } from 'node:path';
import type { Store } from '@olympus/memory-core';
import { logFaults } from './engine-log-faults.ts';

const [, , dataDir, mode = '', ...argumentsForMode] = process.argv;
if (!dataDir || !mode) throw new Error('Missing fixture arguments');

class FixtureFault extends Error {
  readonly step: string;

  constructor(step: string) {
    super('MauveThistle AmberStarling', { cause: new Error('IndigoClover SilverWren') });
    this.name = 'FixtureFault';
    this.step = step;
  }
}

function fail(): never {
  console.log(`fixture fault reached: ${mode}`);
  const kind = argumentsForMode[0];
  if (kind) {
    if (!(kind in logFaults)) throw new Error(`Unknown fault fixture ${kind}`);
    throw logFaults[kind as keyof typeof logFaults]();
  }
  throw new FixtureFault(mode);
}

const observed: string[] = [];
let stopping = false;
function record(step: string) {
  if (!stopping) return;
  observed.push(step);
  if (argumentsForMode.includes(step)) throw new FixtureFault(step);
}

// Fault the outer I/O calls. Load the engine only after substituting the filesystem port.
const fs = require('node:fs/promises') as typeof import('node:fs/promises');
const { rename, writeFile } = fs;
let armed = false;
fs.rename = async (from, to) => {
  const name = basename(String(to));
  if (armed && mode === 'session renewal' && name === 'unlock.json') fail();
  if (armed && mode === 'approval reconcile' && name === 'policy.json') fail();
  await rename(from, to);
};

const { DEFAULT_LIMITS, OWNER_TAP_TO_RAISE_LIMITS } = await import('@olympus/memory-core');
const { startEngineDaemon } = await import('../src/engine/index.ts');
const { ENGINE_V1_ROUTES: routes } = await import('../src/engine/api-types.ts');
const { issue, phrase } = await import('./engine-second-step-fixture.ts');
const {
  allocateTestInstall,
  createFakeEngineHarness,
  createMemoryFolderHolder,
  extractSessionCookie,
} = await import('./engine-test-helpers.ts');
const { endpoint, turn } = await import('./engine-wall-fixture.ts');

if (mode === 'real engine throw') {
  await writeFile(join(dataDir, 'policy.json'), '');
}

let limitName = 'DB_BUSY_TIMEOUT_MS' as keyof typeof DEFAULT_LIMITS;
let limitValue = DEFAULT_LIMITS[limitName] + 1;
if (mode === 'approval reconcile') {
  const [marked] = OWNER_TAP_TO_RAISE_LIMITS;
  if (!marked) throw new Error('Expected a tap-marked limit');
  limitName = marked;
  limitValue = DEFAULT_LIMITS[marked];
  await writeFile(join(dataDir, 'limits.yaml'), `${marked}: ${limitValue + 1}\n`);
  await writeFile(
    join(dataDir, 'policy.json'),
    `${JSON.stringify(
      {
        version: 1,
        policy_prompt: '',
        secure_send_mode: 'ask_me_first',
        owner_direct_send_target: null,
        spending_caps_microusd: {},
        approved_limit_raises: { [marked]: limitValue + 1 },
        updated_at: 1,
      },
      null,
      2,
    )}\n`,
  );
}

const install = await allocateTestInstall(dataDir);
const { deps } = createFakeEngineHarness({ dataDir });
const background = Promise.withResolvers<void>();
const signal = Promise.withResolvers<void>();
let now = Date.now();

const engine = await startEngineDaemon({
  ...install,
  holdDataFolder: createMemoryFolderHolder(),
  nowMs: () => now,
  installSignalHandlers: mode === 'signal shutdown',
  onSignalStop: signal.resolve,
  restart:
    mode === 'restart shutdown'
      ? undefined
      : () => {
          if (mode === 'restart request') fail();
        },
  deps: {
    ...deps,
    async openStore() {
      if (mode === 'startup') fail();
      return {
        async close() {
          record('store.close');
        },
      } as Store;
    },
    queue: {
      ...deps.queue,
      createQueue(input) {
        const queue = deps.queue.createQueue(input);
        return {
          ...queue,
          async start() {
            if (mode === 'stop' || mode === 'signal shutdown') await background.promise;
            record('queue.start');
            if (mode === 'background start' || mode === 'signal shutdown') fail();
          },
          async stop() {
            record('queue.stop');
            if (mode === 'restart shutdown') fail();
          },
        };
      },
    },
    gate: {
      ...deps.gate,
      createGate(input) {
        const gate = deps.gate.createGate(input);
        return {
          ...gate,
          async list(...args) {
            if (mode === 'route') fail();
            return gate.list(...args);
          },
        };
      },
    },
  },
}).catch((error: unknown) => {
  if (mode !== 'startup' && mode !== 'real engine throw') throw error;
  return undefined;
});

if (engine && mode === 'stop') {
  const { close, closeIdleConnections, closeAllConnections } = Server.prototype;
  // Run the real close operations even on an injected failure so there is no leaked listener.
  Server.prototype.close = function (...args) {
    const result = close.apply(this, args);
    if (stopping) background.resolve();
    record('server.close');
    return result;
  };
  Server.prototype.closeIdleConnections = function () {
    closeIdleConnections.call(this);
    record('closeIdleConnections');
  };
  Server.prototype.closeAllConnections = function () {
    closeAllConnections.call(this);
    record('closeAllConnections');
  };
  const health = await endpoint(engine.url, routes.health);
  if (!health.ok) throw new Error('Fixture daemon did not serve health');
  await health.text();
  stopping = true;
  const errors = await engine.stop().then(
    () => [],
    (error: unknown) => (error instanceof AggregateError ? error.errors : [error]),
  );
  const faults = errors.flatMap(function steps(error: unknown): string[] {
    if (error instanceof AggregateError) return error.errors.flatMap(steps);
    if (error instanceof FixtureFault) return [error.step];
    throw error;
  });
  console.log(JSON.stringify({ observed, faults }));
} else if (engine) {
  try {
    const cli = await issue(engine, 'cli');
    if (mode === 'signal shutdown') {
      process.kill(process.pid, 'SIGTERM');
      background.resolve();
      await signal.promise;
    } else if (mode === 'route') {
      const response = await endpoint(engine.url, routes.verbList, cli, {
        input: { kind: 'count' },
        turn,
      });
      await response.text();
    } else if (mode === 'session renewal') {
      const dashboard = await issue(engine, 'dashboard');
      const claim = await endpoint(engine.url, routes.unlockVerifyPhrase, dashboard, {
        purpose: 'setup',
        phrase,
      });
      const cookie = extractSessionCookie(claim.headers.get('set-cookie'));
      if (!claim.ok || !cookie) throw new Error('Fixture claim did not create a session');
      await claim.text();
      now += 1;
      armed = true;
      const response = await endpoint(engine.url, routes.approvals, dashboard, undefined, cookie);
      if (!response.ok) throw new Error(`Fixture approval list failed: ${await response.text()}`);
      await response.text();
    } else if (mode === 'HTTP send' || mode === 'HTTP fallback') {
      const setHeader = ServerResponse.prototype.setHeader;
      let firstSend = true;
      ServerResponse.prototype.setHeader = function (...args) {
        if (firstSend) {
          firstSend = false;
          fail();
        }
        if (mode === 'HTTP fallback') {
          this.destroy();
          fail();
        }
        return setHeader.apply(this, args);
      };
      // The first send fails. Allow the fallback to close its request if it fails as well.
      const response = endpoint(engine.url, routes.health);
      await response
        .then((reply) => reply.text())
        .catch((error: unknown) => {
          if (mode !== 'HTTP fallback') throw error;
        });
    } else if (mode !== 'background start') {
      armed = true;
      const response = await endpoint(engine.url, routes.manage, cli, {
        operation: {
          action: 'setup',
          op: 'set_limit',
          limit_name: limitName,
          limit_value: limitValue,
        },
        turn,
      });
      await response.text();
      if (mode === 'restart shutdown') await new Promise<void>(() => {});
    }
  } finally {
    await engine.stop().catch((error: unknown) => {
      if (mode !== 'background start' && mode !== 'signal shutdown') throw error;
    });
  }
}
