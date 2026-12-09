// Milestone 1 `olympus setup`: install engine service, start and wait for engine,
// issue CLI token, verify bearer auth, and print dashboard URL (Plan 11.8, 11.11, R17, R27).
import { execFile } from 'node:child_process';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname } from 'node:path';
import { promisify } from 'node:util';
import {
  EngineUnavailableError,
  createEngineSurfaceClient,
  readSurfaceToken,
  resolveDataDir,
  resolveEnginePort,
  resolveSurfaceTokenPath,
} from '../mcp/client.ts';

const execFileAsync = promisify(execFile);
const TOKEN_FILE_MODE = 0o600; // number-ok: owner-only POSIX file mode

export const SETUP_NO_INSTALLER_MESSAGE =
  'olympus setup needs the engine installer, which arrives when the parts are put together; ' +
  'nothing was changed.';

/** Wired by L15's composition root once the build includes an engine installer. */
export const DEFAULT_SETUP_PROVISIONER: CliSetupProvisioner | undefined = undefined;

export interface CliSetupServiceSpec {
  readonly path: string;
  readonly content: string;
}

export interface CliSetupProvisioner {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  /** Returns the OS service definition (launchd plist or systemd unit). */
  renderServiceFile(opts: {
    readonly platform: NodeJS.Platform;
    readonly homeDir: string;
    readonly dataDir: string;
    readonly port: number;
  }): Promise<CliSetupServiceSpec> | CliSetupServiceSpec;
  /** Starts the installed engine service and waits until it answers (defaults to launchctl / systemctl). */
  startEngine?(opts: {
    readonly platform: NodeJS.Platform;
    readonly servicePath: string;
    readonly dataDir: string;
    readonly port: number;
  }): Promise<void>;
  /** Mints and registers a CLI bearer token through the engine's CredentialStore path. */
  issueCliToken(opts: {
    readonly dataDir: string;
    readonly label?: string;
  }): Promise<{ readonly token: string; readonly token_id?: string }>;
  /** Returns the dashboard URL (defaults to http://localhost:<port>). */
  dashboardUrl?(opts: {
    readonly dataDir: string;
    readonly port: number;
  }): Promise<string> | string;
}

export interface CliSetupResult {
  readonly data_dir: string;
  readonly port: number;
  readonly service_path: string;
  readonly token_path: string;
  readonly token_created: boolean;
  readonly engine_reachable: boolean;
  readonly authenticated: boolean;
  readonly dashboard_url: string;
}

async function readFileIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

export async function runCliSetup(options: {
  readonly dataDir?: string;
  readonly port?: number;
  readonly provisioner?: CliSetupProvisioner;
}): Promise<CliSetupResult> {
  const provisioner = options.provisioner;
  if (!provisioner) {
    throw new Error(SETUP_NO_INSTALLER_MESSAGE);
  }

  const platform = provisioner.platform ?? process.platform;
  const homeDir = provisioner.homeDir ?? homedir();
  const dataDir = resolveDataDir(options.dataDir);
  const port = resolveEnginePort(options.port);

  // 1. Install the engine service file (no-op if identical on a repeat run).
  const spec = await provisioner.renderServiceFile({ platform, homeDir, dataDir, port });
  if ((await readFileIfPresent(spec.path)) !== spec.content) {
    await mkdir(dirname(spec.path), { recursive: true });
    await writeFile(spec.path, spec.content, 'utf8');
  }

  // 2. Start the engine service and verify it answers before issuing a token.
  if (provisioner.startEngine) {
    await provisioner.startEngine({ platform, servicePath: spec.path, dataDir, port });
  } else if (platform === 'darwin') {
    await execFileAsync('launchctl', ['load', '-w', spec.path]);
  } else {
    await execFileAsync('systemctl', ['--user', 'enable', '--now', basename(spec.path)]);
  }

  const verifyClient = createEngineSurfaceClient({ surfaceKind: 'cli', dataDir, port });
  const health = await verifyClient.health();
  if (!health.reachable) {
    throw new EngineUnavailableError();
  }

  // 3. Issue and store the CLI bearer token if not already present, then verify auth.
  const tokenPath = resolveSurfaceTokenPath(dataDir, 'cli');
  let tokenCreated = false;
  if (!(await readSurfaceToken(tokenPath))) {
    const issued = await provisioner.issueCliToken({ dataDir, label: 'Local CLI' });
    const trimmed = issued.token.trim();
    if (!trimmed) {
      throw new Error('Engine token issuer returned an empty CLI bearer token');
    }
    await mkdir(dirname(tokenPath), { recursive: true });
    await writeFile(tokenPath, `${trimmed}\n`, {
      encoding: 'utf8',
      mode: TOKEN_FILE_MODE,
    });
    await chmod(tokenPath, TOKEN_FILE_MODE);
    tokenCreated = true;
  }

  try {
    await verifyClient.status();
  } catch (err) {
    if (tokenCreated) {
      await rm(tokenPath, { force: true });
    }
    throw err;
  }

  // 4. Report dashboard address.
  const dashboardUrl = provisioner.dashboardUrl
    ? await provisioner.dashboardUrl({ dataDir, port })
    : `http://localhost:${port}`;

  return {
    data_dir: dataDir,
    port,
    service_path: spec.path,
    token_path: tokenPath,
    token_created: tokenCreated,
    engine_reachable: true,
    authenticated: true,
    dashboard_url: dashboardUrl,
  };
}
