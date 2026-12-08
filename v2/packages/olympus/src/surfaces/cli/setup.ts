// Milestone 1 `olympus setup`: install L4 service file, provision engine-registered CLI token,
// start engine, verify bearer auth, and print dashboard URL (Plan 11.8, 11.11, R17, R27).
import { execFile } from 'node:child_process';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname } from 'node:path';
import { promisify } from 'node:util';
import {
  createEngineSurfaceClient,
  readSurfaceToken,
  resolveDataDir,
  resolveEnginePort,
  resolveSurfaceTokenPath,
} from '../mcp/client.ts';

const execFileAsync = promisify(execFile);
const TOKEN_FILE_MODE = 0o600; // number-ok: owner-only POSIX file mode

export interface CliSetupServiceSpec {
  readonly path: string;
  readonly content: string;
}

export interface CliSetupProvisioner {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  /** Returns L4's own OS service definition (launchd plist or systemd unit). */
  renderServiceFile(opts: {
    readonly platform: NodeJS.Platform;
    readonly homeDir: string;
    readonly dataDir: string;
    readonly port: number;
  }): Promise<CliSetupServiceSpec> | CliSetupServiceSpec;
  /** Mints and registers a CLI bearer token through L4's CredentialStore path. */
  issueCliToken(opts: {
    readonly dataDir: string;
    readonly label?: string;
  }): Promise<{ readonly token: string; readonly token_id?: string }>;
  /** Starts the installed engine service definition (defaults to launchctl / systemctl). */
  startEngine?(opts: {
    readonly platform: NodeJS.Platform;
    readonly servicePath: string;
    readonly dataDir: string;
    readonly port: number;
  }): Promise<void>;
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

export async function runCliSetup(options: {
  readonly dataDir?: string;
  readonly port?: number;
  readonly provisioner?: CliSetupProvisioner;
}): Promise<CliSetupResult> {
  const provisioner = options.provisioner;
  if (!provisioner) {
    throw new Error(
      'olympus setup requires an engine provisioner (L4 service-file renderer and ' +
        'credential-store token issuer)',
    );
  }

  const platform = provisioner.platform ?? process.platform;
  const homeDir = provisioner.homeDir ?? homedir();
  const dataDir = resolveDataDir(options.dataDir);
  const port = resolveEnginePort(options.port);

  const spec = await provisioner.renderServiceFile({ platform, homeDir, dataDir, port });
  await mkdir(dirname(spec.path), { recursive: true });
  await writeFile(spec.path, spec.content, 'utf8');

  const tokenPath = resolveSurfaceTokenPath(dataDir, 'cli');
  let tokenCreated = false;
  if (!(await readSurfaceToken(tokenPath))) {
    const issued = await provisioner.issueCliToken({ dataDir, label: 'Local CLI' });
    if (!issued.token.trim()) {
      throw new Error('Engine token issuer returned an empty CLI bearer token');
    }
    await mkdir(dirname(tokenPath), { recursive: true });
    await writeFile(tokenPath, `${issued.token.trim()}\n`, {
      encoding: 'utf8',
      mode: TOKEN_FILE_MODE,
    });
    await chmod(tokenPath, TOKEN_FILE_MODE);
    tokenCreated = true;
  }

  if (provisioner.startEngine) {
    await provisioner.startEngine({ platform, servicePath: spec.path, dataDir, port });
  } else if (platform === 'darwin') {
    await execFileAsync('launchctl', ['load', '-w', spec.path]);
  } else {
    await execFileAsync('systemctl', ['--user', 'enable', '--now', basename(spec.path)]);
  }

  // Verify reachability and that the engine authenticates the registered CLI bearer from disk.
  const verifyClient = createEngineSurfaceClient({ surfaceKind: 'cli', dataDir, port });
  const health = await verifyClient.health();
  let authenticated = false;
  if (health.reachable) {
    await verifyClient.status();
    authenticated = true;
  }

  return {
    data_dir: dataDir,
    port,
    service_path: spec.path,
    token_path: tokenPath,
    token_created: tokenCreated,
    engine_reachable: health.reachable,
    authenticated,
    dashboard_url: `http://localhost:${port}`,
  };
}
