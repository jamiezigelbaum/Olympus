// Types for source connection, disconnection, and sync-now operations (Lane L16, Amendments 43, 44, 46).

import type {
  Connector,
  ConnectorRegistryView,
  CredentialStore,
  Limits,
  Queue,
  Store,
} from '@olympus/memory-core';
import type { ManageExecutor, SignInDoor } from '../contracts.ts';

export type AccountLock = <T>(accountId: string, fn: () => Promise<T>) => Promise<T>;

export interface SourceOperationsDeps {
  readonly store: Store;
  readonly credentialStore: CredentialStore;
  readonly queue: Pick<Queue, 'requestFreshness' | 'withConnector'>;
  readonly limits: Limits;
  readonly connectorRegistry: ConnectorRegistryView;
  readonly dashboardBaseUrl: string;
  readonly host?: string;
  readonly port?: number;
  readonly signInCallbackPath: string;
  readonly signInOpenPath: string;
  readonly nowMs: () => number;
  readonly connectors?: readonly Connector[];
}

export interface SourceOperations {
  readonly executor: ManageExecutor;
  readonly signInDoor: SignInDoor;
}
