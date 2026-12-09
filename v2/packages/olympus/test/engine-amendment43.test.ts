import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createConnectorRegistry,
  createElevatedReadScope,
  LEVEL_SECURE,
  type Limits,
  type ModelRouter,
  type Queue,
  type Store,
  type Verbs,
} from '@olympus/memory-core';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import type {
  Gate,
  GateModule,
  IngestHandler,
  ManageExecutor,
  StatusParts,
} from '../src/contracts.ts';
import { type EngineDaemonConfig, startEngineDaemon } from '../src/engine/index.ts';
import {
  allocateTestInstall,
  createMemoryCredentialStore,
  createMemoryFolderHolder,
} from './engine-test-helpers.ts';

const startupOrder = [
  'credentials',
  'store',
  'models',
  'background scope',
  'extractors',
  'queue',
  'verbs',
  'executors',
  'gate',
  'ingest',
  'status parts',
] as const;

type Stage = (typeof startupOrder)[number];

const stageNames: Record<Stage, RegExp> = {
  credentials: /credential/i,
  store: /store/i,
  models: /model/i,
  'background scope': /scope/i,
  extractors: /extractor/i,
  queue: /queue/i,
  verbs: /verb/i,
  executors: /executor/i,
  gate: /gate/i,
  ingest: /ingest/i,
  'status parts': /status[\s_-]*parts/i,
};

function unexpectedUse(): never {
  throw new Error('Unexpected use of a startup fixture');
}

async function startupFixture(dataDir: string, fault?: Stage) {
  const calls: Stage[] = [];
  const closed: Stage[] = [];
  let storeLimits: Limits | undefined;
  let gateExecutors: readonly ManageExecutor[] | undefined;
  let externalExecutor: ManageExecutor | undefined;
  const install = await allocateTestInstall(dataDir);

  function record(stage: Stage): void {
    calls.push(stage);
    if (stage === fault) {
      throw new Error('Injected failure');
    }
  }

  const gate: GateModule = {
    mintEngineBackgroundReadScope() {
      record('background scope');
      return createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'startup-test',
        reason: 'startup test of the background scope',
      });
    },
    createGate(engine): Gate {
      record('gate');
      gateExecutors = engine.executors;
      return {
        list: unexpectedUse,
        read: unexpectedUse,
        search: unexpectedUse,
        answer: unexpectedUse,
        manage: unexpectedUse,
        checkApproval: unexpectedUse,
        listApprovals: unexpectedUse,
        getApproval: unexpectedUse,
        decideApproval: unexpectedUse,
        acknowledgeDelivery: unexpectedUse,
        needsYou: unexpectedUse,
      };
    },
  };

  const deps = {
    credentials() {
      record('credentials');
      return createMemoryCredentialStore();
    },
    async openStore(limits: Limits): Promise<Store> {
      record('store');
      storeLimits = limits;
      // This fixture exposes only the store method startup and stop need.
      return {
        async close() {
          closed.push('store');
        },
      } as Store;
    },
    createModels(): ModelRouter {
      record('models');
      return {
        run: unexpectedUse,
        getActiveModel: unexpectedUse,
        listJobAssignments: unexpectedUse,
      };
    },
    connectorRegistry: createConnectorRegistry([]),
    gate,
    createSortStage: () => ({ sort: unexpectedUse }),
    queue: {
      deps: {
        dataDir,
        installBinDir: join(dataDir, 'bin'),
        sortStage: { sort: unexpectedUse },
        extractors() {
          record('extractors');
          return [];
        },
      },
      createQueue(): Queue {
        record('queue');
        return {
          async start() {},
          async stop() {
            closed.push('queue');
          },
          requestFreshness: unexpectedUse,
          status: unexpectedUse,
          withConnector: unexpectedUse,
          withPendingConnector: unexpectedUse,
        };
      },
    },
    createVerbs(): Verbs {
      record('verbs');
      return {
        list: unexpectedUse,
        read: unexpectedUse,
        search: unexpectedUse,
        answer: unexpectedUse,
        resolveNames: unexpectedUse,
      };
    },
    createExecutors() {
      record('executors');
      externalExecutor = { handles: () => false, execute: unexpectedUse };
      return {
        executors: [externalExecutor],
        signInDoor: {
          openSignIn: unexpectedUse,
          completeCallback: unexpectedUse,
          storeSecret: unexpectedUse,
        },
      };
    },
    ingest(): IngestHandler {
      record('ingest');
      return { ingest: unexpectedUse };
    },
    statusParts(): StatusParts {
      record('status parts');
      return {
        sources: unexpectedUse,
        spending: unexpectedUse,
        downloadingModels: unexpectedUse,
        estimatedRemainingMs: unexpectedUse,
      };
    },
  };

  const config: EngineDaemonConfig = {
    dataDir,
    host: install.host,
    port: install.port,
    dashboardBaseUrl: install.dashboardBaseUrl,
    holdDataFolder: createMemoryFolderHolder(),
    // Amendment 43 makes these dependencies factories. Run that input on the old daemon too.
    deps: deps as unknown as EngineDaemonConfig['deps'],
  };
  return {
    config,
    calls,
    closed,
    get storeLimits() {
      return storeLimits;
    },
    get gateExecutors() {
      return gateExecutors;
    },
    get externalExecutor() {
      return externalExecutor;
    },
  };
}

test('must-hold: startup calls factories once in order after limits', async () => {
  await withTempDir('engine-start-order-', async (dataDir) => {
    const limitsPath = join(dataDir, 'limits.yaml');
    const fixture = await startupFixture(dataDir);
    await writeFile(limitsPath, 'unknown_test_limit: 1\n');
    await expect(startEngineDaemon(fixture.config)).rejects.toThrow('limits.yaml');
    expect(fixture.calls).toEqual([]);

    const listLimit = 2;
    await writeFile(limitsPath, `LIST_DEFAULT_LIMIT: ${listLimit}\n`);
    const daemon = await startEngineDaemon(fixture.config);
    try {
      expect(fixture.storeLimits?.LIST_DEFAULT_LIMIT).toBe(listLimit);
      expect(fixture.calls).toEqual([...startupOrder]);
      expect(fixture.gateExecutors).toContain(fixture.externalExecutor);
      expect(fixture.gateExecutors?.some((part) => part.handles({ action: 'status' }))).toBe(true);
    } finally {
      await daemon.stop();
    }
  });
});

test('must-hold: a failed factory stops startup and unwinds in reverse', async () => {
  const failures: string[] = [];
  for (const stage of startupOrder) {
    await withTempDir('engine-start-fault-', async (dataDir) => {
      const fixture = await startupFixture(dataDir, stage);
      const outcome = await startEngineDaemon(fixture.config).then(
        (daemon) => ({ daemon, error: undefined }),
        (error: unknown) => ({ daemon: undefined, error }),
      );
      const calls = [...fixture.calls];
      const closed = [...fixture.closed];
      await outcome.daemon?.stop();

      const retry = await startupFixture(dataDir);
      const daemon = await startEngineDaemon({
        ...retry.config,
        holdDataFolder: fixture.config.holdDataFolder,
      });
      await daemon.stop();

      const earlier = startupOrder.slice(0, startupOrder.indexOf(stage));
      const expectedClosed = earlier
        .filter((part) => part === 'store' || part === 'queue')
        .reverse();
      const message = outcome.error instanceof Error ? outcome.error.message : '';
      if (!stageNames[stage].test(message)) {
        failures.push(`${stage}: expected a named start error, got ${message || 'none'}`);
      }
      if (calls.join(',') !== [...earlier, stage].join(',')) {
        failures.push(`${stage}: factory calls were [${calls.join(', ')}]`);
      }
      if (closed.join(',') !== expectedClosed.join(',')) {
        failures.push(`${stage}: cleanup was [${closed}], expected [${expectedClosed}]`);
      }
    });
  }
  if (failures.length) {
    fail(failures.join('\n'));
  }
});

test('must-hold: one daemon per folder until stop', async () => {
  await withTempDir('engine-one-daemon-', async (dataDir) => {
    const first = await startupFixture(dataDir);
    const daemon = await startEngineDaemon(first.config);
    let secondConfig: EngineDaemonConfig;
    let duplicateCalls: Stage[];
    let refusal: unknown;
    try {
      const second = await startupFixture(dataDir);
      secondConfig = { ...second.config, holdDataFolder: first.config.holdDataFolder };
      const duplicate = await startEngineDaemon(secondConfig).catch((error: unknown) => {
        refusal = error;
        return undefined;
      });
      await duplicate?.stop();
      duplicateCalls = [...second.calls];
    } finally {
      await daemon.stop();
    }

    const restarted = await startEngineDaemon(secondConfig);
    await restarted.stop();

    expect(duplicateCalls).not.toContain('store');
    if (!(refusal instanceof Error)) {
      fail('Expected the duplicate start to reject with a typed error');
    }
    expect((refusal as Error & { code?: string }).code).toBe('data_folder_locked');
    expect(refusal.message).toContain(dataDir);
  });
});
