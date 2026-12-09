/// <reference path="./engine-store-fixture.d.ts" />

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rename, writeFile } from 'node:fs/promises';
import { Server } from 'node:http';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { type HoldDataFolder, resetEngineUnlock, startEngineDaemon } from '../src/engine/index.ts';
import {
  allocateTestInstall,
  createFakeEngineHarness,
  createMemoryCredentialStore,
  createTestWebAuthnVerifier,
} from './engine-test-helpers.ts';

function report(message: object) {
  if (!process.send) throw new Error('Expected the fixture IPC channel');
  process.send(message);
}

export async function runEngineLifetimeFixture(holdDataFolder: HoldDataFolder) {
  const [, , , dataDir, mode, ...faults] = process.argv;
  if (!dataDir) throw new Error('Expected the fixture data folder');

  if (mode === 'reset') {
    await resetEngineUnlock(dataDir, holdDataFolder);
  } else if (mode === 'replace') {
    const first = holdDataFolder(dataDir);
    const replace = once(process, 'message');
    report({ event: 'held' });
    await replace;
    await rename(first.lockPath, first.lockPath + '.before');
    await writeFile(first.lockPath, '');
    try {
      holdDataFolder(dataDir);
      report({ event: 'retaken' });
    } catch (error) {
      report({ event: 'refused', error: String(error) });
    }
    await once(process, 'message');
  } else {
    const install = await allocateTestInstall(dataDir);
    const credentials = createMemoryCredentialStore();
    const request = Promise.withResolvers<void>();
    const queueStarted = Promise.withResolvers<void>();
    const observed: string[] = [];
    let park = false;
    let now = Date.now();

    function step(name: string) {
      observed.push(name);
      if (faults.includes(name)) throw new Error(name);
    }

    const { deps } = createFakeEngineHarness({
      dataDir,
      credentials: {
        ...credentials,
        async listKeys(prefix) {
          if (park) {
            park = false;
            report({ event: 'parked' });
            await request.promise;
          }
          return credentials.listKeys(prefix);
        },
      },
    });
    const daemon = await startEngineDaemon({
      ...install,
      holdDataFolder,
      nowMs: () => now,
      passkeyVerifier: createTestWebAuthnVerifier(),
      deps: {
        ...deps,
        async openStore(limits) {
          if (mode === 'startup-fault') throw new Error('injected store open failure');
          const store = await deps.openStore(limits);
          return {
            ...store,
            close() {
              step('store.close');
              return store.close();
            },
          };
        },
        queue: {
          ...deps.queue,
          createQueue(input) {
            const queue = deps.queue.createQueue(input);
            return {
              ...queue,
              async start() {
                await queue.start();
                if (mode === 'shutdown') {
                  await queueStarted.promise;
                  step('queue.start');
                }
              },
              async stop() {
                await queue.stop();
                step('queue.stop');
              },
            };
          },
        },
      },
    }).catch((error: unknown) => {
      if (mode !== 'startup-fault') throw error;
      return { error: String(error) };
    });

    if ('error' in daemon) {
      report({ event: 'start failed', error: daemon.error });
      await once(process, 'message');
      process.exit(1);
    }

    const { token } = await daemon.tokens.issue({
      surface: 'dashboard',
      label: 'Fixture dashboard',
    });
    const helper =
      mode === 'crash'
        ? spawn(
            process.execPath,
            ['-e', `setTimeout(() => {}, ${DEFAULT_LIMITS.DB_BUSY_TIMEOUT_MS * 2})`],
            { stdio: 'ignore' },
          )
        : undefined;
    if (helper) await once(helper, 'spawn');

    const next = once(process, 'message');
    report({ event: 'ready', url: daemon.url, token, helperPid: helper?.pid });
    const [command] = await next;
    if (command === 'park') {
      park = true;
      now += 1;
      const stop = once(process, 'message');
      report({ event: 'armed' });
      await stop;

      const { close, closeIdleConnections, closeAllConnections } = Server.prototype;
      let closingServer = false;
      Server.prototype.close = function (...args) {
        closingServer = true;
        try {
          const result = close.apply(this, args);
          step('server.close');
          return result;
        } finally {
          closingServer = false;
        }
      };
      Server.prototype.closeIdleConnections = function () {
        closeIdleConnections.call(this);
        if (!closingServer) step('closeIdleConnections');
      };
      Server.prototype.closeAllConnections = function () {
        closeAllConnections.call(this);
        step('closeAllConnections');
      };
      const resume = once(process, 'message');
      const stopping = daemon.stop().then(
        () => [],
        (error: unknown) => {
          const errors = error instanceof AggregateError ? error.errors : [error];
          return errors.map((fault: unknown) =>
            fault instanceof Error ? fault.message : String(fault),
          );
        },
      );
      report({ event: 'stopping' });
      await resume;
      queueStarted.resolve();
      request.resolve();
      const errors = await stopping;
      Server.prototype.close = close;
      Server.prototype.closeIdleConnections = closeIdleConnections;
      Server.prototype.closeAllConnections = closeAllConnections;
      const exit = once(process, 'message');
      report({ event: 'stopped', observed, errors });
      await exit;
    } else {
      await daemon.stop();
    }
  }
  process.exit(0);
}
