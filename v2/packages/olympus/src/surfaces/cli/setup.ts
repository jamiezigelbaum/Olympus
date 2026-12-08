// Milestone 1 `olympus setup`: install L4 service files, create CLI token, start engine, print dashboard URL.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { readSurfaceToken, resolveDataDir, resolveEnginePort, resolveSurfaceTokenPath, type EngineSurfaceClient } from '../mcp/client.ts';

const execFileAsync = promisify(execFile);
const TOKEN_ENTROPY_BYTES = 32; // number-ok: 256-bit bearer token entropy
const TOKEN_FILE_MODE = 0o600; // number-ok: owner-only POSIX file mode

export interface CliSetupServiceSpec { readonly path: string; readonly content: string }
export interface CliSetupAdapter {
  readonly platform?: NodeJS.Platform; readonly homeDir?: string; readonly execPath?: string; readonly engineArgs?: readonly string[];
  renderServiceFile?: (opts: { platform: NodeJS.Platform; homeDir: string; dataDir: string; port: number; execPath: string; args: readonly string[] }) => CliSetupServiceSpec;
  ensureCliToken?: (opts: { dataDir: string; tokenPath: string }) => Promise<{ readonly tokenCreated: boolean }>;
  startEngine?: (opts: { platform: NodeJS.Platform; servicePath: string; dataDir: string; port: number }) => Promise<void>;
}
export interface CliSetupResult {
  readonly data_dir: string; readonly port: number; readonly service_path: string; readonly token_path: string;
  readonly token_created: boolean; readonly engine_reachable: boolean; readonly dashboard_url: string;
}

const escXml = (v: string): string => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function defaultRenderServiceFile(opts: {
  platform: NodeJS.Platform; homeDir: string; dataDir: string; port: number; execPath: string; args: readonly string[];
}): CliSetupServiceSpec {
  if (opts.platform === 'darwin') {
    const argsXml = [opts.execPath, ...opts.args].map((a) => `    <string>${escXml(a)}</string>`).join('\n');
    const content = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      `<plist version="1.0"><dict><key>Label</key><string>ai.olympusplugin.engine</string><key>ProgramArguments</key><array>\n${argsXml}\n  </array>`,
      `<key>EnvironmentVariables</key><dict><key>OLYMPUS_DATA_DIR</key><string>${escXml(opts.dataDir)}</string><key>OLYMPUS_PORT</key><string>${opts.port}</string></dict>`,
      `<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>StandardOutPath</key><string>${escXml(join(opts.dataDir, 'engine.stdout.log'))}</string>`,
      `<key>StandardErrorPath</key><string>${escXml(join(opts.dataDir, 'engine.stderr.log'))}</string></dict></plist>`, '',
    ].join('\n');
    return { path: join(opts.homeDir, 'Library', 'LaunchAgents', 'ai.olympusplugin.engine.plist'), content };
  }
  const content = [
    '[Unit]', 'Description=Olympus Memory Engine', 'After=network.target', '',
    '[Service]', 'Type=simple', `ExecStart=${[opts.execPath, ...opts.args].join(' ')}`,
    `Environment="OLYMPUS_DATA_DIR=${opts.dataDir}"`, `Environment="OLYMPUS_PORT=${opts.port}"`,
    'Restart=on-failure', 'UMask=0077', 'NoNewPrivileges=yes', '', '[Install]', 'WantedBy=default.target', '',
  ].join('\n');
  return { path: join(opts.homeDir, '.config', 'systemd', 'user', 'olympus-engine.service'), content };
}

export async function runCliSetup(options: {
  readonly dataDir?: string; readonly port?: number; readonly client: EngineSurfaceClient; readonly adapter?: CliSetupAdapter;
}): Promise<CliSetupResult> {
  const adapter = options.adapter ?? {};
  const platform = adapter.platform ?? process.platform;
  const homeDir = adapter.homeDir ?? homedir();
  const dataDir = resolveDataDir(options.dataDir);
  const port = resolveEnginePort(options.port);
  const spec = (adapter.renderServiceFile ?? defaultRenderServiceFile)({
    platform, homeDir, dataDir, port, execPath: adapter.execPath ?? process.execPath, args: adapter.engineArgs ?? ['olympus-engine'],
  });
  await mkdir(dirname(spec.path), { recursive: true });
  await writeFile(spec.path, spec.content, 'utf8');

  const tokenPath = resolveSurfaceTokenPath(dataDir, 'cli');
  let tokenCreated = false;
  if (adapter.ensureCliToken) tokenCreated = (await adapter.ensureCliToken({ dataDir, tokenPath })).tokenCreated;
  else if (!(await readSurfaceToken(tokenPath))) {
    await mkdir(dirname(tokenPath), { recursive: true });
    await writeFile(tokenPath, `oly_${randomBytes(TOKEN_ENTROPY_BYTES).toString('base64url')}\n`, { encoding: 'utf8', mode: TOKEN_FILE_MODE });
    await chmod(tokenPath, TOKEN_FILE_MODE);
    tokenCreated = true;
  }

  if (adapter.startEngine) await adapter.startEngine({ platform, servicePath: spec.path, dataDir, port });
  else if (platform === 'darwin') await execFileAsync('launchctl', ['load', '-w', spec.path]);
  else await execFileAsync('systemctl', ['--user', 'enable', '--now', 'olympus-engine.service']);

  const health = await options.client.health();
  return {
    data_dir: dataDir, port, service_path: spec.path, token_path: tokenPath,
    token_created: tokenCreated, engine_reachable: health.reachable, dashboard_url: `http://127.0.0.1:${port}`,
  };
}
