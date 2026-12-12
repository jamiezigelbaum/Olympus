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
import {
  DEFAULT_CONSENT_PORT,
  createRelayBridge,
  startRelayConsentServer,
  type RelayConsentServer,
} from './index.ts';

function parseConsentPort(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return DEFAULT_CONSENT_PORT;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'off' || trimmed === '0' || trimmed === 'false') return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 65_535 ? parsed : DEFAULT_CONSENT_PORT; // number-ok: TCP port range
}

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
    onStateChange: (next, detail) => {
      console.log(
        `[olympus-relay-bridge] state=${next}${detail ? ` detail=${detail}` : ''} install=${bridge.identity.installId}`,
      );
    },
  });
  const consentPort = parseConsentPort(process.env.OLYMPUS_RELAY_CONSENT_PORT);
  let consentServer: RelayConsentServer | null = null;
  if (consentPort !== null) {
    consentServer = await startRelayConsentServer({
      oauth: bridge.oauth,
      relayUrl,
      tunnel: bridge.tunnel,
      port: consentPort,
    });
  }
  bridge.tunnel.start();
  console.log(
    `[olympus-relay-bridge] install=${bridge.identity.installId} relay=${relayUrl} engine=${baseUrl}${
      consentServer ? ` consent=http://${consentServer.host}:${consentServer.port}` : ''
    }`,
  );
  const stop = () => {
    bridge.tunnel.stop();
    void (consentServer ? consentServer.close() : Promise.resolve()).finally(() => {
      process.exit(0);
    });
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
