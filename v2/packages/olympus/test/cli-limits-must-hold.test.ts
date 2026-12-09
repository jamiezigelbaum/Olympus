import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { ENGINE_V1_ROUTES, type VerbListRequest } from '@olympus/olympus/api-types';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { surfaceTokenPath } from '../src/install-defaults.ts';
import { startFakeEngine } from './surface-fake-engine.ts';

const entry = fileURLToPath(new URL('../src/surfaces/cli/main.ts', import.meta.url));
const run = promisify(execFile);

test('must-hold: CLI help and list defaults follow engine limits', async () => {
  await withTempDir('olympus-cli-limits-', async (dir) => {
    const token = 'synthetic-cli-token';
    const tokenPath = surfaceTokenPath(dir, 'cli');
    await mkdir(dirname(tokenPath), { recursive: true });
    await writeFile(tokenPath, token);
    const listLimit = DEFAULT_LIMITS.LIST_DEFAULT_LIMIT - 1;
    const engine = await startFakeEngine({
      tokens: { [token]: { surface: 'cli' } },
      limitOverrides: { LIST_DEFAULT_LIMIT: listLimit },
    });
    const env = { HOME: dir, OLYMPUS_DATA_DIR: dir, OLYMPUS_PORT: String(engine.port) };
    const cli = (...args: string[]) => run(process.execPath, [entry, ...args], { cwd: dir, env });
    let onlineHelp: string;
    let helpRequests: typeof engine.requests;
    try {
      const help = await cli('list', '--help');
      onlineHelp = help.stdout + help.stderr;
      helpRequests = engine.requests.slice();
      await cli('list');
    } finally {
      await engine.close();
    }
    const offline = await cli('list', '--help');
    const offlineHelp = offline.stdout + offline.stderr;
    const listRequests = engine.requests.slice(helpRequests.length);
    const askedForLimits = ({ method, path }: (typeof engine.requests)[number]) =>
      method === 'GET' && path === ENGINE_V1_ROUTES.limits;
    const listRequest = listRequests.find(
      ({ method, path }) => method === 'POST' && path === ENGINE_V1_ROUTES.verbList,
    );
    const listBody = listRequest?.body as VerbListRequest | undefined;

    expect({
      helpAskedForLimits: helpRequests.some(askedForLimits),
      helpShowsEngineDefault: new RegExp(`\\b${listLimit}\\b`).test(onlineHelp),
      listAskedForLimits: listRequests.some(askedForLimits),
      listRequestLimit: listBody?.input.limit,
      offlineShowsHelp: /\busage\b/i.test(offlineHelp),
      offlineReportsEngineDown:
        /engine[^\n]*(?:not answering|not running|unreachable|unavailable)/i.test(offlineHelp),
      offlineNumbers: offlineHelp.match(/\d+/g) ?? [],
    }).toEqual({
      helpAskedForLimits: true,
      helpShowsEngineDefault: true,
      listAskedForLimits: true,
      listRequestLimit: listLimit,
      offlineShowsHelp: true,
      offlineReportsEngineDown: true,
      offlineNumbers: [],
    });
  });
});
