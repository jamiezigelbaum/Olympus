// Root-wired Olympus 2.0 CLI entrypoint.
// Connects @olympus/olympus's pure /v1 CLI to the OS service file renderers and short-lived
// CredentialStore token provisioning without violating v2/ surface isolation boundaries.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createCredentialStore } from '../packages/lifecycle/src/index.ts';
import { loadLimitsFromDataDir } from '../packages/memory-core/src/index.ts';
import {
  renderLaunchdAgentPlist,
  renderSystemdUserUnit,
} from '../packages/olympus/src/engine/service-files.ts';
import { createInitialCliToken } from '../packages/olympus/src/engine/tokens.ts';
import { surfaceTokenPath } from '../packages/olympus/src/install-defaults.ts';
import { flagInt, flagStr, parseArgv } from '../packages/olympus/src/surfaces/cli/args.ts';
import { runCli } from '../packages/olympus/src/surfaces/cli/main.ts';
import {
  resolveProgramOnPath,
  type CliSetupProvisioner,
} from '../packages/olympus/src/surfaces/cli/setup.ts';
import {
  createEngineSurfaceClient,
  readInstallFacts,
  resolveSurfaceInstall,
} from '../packages/olympus/src/surfaces/mcp/client.ts';

const execFileAsync = promisify(execFile);
const THIS_FILE = fileURLToPath(import.meta.url);
const V2_ROOT = resolve(dirname(THIS_FILE), '..');
const ENGINE_ENTRY = join(V2_ROOT, 'packages', 'olympus', 'src', 'engine', 'main.ts');
const HEALTH_WAIT_ATTEMPTS = 240; // number-ok: 60s bounded startup readiness poll (240 x 250ms)
const HEALTH_POLL_MS = 250; // number-ok: poll cadence for freshly launched OS service
const TOKEN_DIR_MODE = 0o700; // number-ok: owner-only POSIX directory mode
const TOKEN_FILE_MODE = 0o600; // number-ok: owner-only POSIX file mode

type KeyBackendChoice = 'auto' | 'keyring' | 'systemd-cred' | 'key-file';

function parseKeyBackend(raw: string | undefined): KeyBackendChoice {
  const trimmed = raw?.trim();
  if (
    trimmed === 'key-file' ||
    trimmed === 'keyring' ||
    trimmed === 'systemd-cred' ||
    trimmed === 'auto'
  ) {
    return trimmed;
  }
  return 'auto';
}

async function runInternalIssueToken(dataDir: string, label: string): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: TOKEN_DIR_MODE });
  const { values: limits } = await loadLimitsFromDataDir(dataDir);
  const credentials = await createCredentialStore({
    dataDir,
    limits,
    keyBackend: parseKeyBackend(process.env.OLYMPUS_KEY_BACKEND),
  });
  const issued = await createInitialCliToken(credentials, { label });
  process.stdout.write(`${JSON.stringify({ token: issued.token, token_id: issued.record.id })}\n`);
}

async function issueCliTokenInChild(
  dataDir: string,
  label: string,
): Promise<{ readonly token: string; readonly token_id: string }> {
  const { stdout } = await execFileAsync(
    process.execPath,
    [THIS_FILE, '--__issue-cli-token', dataDir, label],
    { env: process.env },
  );
  const parsed = JSON.parse(stdout.trim()) as { token?: string; token_id?: string };
  if (!parsed.token || !parsed.token_id) {
    throw new Error('Token provisioning child returned an invalid payload');
  }
  return { token: parsed.token, token_id: parsed.token_id };
}

async function writeTokenFileExclusive(tokenPath: string, token: string): Promise<void> {
  await mkdir(dirname(tokenPath), { recursive: true, mode: TOKEN_DIR_MODE });
  const handle = await open(tokenPath, 'wx', TOKEN_FILE_MODE);
  try {
    await handle.writeFile(`${token}\n`, 'utf8');
    await handle.chmod(TOKEN_FILE_MODE);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function serviceSpecFor(opts: {
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  readonly dataDir: string;
  readonly port: number;
}): { readonly path: string; readonly content: string } {
  const execPath = process.execPath;
  const args = ['--no-env-file', ENGINE_ENTRY];
  if (opts.platform === 'darwin') {
    const logDir = join(opts.homeDir, 'Library', 'Logs', 'Olympus');
    const pathEnv = `${dirname(execPath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
    return {
      path: join(opts.homeDir, 'Library', 'LaunchAgents', 'ai.olympusplugin.engine.plist'),
      content: renderLaunchdAgentPlist({
        execPath,
        args,
        dataDir: opts.dataDir,
        port: opts.port,
        logDir,
        pathEnv,
      }),
    };
  }
  const configHome = process.env.XDG_CONFIG_HOME || join(opts.homeDir, '.config');
  return {
    path: join(configHome, 'systemd', 'user', 'olympus-v2.service'),
    content: renderSystemdUserUnit({
      execPath,
      args,
      dataDir: opts.dataDir,
      port: opts.port,
    }),
  };
}

function buildSetupProvisioner(pathEnv: string | undefined): CliSetupProvisioner {
  return {
    renderServiceFile: (opts) => serviceSpecFor(opts),
    async startEngine({ platform, servicePath, dataDir, port }) {
      const program = platform === 'darwin' ? 'launchctl' : 'systemctl';
      const programPath = await resolveProgramOnPath(program, pathEnv);
      if (platform === 'darwin') {
        const logDir = join(homedir(), 'Library', 'Logs', 'Olympus');
        await mkdir(logDir, { recursive: true, mode: TOKEN_DIR_MODE });
        const uid = process.getuid ? process.getuid() : 0;
        const domain = `gui/${uid}`;
        const label = 'ai.olympusplugin.engine';
        const serviceTarget = `${domain}/${label}`;
        await execFileAsync(programPath, ['bootout', serviceTarget], {
          env: process.env,
        }).catch(() => undefined);
        for (let w = 0; w < 60; w += 1) {
          const stillLoaded = await execFileAsync(programPath, ['print', serviceTarget], {
            env: process.env,
          })
            .then(() => true)
            .catch(() => false);
          if (!stillLoaded) break;
          await new Promise((r) => setTimeout(r, HEALTH_POLL_MS));
        }
        try {
          await execFileAsync(programPath, ['bootstrap', domain, servicePath], {
            env: process.env,
          });
        } catch {
          await execFileAsync(programPath, ['load', '-w', servicePath], { env: process.env });
        }
      } else {
        const unit = basename(servicePath);
        await execFileAsync(programPath, ['--user', 'daemon-reload'], { env: process.env });
        await execFileAsync(programPath, ['--user', 'enable', unit], { env: process.env });
        await execFileAsync(programPath, ['--user', 'restart', unit], { env: process.env });
      }
      const client = createEngineSurfaceClient({ surfaceKind: 'cli', dataDir, port });
      for (let i = 0; i < HEALTH_WAIT_ATTEMPTS; i += 1) {
        if ((await client.health()).reachable) return;
        await new Promise((r) => setTimeout(r, HEALTH_POLL_MS));
      }
    },
    issueCliToken: ({ dataDir, label }) => issueCliTokenInChild(dataDir, label ?? 'Local CLI'),
  };
}

async function runInitOnly(argv: readonly string[]): Promise<number> {
  const filtered = argv.filter((a) => a !== '--no-start' && a !== '--init-only');
  const parsed = parseArgv(filtered);
  const asJson = parsed.bools.get('json') === true;
  const facts = readInstallFacts(process.platform, homedir(), process.env);
  const install = resolveSurfaceInstall(
    { dataDir: flagStr(parsed, 'data-dir'), port: flagInt(parsed, 'port') },
    facts,
  );
  await mkdir(install.dataDir, { recursive: true, mode: TOKEN_DIR_MODE });
  await chmod(install.dataDir, TOKEN_DIR_MODE);
  const tokenPath = surfaceTokenPath(install.dataDir, 'cli');
  let tokenCreated = false;
  if (!existsSync(tokenPath)) {
    const issued = await issueCliTokenInChild(install.dataDir, 'Local CLI');
    await writeTokenFileExclusive(tokenPath, issued.token);
    tokenCreated = true;
  }
  const spec = serviceSpecFor({
    platform: facts.platform,
    homeDir: facts.home,
    dataDir: install.dataDir,
    port: install.port,
  });
  const payload = {
    data_dir: install.dataDir,
    port: install.port,
    token_path: tokenPath,
    token_created: tokenCreated,
    service_path: spec.path,
    dashboard_url: `http://localhost:${install.port}`,
  };
  if (asJson) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(
      [
        `Initialized Olympus 2.0 data directory: ${payload.data_dir}`,
        `CLI bearer token: ${payload.token_path} (${tokenCreated ? 'created' : 'already present'})`,
        `Start engine directly: OLYMPUS_DATA_DIR="${payload.data_dir}" OLYMPUS_PORT=${payload.port} olympus engine`,
        `Dashboard URL (once running): ${payload.dashboard_url}`,
      ].join('\n') + '\n',
    );
  }
  return 0;
}

async function main(): Promise<void> {
  const rawArgv = process.argv.slice(2);
  if (rawArgv[0] === '--__issue-cli-token') {
    const dataDir = rawArgv[1];
    const label = rawArgv[2] ?? 'Local CLI';
    if (!dataDir) throw new Error('--__issue-cli-token requires a data directory');
    await runInternalIssueToken(dataDir, label);
    return;
  }

  // Accept `olympus init` as an alias for `olympus setup`.
  const normalizedArgv = rawArgv[0] === 'init' ? ['setup', ...rawArgv.slice(1)] : rawArgv;

  // Support `olympus setup --no-start` / `olympus init --no-start` for headless, container, or
  // manual-daemon initialization without writing launchd/systemd user units.
  if (
    normalizedArgv[0] === 'setup' &&
    (normalizedArgv.includes('--no-start') || normalizedArgv.includes('--init-only'))
  ) {
    const code = await runInitOnly(normalizedArgv);
    process.exit(code);
  }

  const facts = readInstallFacts(process.platform, homedir(), process.env);

  // Before `olympus setup` launches the engine daemon (which takes the exclusive data-folder
  // flock), pre-mint the CLI bearer token in a short-lived child so the lock is released before
  // the OS service boots.
  if (normalizedArgv[0] === 'setup' && !normalizedArgv.includes('--help')) {
    const parsed = parseArgv(normalizedArgv);
    const install = resolveSurfaceInstall(
      { dataDir: flagStr(parsed, 'data-dir'), port: flagInt(parsed, 'port') },
      facts,
    );
    const tokenPath = surfaceTokenPath(install.dataDir, 'cli');
    if (!existsSync(tokenPath)) {
      const probe = createEngineSurfaceClient({
        surfaceKind: 'cli',
        dataDir: install.dataDir,
        port: install.port,
      });
      if (!(await probe.health()).reachable) {
        await mkdir(install.dataDir, { recursive: true, mode: TOKEN_DIR_MODE });
        const issued = await issueCliTokenInChild(install.dataDir, 'Local CLI');
        await writeTokenFileExclusive(tokenPath, issued.token);
      }
    }
  }

  const res = await runCli(normalizedArgv, {
    installFacts: facts,
    setupProvisioner: buildSetupProvisioner(facts.env.PATH),
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.exitCode);
}

await main();
