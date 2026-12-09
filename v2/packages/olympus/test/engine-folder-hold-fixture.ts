import type { EngineDataFolderHold } from '../src/engine/index.ts';
import { ENGINE_DEFAULT_HOST } from '../src/install-defaults.ts';

type Listener = { unref(): void };
const bun = (
  globalThis as unknown as {
    Bun: {
      listen(options: { hostname: string; port: number; socket: { data(): void } }): Listener;
    };
  }
).Bun;

// Stand in for the lifecycle dependency with a kernel-held loopback socket.
// Both entries use the same test port for this folder. Exit frees it even on SIGKILL.
export function folderHoldOnPort(port: number) {
  let held: EngineDataFolderHold | null = null;
  return (dataDir: string): EngineDataFolderHold => {
    if (held) return held;
    let listener: Listener;
    try {
      listener = bun.listen({ hostname: ENGINE_DEFAULT_HOST, port, socket: { data() {} } });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      throw Object.assign(new Error(`data folder "${dataDir}" is already held`), {
        name: 'DataFolderLockedError',
        code: 'data_folder_locked',
        dataDir,
      });
    }
    listener.unref();
    held = {
      dataDir,
      canonicalDir: dataDir,
      lockPath: `tcp://${ENGINE_DEFAULT_HOST}:${port}`,
    };
    return held;
  };
}
