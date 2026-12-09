import { join } from 'node:path';
import type { resolveInstall } from '../src/install-defaults.ts';

export interface ChildConfig {
  readonly install: ReturnType<typeof resolveInstall>;
  readonly now: number;
  readonly failReplace?: string;
}

export type ChildMessage =
  | {
      readonly event: 'ready';
      readonly url: string;
      readonly cli: string;
      readonly dashboard: string;
    }
  | { readonly event: 'replace-failed'; readonly holder: string };

const [, , configArg] = process.argv;
if (!configArg) throw new Error('Expected the test install configuration');
const config = JSON.parse(configArg) as ChildConfig;

if (config.failReplace) {
  // Inject a single failure at the filesystem writer boundary before the engine loads.
  // Allow later renames so the engine has the opportunity to roll back.
  const fs = require('node:fs/promises') as typeof import('node:fs/promises');
  const rename = fs.rename;
  const holder = config.failReplace;
  const target = join(config.install.dataDir, holder);
  let failed = false;
  fs.rename = async (from, to) => {
    if (!failed && to === target) {
      await fs.stat(from);
      failed = true;
      process.send?.({ event: 'replace-failed', holder } satisfies ChildMessage);
      throw Object.assign(new Error(`Fixture refused the replacement of ${holder}`), {
        code: 'EACCES',
      });
    }
    await rename(from, to);
  };
}

const { issue, startSecondStep } = await import('./engine-second-step-fixture.ts');
const engine = await startSecondStep(config.install.dataDir, {
  install: config.install,
  nowMs: () => config.now,
});
const cli = await issue(engine, 'cli');
const dashboard = await issue(engine, 'dashboard');
process.send?.({ event: 'ready', url: engine.url, cli, dashboard } satisfies ChildMessage);
