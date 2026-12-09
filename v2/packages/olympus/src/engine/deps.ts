// Engine startup dependency contract using L0's frozen meeting places
// (Plan 3.3, 11.8, freeze review C/D/F, Amendments 2, 8, 11).

import type {
  ConnectorContext,
  ConnectorRegistryView,
  CreateQueue,
  CreateVerbs,
  CredentialStore,
  Limits,
  ModelRouter,
  QueueDeps,
  ReadScope,
  Store,
  VerbsDeps,
} from '@olympus/memory-core';
import type { GateModule, IngestHandler, StatusParts } from '../contracts.ts';

export interface UnsandboxedShellObservation {
  readonly detected: boolean;
  readonly detail: string;
}

/** Structural contract for the single-writer OS folder hold (`@olympus/lifecycle` `holdDataFolder`). */
export interface EngineDataFolderHold {
  readonly dataDir: string;
  readonly canonicalDir: string;
  readonly lockPath: string;
  readonly released: boolean;
  release(): void;
}

export type HoldDataFolder = (dataDir: string) => EngineDataFolderHold;

/** ConnectorContext guaranteed to carry the engine's merged Limits (Amendment 8). */
export type EngineConnectorContext = ConnectorContext & { readonly limits: Limits };

/** Input fields for building a connector context with the engine's merged Limits attached. */
export type EngineConnectorContextInput = Omit<ConnectorContext, 'limits'>;

/** Extra queue deps forwarded to L0's `CreateQueue`. */
export type EngineQueueExtraDeps = Omit<
  QueueDeps,
  | 'store'
  | 'models'
  | 'connectorRegistry'
  | 'credentialStore'
  | 'limits'
  | 'elevatedScope'
  | 'nowMs'
>;

export interface EngineQueueConfig {
  readonly createQueue: CreateQueue;
  readonly deps: EngineQueueExtraDeps;
}

/** Optional extra `VerbsDeps` fields beyond the engine-composed core dependencies. */
export type EngineVerbsOptions = Omit<
  VerbsDeps,
  'store' | 'models' | 'limits' | 'connectorRegistry' | 'freshness' | 'nowMs'
>;

/**
 * Required engine dependencies (Wall 3, Amendment 11).
 * No member whose absence alters privacy, durability, or background work is optional.
 */
export interface EngineDependencies {
  readonly openStore: (limits: Limits) => Promise<Store>;
  readonly createModels: (limits: Limits) => ModelRouter | Promise<ModelRouter>;
  readonly credentials: CredentialStore;
  readonly connectorRegistry: ConnectorRegistryView;
  readonly gate: GateModule;
  readonly createVerbs: CreateVerbs;
  readonly verbsOptions?: EngineVerbsOptions;
  readonly queue: EngineQueueConfig;
  readonly ingest: IngestHandler;
  readonly statusParts: StatusParts;
  readonly onBackgroundScope?: (scope: ReadScope) => void;
  readonly inspectUnsandboxedShell?: () => Promise<UnsandboxedShellObservation>;
}
