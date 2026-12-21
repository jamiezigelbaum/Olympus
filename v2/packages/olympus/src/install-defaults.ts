/**
 * Where an install lives and how it is reached (L0 Amendment 22).
 * Only an entry point reads the environment, the home folder and the platform, once, and hands
 * `resolveInstall`'s answer down. Everything here is pure.
 */
import { isAbsolute, join } from 'node:path';

export const ENGINE_DEFAULT_HOST = '127.0.0.1';
export const ENGINE_DEFAULT_PORT = 41900; // number-ok: the engine's default port, Amendment 22
export const ENV_DATA_DIR = 'OLYMPUS_DATA_DIR';
export const ENV_PORT = 'OLYMPUS_PORT';
export const ENV_DASHBOARD_BASE_URL = 'OLYMPUS_DASHBOARD_BASE_URL';
export const ENV_TOKEN = 'OLYMPUS_TOKEN';
export const ENV_TOKEN_FILE = 'OLYMPUS_TOKEN_FILE';

const PORT_MAX = 65535; // number-ok: the largest TCP port

export interface InstallFacts {
  readonly platform: 'darwin' | 'linux';
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

function defaultDataDir(facts: InstallFacts): string {
  if (facts.platform === 'darwin') {
    return join(facts.home, 'Library', 'Application Support', 'Olympus2');
  }
  const dataHome = facts.env.XDG_DATA_HOME || join(facts.home, '.local', 'share');
  return join(dataHome, 'olympus2');
}

function checkPort(port: number, from: string): number {
  if (!Number.isInteger(port) || port < 1 || port > PORT_MAX) {
    throw new Error(`${from}: port must be a whole number from 1 to ${PORT_MAX}`);
  }
  return port;
}

/** Pure. An explicit value wins, then the environment, then the default. */
export function resolveInstall(
  explicit: { readonly dataDir?: string; readonly port?: number },
  facts: InstallFacts,
): { readonly dataDir: string; readonly host: string; readonly port: number } {
  const envDir = facts.env[ENV_DATA_DIR];
  const dataDir = explicit.dataDir ?? (envDir === undefined ? defaultDataDir(facts) : envDir);
  if (!isAbsolute(dataDir)) throw new Error(`data folder must be an absolute path: ${dataDir}`);
  const envPort = facts.env[ENV_PORT];
  const port =
    explicit.port !== undefined
      ? checkPort(explicit.port, 'port')
      : envPort === undefined
        ? ENGINE_DEFAULT_PORT
        : checkPort(/^\d+$/.test(envPort) ? Number(envPort) : Number.NaN, ENV_PORT);
  return { dataDir, host: ENGINE_DEFAULT_HOST, port };
}

/** The token file a surface reads to reach the engine. A surface name is lower-case letters, digits and dashes. */
export function surfaceTokenPath(dataDir: string, surface: string): string {
  if (!/^[a-z][a-z0-9-]*$/.test(surface)) throw new Error(`bad surface name: ${surface}`);
  return join(dataDir, 'tokens', `${surface}.token`);
}
