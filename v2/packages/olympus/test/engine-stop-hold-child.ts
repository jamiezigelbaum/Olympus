import { spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { ENGINE_V1_ROUTES as routes, type UnlockStatusResponse } from '../src/engine/api-types.ts';
import { startEngineDaemon } from '../src/engine/index.ts';
import { folderHoldOnPort } from './engine-folder-hold-fixture.ts';
import {
  allocateTestInstall,
  createFakeEngineHarness,
  createMemoryCredentialStore,
  extractSessionCookie,
} from './engine-test-helpers.ts';
import { endpoint, json } from './engine-wall-fixture.ts';

const [, , dataDir, fault] = process.argv;
if (!dataDir || (fault !== 'queue' && fault !== 'store' && fault !== 'both')) {
  throw new Error('Expected the test data folder and shutdown fault');
}

const install = await allocateTestInstall(dataDir);
let hold = await allocateTestInstall(dataDir);
while (hold.port === install.port) {
  hold = await allocateTestInstall(dataDir);
}
const holdDataFolder = folderHoldOnPort(hold.port);
const resetEntry = fileURLToPath(new URL('./engine-reset-process-child.ts', import.meta.url));

function reset() {
  const result = spawnSync(process.execPath, [resetEntry, install.dataDir, String(hold.port)], {
    encoding: 'utf8',
    timeout: DEFAULT_LIMITS.DB_BUSY_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  });
  if (result.error) throw result.error;
  if (result.status === null) throw new Error(`Reset terminated with ${result.signal}`);
  return result;
}

const requestEntered = Promise.withResolvers<void>();
const finishRequest = Promise.withResolvers<void>();
const findings: string[] = [];
const credentials = createMemoryCredentialStore();
const queueFault = new Error('injected queue stop rejection');
const storeFault = new Error('injected store close exception');
let parkNextRequest = false;
let storeClosed = false;
let now = 1;

function checkResetRefused(phase: string) {
  const busy = reset();
  if (busy.status === 0) {
    findings.push(`terminal reset succeeded ${phase}`);
  } else if (!busy.stderr.includes(install.dataDir) || !/stop the engine/i.test(busy.stderr)) {
    findings.push(
      `terminal reset did not name the held folder and say to stop the engine ${phase}`,
    );
  }
}

const { deps } = createFakeEngineHarness({
  dataDir,
  credentials: {
    ...credentials,
    async listKeys(prefix) {
      if (parkNextRequest) {
        parkNextRequest = false;
        requestEntered.resolve();
        await finishRequest.promise;
      }
      return credentials.listKeys(prefix);
    },
  },
});
const daemon = await startEngineDaemon({
  ...install,
  holdDataFolder,
  nowMs: () => now,
  deps: {
    ...deps,
    async openStore(limits) {
      const store = await deps.openStore(limits);
      return {
        ...store,
        close() {
          checkResetRefused('during store close');
          storeClosed = true;
          const closing = store.close();
          if (fault !== 'queue') throw storeFault;
          return closing;
        },
      };
    },
    queue: {
      ...deps.queue,
      createQueue(input) {
        const queue = deps.queue.createQueue(input);
        return {
          ...queue,
          async stop() {
            await queue.stop();
            if (fault !== 'store') throw queueFault;
          },
        };
      },
    },
  },
});

const { token } = await daemon.tokens.issue({ surface: 'dashboard', label: 'Fixture dashboard' });
const claim = await endpoint(daemon.url, routes.unlockVerifyPhrase, token, {
  purpose: 'setup',
  phrase: 'A synthetic phrase for the shutdown fixture',
});
const cookie = extractSessionCookie(claim.headers.get('set-cookie'));
if (!claim.ok || !cookie) throw new Error(`Fixture claim failed: ${await claim.text()}`);

async function status(url: string, bearer: string) {
  const response = await endpoint(url, routes.unlockStatus, bearer, undefined, cookie);
  if (!response.ok) throw new Error(`Unlock status failed: ${await response.text()}`);
  return json<UnlockStatusResponse>(response);
}

if (!(await status(daemon.url, token)).unlocked) throw new Error('Fixture cookie did not unlock');
parkNextRequest = true;
now += 1;
// Once released this request can renew the old cookie and persist unlock state.
const inFlight = status(daemon.url, token).catch((error: unknown) => error);
await requestEntered.promise;
const stopping = daemon.stop().then(
  () => 'shutdown resolved without reporting the fault',
  (error: unknown) => inspect(error),
);
// Let shutdown run with the request parked, regardless of which stop step runs first.
await new Promise<void>((resolve) => setImmediate(resolve));
try {
  checkResetRefused('while a dashboard request was still in flight');
} finally {
  finishRequest.resolve();
}

await inFlight;
const reported = await stopping;
if (fault !== 'store' && !reported.includes(queueFault.message)) {
  findings.push('shutdown did not report the queue stop rejection');
}
if (fault !== 'queue' && !reported.includes(storeFault.message)) {
  findings.push('shutdown did not report the store close exception');
}
if (!storeClosed) findings.push('shutdown skipped store close');

const listening = await new Promise<boolean>((resolve, reject) => {
  const connection = createConnection({ host: install.host, port: install.port });
  connection.once('connect', () => {
    connection.destroy();
    resolve(true);
  });
  connection.once('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'ECONNREFUSED') resolve(false);
    else reject(error);
  });
});
if (listening) findings.push('HTTP still accepted connections after shutdown settled');
const stoppedReset = reset();
if (stoppedReset.status !== 0)
  throw new Error(`Reset after shutdown failed: ${stoppedReset.stderr}`);
if (listening && (await status(daemon.url, token)).unlocked) {
  findings.push('the old cookie unlocked on the original daemon after reset');
}

let restart = await allocateTestInstall(dataDir);
while (restart.port === hold.port) {
  restart = await allocateTestInstall(dataDir);
}
const restarted = await startEngineDaemon({
  ...restart,
  holdDataFolder,
  nowMs: () => now,
  deps: createFakeEngineHarness({ dataDir }).deps,
});
try {
  const { token } = await restarted.tokens.issue({
    surface: 'dashboard',
    label: 'Fixture dashboard after restart',
  });
  const after = await status(restarted.url, token);
  if (after.claimed || after.unlocked) findings.push('reset did not survive restart');
} finally {
  await restarted.stop();
}

// Exit even when the broken shutdown left a listener open.
console.log(JSON.stringify(findings));
process.exit(0);
