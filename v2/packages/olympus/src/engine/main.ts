// Engine composition root (Plan 11.8, Wall 3, Amendment 22): wiring only.
// Takes the OS data-folder hold first, wires real lane exports into EngineDependencies,
// and starts the loopback engine daemon.

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import {
  createConnectorRegistry,
  type Limits,
  type ReadScope,
  type Store,
} from '@olympus/memory-core';
import { defaultSecretScreen } from '@olympus/memory-core/secrets';
import { createVerbs } from '@olympus/memory-core/verbs';
import type { GateBundle } from '../gate/index.ts';
import { resolveInstall } from '../install-defaults.ts';
import { type EngineDaemon, startEngineDaemon } from './daemon.ts';
import type { EngineDependencies } from './deps.ts';
import {
  createDefaultProviders,
  createLateIngestHandler,
  createMissingSortStage,
  createModelRouter,
  createStoreSpendLedger,
  createTrialCredentialStore,
  createTrialGateModule,
  createTrialQueueFactory,
  createTrialStatusParts,
  createTrialXConnector,
  createWhatsAppConnector,
  embedSpaceId,
  extractPinnedArtifact,
  holdDataFolder,
  loadModelsRegistry,
  LocalRunnerSupervisor,
  openTrialStore,
  seedTrialAccounts,
  type FileCredentialStoreOptions,
  type ModelsRegistry,
  type TrialAccountSeed,
} from './trial-shims.ts';

export interface StartEngineOptions {
  readonly dataDir?: string;
  readonly homeDir?: string;
  readonly host?: string;
  readonly port?: number;
  readonly installSignalHandlers?: boolean;
  readonly keyBackend?: FileCredentialStoreOptions['keyBackend'];
  readonly accounts?: readonly TrialAccountSeed[];
  readonly xApiBaseUrl?: string;
}

export interface StartedEngine extends EngineDaemon {
  readonly owed: readonly string[];
}

function collectOwedParts(modelsDir: string, registry: ModelsRegistry): readonly string[] {
  const owed: string[] = [
    'sort stage',
    'provisioner',
    'privacy inspect_item executor',
    'source operations executor (L16)',
    'setup continue_spending_cap executor',
  ];
  const embedSpec = registry.jobs.embed[0];
  const embedArtifact = embedSpec ? extractPinnedArtifact(embedSpec) : null;
  if (!embedArtifact || !existsSync(join(modelsDir, embedArtifact.name))) {
    owed.push('embedding weights');
  }
  owed.push('provider stand-in');
  return Object.freeze(owed);
}

export async function startEngine(options: StartEngineOptions = {}): Promise<StartedEngine> {
  const homeDir = options.homeDir ?? homedir();
  const install = resolveInstall(
    { dataDir: options.dataDir, port: options.port },
    {
      platform: process.platform === 'darwin' ? 'darwin' : 'linux',
      home: homeDir,
      env: process.env,
    },
  );
  const dataDir = install.dataDir;
  const host = options.host ?? install.host;
  const port = install.port;

  // Hold the data folder before opening credentials, models, store, or daemon state.
  holdDataFolder(dataDir);

  const modelsDir = join(dataDir, 'models');
  const searchPath = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
  const [credentials, modelsRegistry] = await Promise.all([
    createTrialCredentialStore(dataDir, options.keyBackend),
    loadModelsRegistry({ dataDir }),
  ]);

  const connectors = [createTrialXConnector(options.xApiBaseUrl), createWhatsAppConnector()];
  const connectorRegistry = createConnectorRegistry(connectors.map((c) => c.descriptor));
  const embedSpec = modelsRegistry.jobs.embed[0];
  const activeIndexVersion = embedSpec ? embedSpaceId(embedSpec) : undefined;
  const owed = collectOwedParts(modelsDir, modelsRegistry);

  let openedStore: Store | null = null;
  let activeLimits: Limits | null = null;
  let backgroundScope: ReadScope | null = null;
  let gateBundle: GateBundle | null = null;
  let supervisor: LocalRunnerSupervisor | null = null;

  const requireStore = (): Store => {
    if (!openedStore) throw new Error('Store is not open');
    return openedStore;
  };
  const requireLimits = (): Limits => {
    if (!activeLimits) throw new Error('Limits are not loaded');
    return activeLimits;
  };
  const requireScope = (): ReadScope => {
    if (!backgroundScope) throw new Error('Background ReadScope is not minted');
    return backgroundScope;
  };

  const deps: EngineDependencies = {
    async openStore(limits) {
      activeLimits = limits;
      const store = await openTrialStore(dataDir, { secretScreen: defaultSecretScreen, limits });
      openedStore = store;
      if (options.accounts && options.accounts.length > 0) {
        await seedTrialAccounts({
          store,
          credentials,
          registry: connectorRegistry,
          accounts: options.accounts,
        });
      }
      return store;
    },
    createModels(limits) {
      supervisor = new LocalRunnerSupervisor({ limits, modelsDir });
      return createModelRouter({
        registry: modelsRegistry,
        providers: createDefaultProviders({ local: { supervisor, limits } }),
        limits,
        spending: createStoreSpendLedger(requireStore, limits),
      });
    },
    credentials,
    connectorRegistry,
    gate: createTrialGateModule({
      getStore: requireStore,
      dataDir,
      dashboardBaseUrl: `http://${host}:${port}`,
      onBundle(bundle) {
        gateBundle = bundle;
      },
    }),
    createVerbs,
    queue: {
      createQueue: createTrialQueueFactory({ dataDir, searchPath }),
      deps: {
        extractors: [],
        sortStage: createMissingSortStage(),
        connectors,
        ...(activeIndexVersion !== undefined ? { activeIndexVersion } : {}),
      },
    },
    ingest: createLateIngestHandler(() => ({ store: requireStore(), limits: requireLimits() })),
    statusParts: createTrialStatusParts({
      getStore: requireStore,
      getScope: requireScope,
      getLimits: requireLimits,
      getNeedsYou: () => gateBundle?.listNeedsYou() ?? [],
    }),
    onBackgroundScope(scope) {
      backgroundScope = scope;
    },
  };

  const daemon = await startEngineDaemon({
    dataDir,
    homeDir,
    host,
    port,
    holdDataFolder,
    deps,
    installSignalHandlers: options.installSignalHandlers ?? true,
  });

  return {
    ...daemon,
    owed,
    async stop() {
      try {
        await daemon.stop();
      } finally {
        await supervisor?.stopAll();
      }
    },
  };
}

const isMain =
  typeof process !== 'undefined' &&
  Boolean(process.argv[1]) &&
  resolve(process.argv[1]!) === resolve(new URL(import.meta.url).pathname);

if (isMain) {
  await startEngine();
}
