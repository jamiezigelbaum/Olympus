// Types for source connection, disconnection, and sync-now operations (Lane L16, Amendments 43, 44).

import type {
  Connector,
  ConnectorLocal,
  ConnectorRegistryView,
  CredentialStore,
  Limits,
  Queue,
  SourceLocalSpec,
  Store,
} from '@olympus/memory-core';
import type { ManageExecutor, SignInDoor } from '../contracts.ts';

export type LocalHandleFactory = (
  accountId: string,
  spec: SourceLocalSpec,
  signal: AbortSignal,
) => ConnectorLocal;

export interface SourceOperationsDeps {
  readonly store: Store;
  readonly credentialStore: CredentialStore;
  readonly queue: Pick<Queue, 'requestFreshness'>;
  readonly limits: Limits;
  readonly connectorRegistry: ConnectorRegistryView;
  readonly connectors: readonly Connector[];
  readonly dataDir: string;
  readonly dashboardBaseUrl: string;
  readonly signInCallbackPath: string;
  readonly nowMs: () => number;
  readonly localForAccount?: LocalHandleFactory;
}

export interface SourceOperations {
  readonly executor: ManageExecutor;
  readonly signInDoor: SignInDoor;
}
