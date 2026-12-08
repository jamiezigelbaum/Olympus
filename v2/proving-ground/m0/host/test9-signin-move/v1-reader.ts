/**
 * Read-only reader of v1 stored sign-in forms for M0 Test 9.
 *
 * Derived from v1 at `v1-archive` (`src/core/secret-store.ts`,
 * `src/core/olympus-layout.ts`, `src/workers/credential-broker/connected-handles.ts`,
 * `src/workers/credential-broker/index.ts`, `src/core/publisher-oauth-client.ts`).
 *
 * Strictly read-only: never creates keys, never writes v1 files, never runs v1
 * store migrations, and never prints or logs secret values.
 */

import { createDecipheriv, scryptSync } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { SigninCode, SigninProvenance } from './schema.ts';

// Public OAuth client identifiers shipped in v1 `src/core/publisher-oauth-client.ts`.
export const V1_GOOGLE_PUBLISHER_WEB_CLIENT_ID =
  '1027907846009-a9cbup55bplsuu2ibk4rasfl6auerdh4.apps.googleusercontent.com';
export const V1_GOOGLE_DESKTOP_CLIENT_ID =
  '1027907846009-bsl76vuivvlt8hk4d073emj825tei5kd.apps.googleusercontent.com';
export const V1_GOOGLE_DESKTOP_CLIENT_SECRET = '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';
export const V1_GOOGLE_PUBLISHER_EXCHANGE_REFRESH_URL =
  'https://auth.olympusplugin.ai/exchange/google/refresh';

export interface V1Locations {
  configDir: string;
  dataDir: string;
  captureDir: string;
  stateDir: string;
  secretsEncPath: string;
  secretsKeyPath: string;
  secretBackendPath: string;
  handlesPath: string;
  brokerStatePath: string;
  workerEnvPath: string;
}

export interface V1ConnectedHandle {
  handle: string;
  provider: string;
  sessionKind?: string;
  scopes?: string[];
  tokenSecretRefs?: string[];
  oauth2Refresh?: {
    tokenUrl: string;
    clientIdSecretRef: string;
    clientSecretSecretRef?: string;
    refreshTokenSecretRef: string;
    scopes?: string[];
    exchangeVia?: 'publisher_endpoint';
  };
  backendState?: Record<string, unknown>;
  connectedAt?: string;
}

export interface V1BrokerOAuthState {
  refreshToken?: string;
  status?: string;
}

export interface V1SecretReadResult {
  ok: boolean;
  code: SigninCode;
  kdf: 'local-random-key' | 'scrypt' | 'absent' | 'unknown';
  secrets: Record<string, string>;
}

export function resolveV1Locations(options: {
  configDir?: string;
  dataDir?: string;
  captureDir?: string;
  stateDir?: string;
  env?: Record<string, string | undefined>;
} = {}): V1Locations {
  const env = options.env ?? process.env;
  const home = env.HOME?.trim() || homedir();
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, '.config');
  const xdgData = env.XDG_DATA_HOME?.trim() || join(home, '.local', 'share');
  const xdgState = env.XDG_STATE_HOME?.trim() || join(home, '.local', 'state');

  const configDir = options.configDir?.trim() || join(xdgConfig, 'olympus');
  const dataDir = options.dataDir?.trim() || join(xdgData, 'openclaw', 'olympus');
  const captureDir = options.captureDir?.trim() || join(xdgData, 'olympus');
  const stateDir = options.stateDir?.trim() || join(xdgState, 'olympus');

  return {
    configDir,
    dataDir,
    captureDir,
    stateDir,
    secretsEncPath: join(configDir, 'secrets.enc'),
    secretsKeyPath: join(configDir, 'secrets.key'),
    secretBackendPath: join(configDir, 'secret-backend.json'),
    handlesPath: join(configDir, 'handles.json'),
    brokerStatePath: join(dataDir, 'credential-broker-state.json'),
    workerEnvPath: join(configDir, 'worker.env'),
  };
}

export function readV1SecretsFileReadOnly(
  loc: V1Locations,
  passphrase?: string,
): V1SecretReadResult {
  if (!existsSync(loc.secretsEncPath)) {
    return { ok: false, code: 'missing_secret_store', kdf: 'absent', secrets: {} };
  }
  let encrypted: {
    version?: number;
    algorithm?: string;
    kdf?: string;
    salt?: string;
    iv?: string;
    tag?: string;
    ciphertext?: string;
  };
  try {
    encrypted = JSON.parse(readFileSync(loc.secretsEncPath, 'utf8'));
  } catch {
    return { ok: false, code: 'secret_store_corrupt', kdf: 'unknown', secrets: {} };
  }
  if (encrypted.version !== 1 || encrypted.algorithm !== 'aes-256-gcm') {
    return { ok: false, code: 'secret_store_corrupt', kdf: 'unknown', secrets: {} };
  }
  const kdf = encrypted.kdf === 'scrypt'
    ? 'scrypt'
    : encrypted.kdf === 'local-random-key'
      ? 'local-random-key'
      : 'unknown';
  if (kdf === 'unknown' || !encrypted.iv || !encrypted.tag || !encrypted.ciphertext) {
    return { ok: false, code: 'secret_store_corrupt', kdf, secrets: {} };
  }

  let key: Buffer;
  if (kdf === 'scrypt') {
    const pass = passphrase?.trim() || process.env.OLYMPUS_SECRET_STORE_PASSPHRASE?.trim();
    if (!pass) return { ok: false, code: 'secret_store_locked', kdf, secrets: {} };
    if (!encrypted.salt) return { ok: false, code: 'secret_store_corrupt', kdf, secrets: {} };
    key = scryptSync(pass, Buffer.from(encrypted.salt, 'base64'), 32);
  } else {
    if (!existsSync(loc.secretsKeyPath)) {
      return { ok: false, code: 'missing_secret_store', kdf, secrets: {} };
    }
    key = Buffer.from(readFileSync(loc.secretsKeyPath, 'utf8').trim(), 'base64');
    if (key.length !== 32) {
      return { ok: false, code: 'secret_store_corrupt', kdf, secrets: {} };
    }
  }

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(encrypted.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(encrypted.tag, 'base64'));
    const clear = Buffer.concat([
      decipher.update(Buffer.from(encrypted.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const parsed = JSON.parse(clear) as { version?: number; secrets?: Record<string, string> };
    if (parsed.version !== 1 || !parsed.secrets || typeof parsed.secrets !== 'object') {
      return { ok: false, code: 'secret_store_corrupt', kdf, secrets: {} };
    }
    return { ok: true, code: 'ok', kdf, secrets: parsed.secrets };
  } catch {
    return { ok: false, code: 'secret_store_corrupt', kdf, secrets: {} };
  } finally {
    key.fill(0);
  }
}

export function readV1HandlesReadOnly(loc: V1Locations): V1ConnectedHandle[] {
  if (!existsSync(loc.handlesPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(loc.handlesPath, 'utf8')) as {
      version?: number;
      handles?: unknown[];
    };
    if (parsed.version !== 1 || !Array.isArray(parsed.handles)) return [];
    return parsed.handles.filter(
      (h): h is V1ConnectedHandle =>
        Boolean(h) && typeof h === 'object' && typeof (h as Record<string, unknown>).handle === 'string',
    );
  } catch {
    return [];
  }
}

export function readV1BrokerStateReadOnly(loc: V1Locations): Record<string, V1BrokerOAuthState> {
  if (!existsSync(loc.brokerStatePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(loc.brokerStatePath, 'utf8')) as {
      version?: number;
      handles?: Record<string, V1BrokerOAuthState>;
    };
    if (parsed.version !== 1 || !parsed.handles || typeof parsed.handles !== 'object') return {};
    return parsed.handles;
  } catch {
    return {};
  }
}

export function readV1WorkerEnvReadOnly(loc: V1Locations): Record<string, string> {
  if (!existsSync(loc.workerEnvPath)) return {};
  const out: Record<string, string> = {};
  const lines = readFileSync(loc.workerEnvPath, 'utf8').split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key) out[key] = val;
  }
  return out;
}

export function resolveSecretRef(
  ref: string | undefined,
  secrets: Record<string, string>,
  workerEnv: Record<string, string>,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (!ref) return undefined;
  const trimmed = ref.trim();
  if (trimmed.startsWith('store:')) {
    const key = trimmed.slice('store:'.length).trim();
    return secrets[key]?.trim() || undefined;
  }
  if (trimmed.startsWith('env:')) {
    const key = trimmed.slice('env:'.length).trim();
    return env[key]?.trim() || workerEnv[key]?.trim() || undefined;
  }
  return undefined;
}

function findAccountSlotFile(dataDir: string, sourceId: string, relSegments: string[]): string | undefined {
  const sourceDir = join(dataDir, 'sources', sourceId);
  if (!existsSync(sourceDir)) return undefined;
  let entries: string[];
  try {
    entries = readdirSync(sourceDir).sort();
  } catch {
    return undefined;
  }
  for (const slot of entries) {
    const candidate = join(sourceDir, slot, ...relSegments);
    if (existsSync(candidate)) {
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

export function locateV1TelegramSession(loc: V1Locations, overridePath?: string): {
  path: string | undefined;
  layout: 'override' | 'folder' | 'legacy' | 'absent';
} {
  if (overridePath?.trim()) {
    const p = overridePath.endsWith('.session') ? overridePath : `${overridePath}.session`;
    return existsSync(p) ? { path: p, layout: 'override' } : { path: undefined, layout: 'absent' };
  }
  const folderPath = findAccountSlotFile(loc.dataDir, 'telegram.messages', ['session', 'telegram.session']);
  if (folderPath) return { path: folderPath, layout: 'folder' };
  const legacyPath = join(loc.captureDir, 'telegram', 'telegram.personal.session');
  if (existsSync(legacyPath)) return { path: legacyPath, layout: 'legacy' };
  return { path: undefined, layout: 'absent' };
}

export function locateV1WhatsAppSession(loc: V1Locations, overridePath?: string): {
  path: string | undefined;
  layout: 'override' | 'folder' | 'legacy' | 'absent';
} {
  if (overridePath?.trim()) {
    const p = overridePath.endsWith('session.db') ? overridePath : join(overridePath, 'session.db');
    return existsSync(p) ? { path: p, layout: 'override' } : { path: undefined, layout: 'absent' };
  }
  const folderPath = findAccountSlotFile(loc.dataDir, 'whatsapp.personal.messages', ['raw', 'whatsapp', 'session.db']);
  if (folderPath) return { path: folderPath, layout: 'folder' };
  const legacyPath = join(loc.captureDir, 'whatsapp-live', 'session.db');
  if (existsSync(legacyPath)) return { path: legacyPath, layout: 'legacy' };
  return { path: undefined, layout: 'absent' };
}

export function classifyGoogleProvenance(
  handle: V1ConnectedHandle,
  clientId: string | undefined,
  clientIdSource: string | undefined,
): SigninProvenance {
  if (handle.sessionKind === 'service_account_jwt') return 'service_account';
  if (handle.oauth2Refresh?.exchangeVia === 'publisher_endpoint') return 'publisher_web';
  if (clientId && clientId === V1_GOOGLE_PUBLISHER_WEB_CLIENT_ID) return 'publisher_web';
  if (clientId && clientId === V1_GOOGLE_DESKTOP_CLIENT_ID) return 'publisher_desktop';
  if (clientIdSource === 'publisher') return 'publisher_desktop';
  if (clientIdSource === 'byo' || clientId) return 'byo';
  return 'unknown';
}

export function parseCommonCliArgs(argv: string[]): {
  configDir?: string;
  dataDir?: string;
  captureDir?: string;
  stateDir?: string;
  v2Dir: string;
  outPath?: string;
  checkV1After: boolean;
  extra: Record<string, string>;
} {
  let configDir: string | undefined;
  let dataDir: string | undefined;
  let captureDir: string | undefined;
  let stateDir: string | undefined;
  let v2Dir = '/tmp/olympus-m0-test9-v2';
  let outPath: string | undefined;
  let checkV1After = true;
  const extra: Record<string, string> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i] ?? '';
    if (flag === '--v1-config-dir') configDir = argv[++i];
    else if (flag === '--v1-data-dir') dataDir = argv[++i];
    else if (flag === '--v1-capture-dir') captureDir = argv[++i];
    else if (flag === '--v1-state-dir') stateDir = argv[++i];
    else if (flag === '--v2-dir') v2Dir = argv[++i] ?? v2Dir;
    else if (flag === '--out') outPath = argv[++i];
    else if (flag === '--no-check-v1-after') checkV1After = false;
    else if (flag.startsWith('--')) extra[flag.slice(2)] = argv[++i] ?? '';
  }

  return {
    ...(configDir ? { configDir } : {}),
    ...(dataDir ? { dataDir } : {}),
    ...(captureDir ? { captureDir } : {}),
    ...(stateDir ? { stateDir } : {}),
    v2Dir,
    ...(outPath ? { outPath } : {}),
    checkV1After,
    extra,
  };
}
