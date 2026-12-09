import { basename, dirname } from 'node:path';
import type { resolveInstall } from '../src/install-defaults.ts';

const holders = ['policy.json', 'limits.yaml', 'unlock.json'] as const;
type Holder = (typeof holders)[number];
export type FaultMode = 'fail' | 'before' | 'after';

export interface ChildConfig {
  readonly install: ReturnType<typeof resolveInstall>;
  readonly now: number;
  readonly fault?: { readonly index: number; readonly mode: FaultMode };
  readonly rejectRestart?: boolean;
  readonly noTap?: boolean;
  readonly folderHoldPort?: number;
}

export type ChildMessage =
  | {
      readonly event: 'ready';
      readonly url: string;
      readonly cli: string;
      readonly dashboard: string;
    }
  | { readonly event: 'write'; readonly holder: Holder }
  | { readonly event: 'interrupt'; readonly temp?: string }
  | { readonly event: 'restart' };

const [, , configArg] = process.argv;
if (!configArg) throw new Error('Expected the test install configuration');
const config = JSON.parse(configArg) as ChildConfig;

// Observe atomic replaces at the filesystem boundary before the engine module loads.
const fs = require('node:fs/promises') as typeof import('node:fs/promises');
const rename = fs.rename;
let armed = false;
let index = 0;

async function interrupt(temp?: string): Promise<never> {
  process.send?.({ event: 'interrupt', temp } satisfies ChildMessage);
  return new Promise<never>(() => {});
}

fs.rename = async (from, to) => {
  const holder = holders.find((name) => name === basename(String(to)));
  if (!armed || !holder || dirname(String(to)) !== config.install.dataDir) {
    await rename(from, to);
    return;
  }
  const fault = config.fault?.index === index ? config.fault.mode : undefined;
  index += 1;
  process.send?.({ event: 'write', holder } satisfies ChildMessage);
  if (fault === 'fail') {
    throw Object.assign(new Error(`Fixture refused the replacement of ${holder}`), {
      code: 'EACCES',
    });
  }
  if (fault === 'before') await interrupt(basename(String(from)));
  await rename(from, to);
  if (fault === 'after') await interrupt();
};

const { issue, startSecondStep } = await import('./engine-second-step-fixture.ts');
const holdDataFolder = config.folderHoldPort
  ? (await import('./engine-folder-hold-fixture.ts')).folderHoldOnPort(config.folderHoldPort)
  : undefined;
const engine = await startSecondStep(config.install.dataDir, {
  install: config.install,
  holdDataFolder,
  nowMs: () => config.now,
  tap: config.noTap ? 'none' : 'given',
  includePolicyPrompt: true,
  async restart() {
    process.send?.({ event: 'restart' } satisfies ChildMessage);
    if (config.rejectRestart) throw new Error('Fixture restart hook rejected');
  },
});
const cli = await issue(engine, 'cli');
const dashboard = await issue(engine, 'dashboard');
armed = true;
process.send?.({ event: 'ready', url: engine.url, cli, dashboard } satisfies ChildMessage);
