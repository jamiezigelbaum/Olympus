import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ConnectorHttpRequest,
  ConnectorHttpResponse,
  CustomSessionStore,
} from '@olympus/memory-core';

const bridgeDir = fileURLToPath(new URL('../../../../tools/whatsapp-bridge/', import.meta.url));

export async function buildBridgeFixture(dir: string): Promise<string> {
  const overlay = join(dir, 'overlay.json');
  const binary = join(dir, 'bridge-fixture');
  const fixture = fileURLToPath(new URL('./bridge-fixture.go', import.meta.url));
  // Compile the fixture in package main without writing into the bridge's source tree.
  await writeFile(
    overlay,
    JSON.stringify({ Replace: { [join(bridgeDir, 'connector_fixture_test.go')]: fixture } }),
  );
  execFileSync('go', ['test', '-overlay', overlay, '-c', '-o', binary, '.'], { cwd: bridgeDir });
  return binary;
}

export function runBridgeFixture(
  binary: string,
  stateDir: string,
  mode: string,
  archiveStream?: string,
): string {
  return execFileSync(binary, ['-test.v', '-test.run=^TestConnectorFixture$'], {
    encoding: 'utf8',
    env: {
      OLYMPUS_WHATSAPP_STATE_DIR: stateDir,
      L7_BRIDGE_FIXTURE: mode,
      L7_ARCHIVE_STREAM: archiveStream ?? '',
    },
  });
}

// Use Bun's file transport as-is, including its response to a directory URL.
export async function fetchThroughContext(
  req: ConnectorHttpRequest,
): Promise<ConnectorHttpResponse> {
  try {
    const response = await fetch(req.url, { method: req.method, signal: req.signal });
    const bodyBytes = new Uint8Array(await response.arrayBuffer());
    return {
      outcome: 'ok',
      status: response.status,
      headers: Object.fromEntries(response.headers.entries()),
      bodyText: new TextDecoder().decode(bodyBytes),
      bodyBytes,
    };
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    return missing
      ? { outcome: 'item_bad', status: 404, message: String(error) }
      : { outcome: 'transient', status: null, message: String(error) };
  }
}

// A per-account store over a disposable JSON file for synthetic keys only.
export async function fileSession(
  dir: string,
  initial: Readonly<Record<string, string>> = {},
): Promise<CustomSessionStore> {
  const path = join(dir, 'connector-session.json');
  const save = (values: Record<string, string>) => writeFile(path, JSON.stringify(values));
  const read = async () => JSON.parse(await readFile(path, 'utf8')) as Record<string, string>;
  await save(initial);
  return {
    async get(key) {
      return (await read())[key] ?? null;
    },
    async set(key, value) {
      await save({ ...(await read()), [key]: value });
    },
    async delete(key) {
      const values = await read();
      if (!Object.hasOwn(values, key)) return false;
      delete values[key];
      await save(values);
      return true;
    },
    async keys() {
      return Object.keys(await read());
    },
  };
}
