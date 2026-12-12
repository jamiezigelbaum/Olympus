// Standalone entry point for @olympus/relay-bridge (M5, R30, R38).
// Talks to the local Olympus 2.0 engine over /v1 only and dials connect-relay over WebSocket.

import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLimitsFromDataDir } from '@olympus/memory-core';
import {
  createEngineSurfaceClient,
  readInstallFacts,
  resolveSurfaceInstall,
} from '@olympus/olympus/mcp-client';
import { createRelayBridge } from './index.ts';

export async function startRelayBridgeFromEnv(): Promise<void> {
  const facts = readInstallFacts(process.platform, homedir(), process.env);
  const resolved = resolveSurfaceInstall({}, facts);
  const baseUrl = `http://${resolved.host}:${resolved.port}`;
  const relayUrl = process.env.OLYMPUS_RELAY_URL?.trim() || 'https://mcp.olympusplugin.ai';
  const limitsRes = await loadLimitsFromDataDir(resolved.dataDir);
  const client = createEngineSurfaceClient({
    surfaceKind: 'relay',
    dataDir: resolved.dataDir,
    baseUrl,
  });
  const bridge = createRelayBridge({
    dataDir: resolved.dataDir,
    relayUrl,
    client,
    limits: limitsRes.values,
  });
  bridge.tunnel.start();
  console.log(
    `[olympus-relay-bridge] install=${bridge.identity.installId} relay=${relayUrl} engine=${baseUrl}`,
  );
  const stop = () => {
    bridge.tunnel.stop();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (
  typeof process !== 'undefined' &&
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
) {
  await startRelayBridgeFromEnv();
}
