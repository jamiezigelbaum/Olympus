// Engine startup dependency contract using L0's frozen meeting places
// (Plan 3.3, 11.8, freeze review C/D/F, Amendments 2, 8, 11, 43, 44).

import type {
  ConnectorContext,
  ConnectorRegistryView,
  CreateQueue,
  CreateVerbs,
  CredentialStore,
  Extractor,
  Limits,
  ModelRouter,
  Queue,
  QueueDeps,
  ReadScope,
  SortStage,
  Store,
  Verbs,
  VerbsDeps,
} from '@olympus/memory-core';
import type {
  Gate,
  GateModule,
  IngestHandler,
  ManageExecutor,
  PolicyReader,
  SignInDoor,
  StatusParts,
} from '../contracts.ts';

export interface UnsandboxedShellObservation {
  readonly detected: boolean;
  readonly detail: string;
}

/** Structural contract for the single-writer OS folder hold (`@olympus/lifecycle` `holdDataFolder`). */
export interface EngineDataFolderHold {
  readonly dataDir: string;
  readonly canonicalDir: string;
  readonly lockPath: string;
}

export type HoldDataFolder = (dataDir: string) => EngineDataFolderHold;

/** ConnectorContext guaranteed to carry the engine's merged Limits (Amendment 8). */
export type EngineConnectorContext = ConnectorContext & { readonly limits: Limits };

/** Input fields for building a connector context with the engine's merged Limits attached. */
export type EngineConnectorContextInput = Omit<ConnectorContext, 'limits'>;

/** Inputs handed to the credentials factory after limits load (Amendment 43). */
export interface EngineCredentialsDeps {
  readonly dataDir: string;
  readonly limits: Limits;
}

/** Made parts handed to `createModels` alongside the merged limits (Amendment 43). */
export interface EngineModelsContext {
  readonly dataDir: string;
  readonly store: Store;
  readonly credentials: CredentialStore;
  readonly limits: Limits;
  readonly nowMs: () => number;
}

/** Made parts handed to the queue's extractors factory (Amendment 43). */
export interface EngineExtractorsDeps {
  readonly dataDir: string;
  readonly limits: Limits;
  readonly store: Store;
  readonly models: ModelRouter;
  readonly credentials: CredentialStore;
  readonly elevatedScope: ReadScope;
  readonly nowMs: () => number;
}

/** Made parts handed to `createSortStage` before the queue starts (Amendment 43). */
export interface EngineSortStageDeps extends EngineExtractorsDeps {
  readonly policy: PolicyReader;
}

/** Extra queue deps forwarded to L0's `CreateQueue`, with extractors and sortStage built in startup order. */
export type EngineQueueExtraDeps = Omit<
  QueueDeps,
  | 'store'
  | 'models'
  | 'extractors'
  | 'sortStage'
  | 'connectorRegistry'
  | 'credentialStore'
  | 'limits'
  | 'elevatedScope'
  | 'nowMs'
> & {
  readonly extractors: (
    deps: EngineExtractorsDeps,
  ) => readonly Extractor[] | Promise<readonly Extractor[]>;
};

export interface EngineQueueConfig {
  readonly createQueue: CreateQueue;
  readonly deps: EngineQueueExtraDeps;
}

/** Optional extra `VerbsDeps` fields beyond the engine-composed core dependencies. */
export type EngineVerbsOptions = Omit<
  VerbsDeps,
  'store' | 'models' | 'limits' | 'connectorRegistry' | 'freshness' | 'nowMs'
>;

/** Made parts handed to step 10 (`createExecutors` and `SignInDoor`, Amendments 43 & 44). */
export interface EngineExecutorsDeps {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly dashboardBaseUrl: string;
  readonly limits: Limits;
  readonly credentials: CredentialStore;
  readonly store: Store;
  readonly models: ModelRouter;
  readonly elevatedScope: ReadScope;
  readonly connectorRegistry: ConnectorRegistryView;
  readonly queue: Queue;
  readonly verbs: Verbs;
  readonly policy: PolicyReader;
  readonly nowMs: () => number;
}

/** Step 10 output carrying external management executors and the required `SignInDoor` (Amendments 43 & 44). */
export interface EngineExecutorsResult {
  readonly executors: readonly ManageExecutor[];
  readonly signInDoor: SignInDoor;
}

export type EngineCreateExecutors = (
  deps: EngineExecutorsDeps,
) => EngineExecutorsResult | Promise<EngineExecutorsResult>;

/** Made parts handed to post-gate factories (`ingest` and `statusParts`, Amendment 43). */
export interface EnginePostGateDeps extends EngineExecutorsDeps {
  readonly gate: Gate;
}

/**
 * Required engine dependencies (Wall 3, Amendments 11, 43, 44).
 * Every part that needs limits or earlier parts is handed in as a factory called once in order.
 */
export interface EngineDependencies {
  readonly credentials: (deps: EngineCredentialsDeps) => CredentialStore | Promise<CredentialStore>;
  readonly openStore: (limits: Limits) => Promise<Store>;
  readonly createModels: (
    limits: Limits,
    ctx: EngineModelsContext,
  ) => ModelRouter | Promise<ModelRouter>;
  readonly connectorRegistry: ConnectorRegistryView;
  readonly gate: GateModule;
  readonly createSortStage: (deps: EngineSortStageDeps) => SortStage | Promise<SortStage>;
  readonly queue: EngineQueueConfig;
  readonly createVerbs: CreateVerbs;
  readonly verbsOptions?: EngineVerbsOptions;
  readonly createExecutors: EngineCreateExecutors;
  readonly ingest: (deps: EnginePostGateDeps) => IngestHandler | Promise<IngestHandler>;
  readonly statusParts: (deps: EnginePostGateDeps) => StatusParts | Promise<StatusParts>;
  readonly onBackgroundScope?: (scope: ReadScope) => void;
  readonly inspectUnsandboxedShell?: () => Promise<UnsandboxedShellObservation>;
}
