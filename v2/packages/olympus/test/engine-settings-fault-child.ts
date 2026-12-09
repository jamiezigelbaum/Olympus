import { join } from 'node:path';
import type { resolveInstall } from '../src/install-defaults.ts';

export interface ChildConfig {
  readonly install: ReturnType<typeof resolveInstall>;
  readonly now: number;
  readonly failReplace?: string;
  readonly failRestore?: string;
  readonly killAfterWrites?: number;
  readonly watchHolders?: readonly string[];
}

export type ChildMessage =
  | {
      readonly event: 'ready';
      readonly url: string;
      readonly cli: string;
      readonly dashboard: string;
    }
  | { readonly event: 'replace-failed' | 'replaced' | 'interrupt'; readonly holder: string };

const [, , configArg] = process.argv;
if (!configArg) throw new Error('Expected the test install configuration');
const config = JSON.parse(configArg) as ChildConfig;

let armed = false;
if (config.failReplace || config.watchHolders) {
  // Inject faults at the filesystem boundary before the engine loads.
  const fs = require('node:fs/promises') as typeof import('node:fs/promises');
  const rename = fs.rename;
  const watched = new Map(
    [...(config.watchHolders ?? []), config.failReplace, config.failRestore]
      .filter((holder) => holder !== undefined)
      .map((holder) => [join(config.install.dataDir, holder), holder]),
  );
  let replacements = 0;
  let replaceFailed = false;
  let restoreFailed = false;
  fs.rename = async (from, to) => {
    const holder = watched.get(String(to));
    if (!armed || !holder) {
      await rename(from, to);
      return;
    }
    const failReplace = !replaceFailed && holder === config.failReplace;
    const failRestore = replaceFailed && holder === config.failRestore;
    if (failReplace || failRestore) {
      await fs.stat(from);
      if (failReplace || !restoreFailed) {
        process.send?.({ event: 'replace-failed', holder } satisfies ChildMessage);
      }
      replaceFailed = true;
      restoreFailed ||= failRestore;
      throw Object.assign(new Error(`Fixture refused the replacement of ${holder}`), {
        code: 'EACCES',
      });
    }
    if (replacements === config.killAfterWrites) {
      await fs.stat(from);
      process.send?.({ event: 'interrupt', holder } satisfies ChildMessage);
      // The parent kills this process while the replacement is still pending.
      await new Promise<never>(() => {});
    }
    await rename(from, to);
    replacements += 1;
    process.send?.({ event: 'replaced', holder } satisfies ChildMessage);
  };
}

const { issue, startSecondStep } = await import('./engine-second-step-fixture.ts');
const engine = await startSecondStep(config.install.dataDir, {
  install: config.install,
  nowMs: () => config.now,
});
const cli = await issue(engine, 'cli');
const dashboard = await issue(engine, 'dashboard');
armed = true;
process.send?.({ event: 'ready', url: engine.url, cli, dashboard } satisfies ChildMessage);
