// Milestone 1 `olympus setup`: install engine service, start and wait for engine,
// issue CLI token, verify bearer auth, and print dashboard URL (Plan 11.8, 11.11, R17, R27).
// Setup removes nothing and replaces nothing: every target is made by exclusive create,
// written, synced, and closed through its handle; a failure stops and reports what was created.
import { execFile } from 'node:child_process';
import {
  access,
  constants as fsConstants,
  mkdir,
  open,
  stat,
  type FileHandle,
} from 'node:fs/promises';
import { basename, delimiter, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { type InstallFacts, surfaceTokenPath } from '../../install-defaults.ts';
import {
  EngineUnavailableError,
  createEngineSurfaceClient,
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

export interface CliSetupCreatedEntry {
  readonly path: string;
  readonly kind: 'file' | 'directory';
  readonly complete: boolean;
}

export class CliSetupError extends Error {
  readonly created: readonly CliSetupCreatedEntry[];

  constructor(
    message: string,
    created: readonly CliSetupCreatedEntry[],
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
    this.name = 'CliSetupError';
    this.created = created;
  }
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

interface MutableCreatedEntry {
  readonly path: string;
  readonly kind: 'file' | 'directory';
  complete: boolean;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function freezeCreated(entries: readonly MutableCreatedEntry[]): readonly CliSetupCreatedEntry[] {
  return Object.freeze(
    entries.map((entry) =>
      Object.freeze({ path: entry.path, kind: entry.kind, complete: entry.complete }),
    ),
  );
}

function targetExistsError(targetPath: string): Error {
  return new Error(
    `Refusing to replace existing entry at ${targetPath}. It differs from what setup would write. Setup changed nothing there and can continue once the path is free.`,
  );
}

async function readExistingTarget(targetPath: string): Promise<Buffer | null> {
  let handle: FileHandle;
  try {
    handle = await open(
      targetPath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'ENOENT') {
      return null;
    }
    throw targetExistsError(targetPath);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw targetExistsError(targetPath);
    }
    return await handle.readFile();
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Refusing to replace existing entry at ')) {
      throw err;
    }
    throw targetExistsError(targetPath);
  } finally {
    await handle.close();
  }
}

async function ensureDir(dir: string, created: MutableCreatedEntry[]): Promise<void> {
  const parent = dirname(dir);
  if (parent === dir) {
    return;
  }
  try {
    await mkdir(dir);
    created.push({ path: dir, kind: 'directory', complete: true });
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'EEXIST') {
      return;
    }
    if (code === 'ENOENT') {
      await ensureDir(parent, created);
      try {
        await mkdir(dir);
        created.push({ path: dir, kind: 'directory', complete: true });
      } catch (retryErr) {
        if ((retryErr as { code?: unknown } | null)?.code === 'EEXIST') {
          return;
        }
        throw retryErr;
      }
      return;
    }
    throw err;
  }
}

async function createSetupFile(
  targetPath: string,
  content: string,
  created: MutableCreatedEntry[],
  mode?: number,
): Promise<void> {
  await ensureDir(dirname(targetPath), created);
  let handle: FileHandle;
  try {
    handle = await open(targetPath, 'wx', mode);
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'EEXIST') {
      throw targetExistsError(targetPath);
    }
    throw err;
  }

  const entry: MutableCreatedEntry = { path: targetPath, kind: 'file', complete: false };
  created.push(entry);
  let writeErr: unknown;
  let writeFailed = false;
  try {
    await handle.writeFile(content, 'utf8');
    if (mode !== undefined) {
      await handle.chmod(mode);
    }
    await handle.sync();
    entry.complete = true;
  } catch (err) {
    writeFailed = true;
    writeErr = err;
  }

  try {
    await handle.close();
  } catch (closeErr) {
    entry.complete = false;
    if (!writeFailed) {
      throw closeErr;
    }
    throw new Error(`${errorMessage(writeErr)} (close failed: ${errorMessage(closeErr)})`, {
      cause: writeErr,
    });
  }
  if (writeFailed) {
    throw writeErr;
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
  const created: MutableCreatedEntry[] = [];
  try {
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
    const programPath = provisioner.startEngine
      ? null
      : await resolveProgramOnPath(program, pathEnv);

    const tokenPath = surfaceTokenPath(dataDir, 'cli');
    const existingService = await readExistingTarget(spec.path);
    if (existingService !== null && !existingService.equals(Buffer.from(spec.content, 'utf8'))) {
      throw targetExistsError(spec.path);
    }
    const existingTokenBuf = await readExistingTarget(tokenPath);
    const existingToken =
      existingTokenBuf !== null ? existingTokenBuf.toString('utf8').trim() : null;
    if (existingTokenBuf !== null && existingToken === '') {
      throw targetExistsError(tokenPath);
    }

    if (existingService === null) {
      await createSetupFile(spec.path, spec.content, created);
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
    if (existingToken === null) {
      const issued = await provisioner.issueCliToken({ dataDir, label: 'Local CLI' });
      const trimmed = issued.token.trim();
      if (!trimmed) {
        throw new Error('Engine token issuer returned an empty CLI bearer token');
      }
      await createSetupFile(tokenPath, `${trimmed}\n`, created, TOKEN_FILE_MODE);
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
    throw new CliSetupError(errorMessage(err), freezeCreated(created), { cause: err });
  }
}
