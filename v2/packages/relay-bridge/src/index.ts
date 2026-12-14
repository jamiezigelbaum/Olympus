// @olympus/relay-bridge public surface (M5, Plan §4.1, R30, R38).

import type { Limits } from '@olympus/memory-core';
import type { EngineSurfaceClient } from '@olympus/olympus/mcp-client';
import type { OlympusToolDefinition } from '@olympus/olympus/tools';
import {
  createRemoteMcpHandler,
  type RelayHttpRequest,
  type RelayHttpResponse,
} from './mcp-handler.ts';
import { createRelayOAuthStore, type RelayOAuthStore } from './oauth.ts';
import { loadOrCreateInstallIdentity, type RelayInstallIdentity } from './protocol.ts';
import { createRelayTunnelClient, type RelaySocketLike, type RelayTunnelClient } from './tunnel.ts';

export * from './protocol.ts';
export * from './oauth.ts';
export * from './mcp-handler.ts';
export * from './tunnel.ts';
export * from './consent-server.ts';

export interface CreateRelayBridgeOptions {
  readonly dataDir: string;
  readonly relayUrl: string;
  readonly client: EngineSurfaceClient;
  readonly limits: Limits;
  readonly tools?: readonly OlympusToolDefinition[];
  readonly serverVersion?: string;
  readonly createSocket?: (url: string) => RelaySocketLike;
  readonly pingIntervalMs?: number;
  readonly onStateChange?: (
    state: import('./tunnel.ts').RelayBridgeState,
    detail?: string | null,
  ) => void;
  readonly nowMs?: () => number;
}

export interface RelayBridge {
  readonly identity: RelayInstallIdentity;
  readonly oauth: RelayOAuthStore;
  readonly tunnel: RelayTunnelClient;
  handleRequest(req: RelayHttpRequest): Promise<RelayHttpResponse>;
}

export function createRelayBridge(options: CreateRelayBridgeOptions): RelayBridge {
  const identity = loadOrCreateInstallIdentity(options.dataDir);
  const oauth = createRelayOAuthStore({
    dataDir: options.dataDir,
    installId: identity.installId,
    nowMs: options.nowMs,
  });
  let tunnel!: RelayTunnelClient;
  const handleRequest = createRemoteMcpHandler({
    client: options.client,
    oauth,
    tools: options.tools,
    serverVersion: options.serverVersion,
    onTokensChanged: () => tunnel.sendSurfaces(),
  });
  tunnel = createRelayTunnelClient({
    relayUrl: options.relayUrl,
    identity,
    oauth,
    limits: options.limits,
    handleRequest: (req) => handleRequest(req),
    createSocket: options.createSocket,
    pingIntervalMs: options.pingIntervalMs,
    onStateChange: options.onStateChange,
  });
  return { identity, oauth, tunnel, handleRequest };
}
