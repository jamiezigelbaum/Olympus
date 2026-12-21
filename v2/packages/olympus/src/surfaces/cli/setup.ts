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
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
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
    readonly dashboardBaseUrl?: string;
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
  readonly dashboardBaseUrl?: string;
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

type MutableCreatedEntry = Omit<CliSetupCreatedEntry, 'complete'> & { complete: boolean };

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const errCode = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;
const targetExistsError = (targetPath: string): Error =>
  new Error(
    `Refusing to replace existing entry at ${targetPath}. It differs from what setup would write. Setup changed nothing there and can continue once the path is free.`,
  );

async function readExistingTarget(targetPath: string): Promise<Buffer | null> {
  let handle: FileHandle;
  try {
    handle = await open(
      targetPath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
  } catch (err) {
    if (errCode(err) === 'ENOENT') {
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
  } catch {
    throw targetExistsError(targetPath);
  } finally {
    await handle.close();
  }
}

async function ensureDir(
  dir: string,
  created: MutableCreatedEntry[],
  retried = false,
): Promise<void> {
  const parent = dirname(dir);
  if (parent === dir) {
    return;
  }
  try {
    await mkdir(dir);
    created.push({ path: dir, kind: 'directory', complete: true });
  } catch (err) {
    const code = errCode(err);
    if (code === 'EEXIST') {
      return;
    }
    if (code === 'ENOENT' && !retried) {
      await ensureDir(parent, created);
      await ensureDir(dir, created, true);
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
    if (errCode(err) === 'EEXIST') {
      throw targetExistsError(targetPath);
    }
    throw err;
  }

  const entry: MutableCreatedEntry = { path: targetPath, kind: 'file', complete: false };
  created.push(entry);
  let writeErr: { readonly value: unknown } | null = null;
  try {
    await handle.writeFile(content, 'utf8');
    if (mode !== undefined) {
      await handle.chmod(mode);
    }
    await handle.sync();
    entry.complete = true;
  } catch (err) {
    writeErr = { value: err };
  }

  try {
    await handle.close();
  } catch (closeErr) {
    entry.complete = false;
    if (!writeErr) {
      throw closeErr;
    }
    throw new Error(`${errorMessage(writeErr.value)} (close failed: ${errorMessage(closeErr)})`, {
      cause: writeErr.value,
    });
  }
  if (writeErr) {
    throw writeErr.value;
  }
}

function absolutePathEntries(pathEnv: string | undefined): string[] {
  return (pathEnv ?? '').split(delimiter).filter((dir) => dir.length > 0 && isAbsolute(dir));
}

export async function resolveProgramOnPath(
  program: string,
  pathEnv: string | undefined,
): Promise<string> {
  if (
    program.length === 0 ||
    program === '.' ||
    program === '..' ||
    basename(program) !== program
  ) {
    throw new Error(`Program "${program}" must be a bare executable name`);
  }
  const dirs = absolutePathEntries(pathEnv);
  for (const dir of dirs) {
    const candidate = join(dir, program);
    if (!isAbsolute(candidate)) {
      continue;
    }
    try {
      if ((await stat(candidate)).isFile()) {
        await access(candidate, fsConstants.X_OK);
        return candidate;
      }
    } catch {
      // Keep checking the remaining directories in PATH.
    }
  }
  throw new Error(
    `Program "${program}" not found in PATH: ${dirs.join(delimiter) || '(no absolute PATH entries)'}`,
  );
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
    const { dataDir, port } = install;
    const host = options.host ?? install.host;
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
    const dashboardBaseUrl = options.dashboardBaseUrl?.trim().replace(/\/+$/, '') || undefined;
    if (dashboardBaseUrl) {
      let parsed: URL;
      try {
        parsed = new URL(dashboardBaseUrl);
      } catch {
        throw new Error(`Invalid --dashboard-url: "${dashboardBaseUrl}"`);
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error(`--dashboard-url must use https:// or http://: "${dashboardBaseUrl}"`);
      }
      const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
      if (!isLocal && parsed.protocol !== 'https:') {
        throw new Error(
          `Remote --dashboard-url must use https:// for WebAuthn passkeys (e.g. Tailscale Serve): "${dashboardBaseUrl}"`,
        );
      }
    }
    const spec = await provisioner.renderServiceFile({
      platform,
      homeDir,
      dataDir,
      port,
      ...(dashboardBaseUrl ? { dashboardBaseUrl } : {}),
    });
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
    const existingToken = (await readExistingTarget(tokenPath))?.toString('utf8').trim() ?? null;
    if (existingToken === '') {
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
          env: { HOME: homeDir, PATH: absolutePathEntries(pathEnv).join(delimiter) },
        });
      } catch (err) {
        if (errCode(err) === 'ENOENT') {
          throw new Error(`Program "${program}" could not be executed at ${programPath}`);
        }
        throw err;
      }
    }

    const verifyClient = createEngineSurfaceClient({ surfaceKind: 'cli', dataDir, host, port });
    if (!(await verifyClient.health()).reachable) {
      throw new EngineUnavailableError();
    }

    // 3. Issue and store the CLI bearer token if not already present, then verify auth.
    let tokenCreated = false;
    if (existingToken === null) {
      const token = (await provisioner.issueCliToken({ dataDir, label: 'Local CLI' })).token.trim();
      if (!token) {
        throw new Error('Engine token issuer returned an empty CLI bearer token');
      }
      await createSetupFile(tokenPath, `${token}\n`, created, TOKEN_FILE_MODE);
      tokenCreated = true;
    }

    await verifyClient.limits();

    // 4. Report dashboard address.
    const dashboardUrl =
      dashboardBaseUrl ??
      (provisioner.dashboardUrl
        ? await provisioner.dashboardUrl({ dataDir, port })
        : `http://localhost:${port}`);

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
    const frozen = Object.freeze(created.map((entry) => Object.freeze({ ...entry })));
    throw new CliSetupError(errorMessage(err), frozen, { cause: err });
  }
}
