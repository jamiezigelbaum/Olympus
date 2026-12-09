import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { withTempDir } from '../../../testkit.ts';
import { startEngineDaemon, type EngineDaemonConfig } from '../src/engine/index.ts';
import {
  allocateTestInstall,
  createFakeEngineHarness,
  createMemoryFolderHolder,
} from './engine-test-helpers.ts';

type FixtureOptions = Partial<Pick<EngineDaemonConfig, 'nowMs'>> & {
  readonly dependencies?: (deps: EngineDaemonConfig['deps']) => EngineDaemonConfig['deps'];
};

export async function withEngine<T>(
  fn: (engine: Awaited<ReturnType<typeof startEngineDaemon>>, dir: string) => Promise<T>,
  options: FixtureOptions = {},
): Promise<T> {
  return withTempDir('olympus-l4-http-', async (dir) => {
    const { dependencies, ...config } = options;
    const { deps } = createFakeEngineHarness({ dataDir: dir });
    const install = await allocateTestInstall(dir);
    const engine = await startEngineDaemon({
      ...config,
      ...install,
      holdDataFolder: createMemoryFolderHolder(),
      deps: dependencies?.(deps) ?? deps,
    });
    try {
      return await fn(engine, dir);
    } finally {
      await engine.stop();
    }
  });
}

export function request(
  url: string,
  route: string,
  token?: string,
  data?: unknown,
  cookie?: string,
) {
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (cookie) headers.set('Cookie', cookie);
  if (data !== undefined) headers.set('Content-Type', 'application/json');
  return fetch(url + route, {
    method: data === undefined ? 'GET' : 'POST',
    headers,
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: AbortSignal.timeout(DEFAULT_LIMITS.SURFACE_WAIT_BUDGET_MS),
  });
}

export async function responseJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}
