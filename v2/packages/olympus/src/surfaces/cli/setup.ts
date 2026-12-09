// Milestone 1 `olympus setup`: install engine service, start and wait for engine,
// issue CLI token, verify bearer auth, and print dashboard URL (Plan 11.8, 11.11, R17, R27).
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import {
  access,
  constants as fsConstants,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { basename, delimiter, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { type InstallFacts, surfaceTokenPath } from '../../install-defaults.ts';
import {
  EngineUnavailableError,
  createEngineSurfaceClient,
  readSurfaceToken,
  rejectLegacyOlympusDir,
  resolveSurfaceInstall,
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

export interface RunCliSetupOptions {
  readonly dataDir?: string;
  readonly host?: string;
  readonly port?: number;
  readonly platform?: 'darwin' | 'linux';
  readonly homeDir?: string;
  readonly pathEnv?: string;
  readonly installFacts?: InstallFacts;
  readonly provisioner?: CliSetupProvisioner;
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

async function unlinkOwnedFile(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'ENOENT') {
      throw err;
    }
  }
}

async function inspectTargetFile(targetPath: string): Promise<'missing' | 'regular'> {
  let info: Stats;
  try {
    info = await lstat(targetPath);
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'ENOENT') {
      return 'missing';
    }
    throw err;
  }
  if (info.isSymbolicLink()) {
    throw new Error(`Refusing to write through symbolic link: ${targetPath}`);
  }
  if (!info.isFile()) {
    throw new Error(`Refusing to write to non-regular file: ${targetPath}`);
  }
  return 'regular';
}

async function writeSetupFile(
  targetPath: string,
  content: string,
  mode?: number,
): Promise<{ readonly created: boolean }> {
  const existing = await inspectTargetFile(targetPath);
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tempPath = join(dir, `.${basename(targetPath)}.tmp-${randomUUID()}`);
  let tempCreated = false;
  let handle: FileHandle | null = null;
  try {
    handle = await open(tempPath, 'wx', mode);
    tempCreated = true;
    await handle.writeFile(content, 'utf8');
    if (mode !== undefined) {
      await handle.chmod(mode);
    }
    await handle.close();
    handle = null;
    await inspectTargetFile(targetPath);
    await rename(tempPath, targetPath);
    tempCreated = false;
    return { created: existing === 'missing' };
  } catch (err) {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // Best-effort close before unlinking the temp file created by this call.
      }
    }
    if (tempCreated) {
      await unlinkOwnedFile(tempPath);
    }
    throw err;
  }
}

export async function resolveProgramOnPath(
  program: string,
  pathEnv: string | undefined,
): Promise<string> {
  const dirs = (pathEnv ?? '').split(delimiter).filter((dir) => dir.length > 0);
  for (const dir of dirs) {
    const candidate = join(dir, program);
    try {
      const info = await stat(candidate);
      if (!info.isFile()) {
        continue;
      }
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Keep checking the remaining directories in PATH.
    }
  }
  const searched = dirs.length > 0 ? dirs.join(delimiter) : '(empty PATH)';
  throw new Error(`Program "${program}" not found in PATH: ${searched}`);
}

export async function runCliSetup(options: RunCliSetupOptions): Promise<CliSetupResult> {
  const provisioner = options.provisioner;
  if (!provisioner) {
    throw new Error(SETUP_NO_INSTALLER_MESSAGE);
  }

  const install = resolveSurfaceInstall(
    { dataDir: options.dataDir, port: options.port },
    options.installFacts,
  );
  const dataDir = install.dataDir;
  const host = options.host ?? install.host;
  const port = install.port;
  const homeDir = options.homeDir ?? options.installFacts?.home ?? provisioner.homeDir;
  if (!homeDir) {
    throw new Error('setup requires homeDir to be provided');
  }
  rejectLegacyOlympusDir(dataDir, homeDir);

  const rawPlatform = options.platform ?? provisioner.platform ?? options.installFacts?.platform;
  if (rawPlatform !== undefined && rawPlatform !== 'darwin' && rawPlatform !== 'linux') {
    throw new Error(`Unsupported platform: ${rawPlatform}`);
  }
  if (rawPlatform === undefined && !provisioner.startEngine) {
    throw new Error(
      'setup requires platform ("darwin" or "linux") when startEngine is not provided',
    );
  }
  const platform: 'darwin' | 'linux' = rawPlatform ?? 'linux';

  // 1. Render service file, verify OS service manager, and check both targets before writing.
  const spec = await provisioner.renderServiceFile({ platform, homeDir, dataDir, port });
  const pathEnv = options.pathEnv ?? options.installFacts?.env.PATH;
  const program = platform === 'darwin' ? 'launchctl' : 'systemctl';
  const programPath = provisioner.startEngine ? null : await resolveProgramOnPath(program, pathEnv);

  const tokenPath = surfaceTokenPath(dataDir, 'cli');
  const serviceState = await inspectTargetFile(spec.path);
  const tokenState = await inspectTargetFile(tokenPath);

  const createdFiles: string[] = [];
  try {
    const existingService = serviceState === 'regular' ? await readFileIfPresent(spec.path) : null;
    if (existingService !== spec.content) {
      const { created } = await writeSetupFile(spec.path, spec.content);
      if (created) {
        createdFiles.push(spec.path);
      }
    }

    // 2. Start the engine service and verify it answers before issuing a token.
    if (provisioner.startEngine) {
      await provisioner.startEngine({ platform, servicePath: spec.path, dataDir, port });
    } else {
      const args =
        platform === 'darwin'
          ? ['load', '-w', spec.path]
          : ['--user', 'enable', '--now', basename(spec.path)];
      try {
        await execFileAsync(programPath!, args, {
          env: { HOME: homeDir, PATH: pathEnv ?? '' },
        });
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code === 'ENOENT') {
          throw new Error(`Program "${program}" could not be executed at ${programPath}`);
        }
        throw err;
      }
    }

    const verifyClient = createEngineSurfaceClient({ surfaceKind: 'cli', dataDir, host, port });
    const health = await verifyClient.health();
    if (!health.reachable) {
      throw new EngineUnavailableError();
    }

    // 3. Issue and store the CLI bearer token if not already present, then verify auth.
    let tokenCreated = false;
    const existingToken = tokenState === 'regular' ? await readSurfaceToken(tokenPath) : null;
    if (!existingToken) {
      const issued = await provisioner.issueCliToken({ dataDir, label: 'Local CLI' });
      const trimmed = issued.token.trim();
      if (!trimmed) {
        throw new Error('Engine token issuer returned an empty CLI bearer token');
      }
      const { created } = await writeSetupFile(tokenPath, `${trimmed}\n`, TOKEN_FILE_MODE);
      if (created) {
        createdFiles.push(tokenPath);
      }
      tokenCreated = true;
    }

    await verifyClient.status();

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
  } catch (err) {
    for (let i = createdFiles.length - 1; i >= 0; i -= 1) {
      await unlinkOwnedFile(createdFiles[i]!);
    }
    throw err;
  }
}
