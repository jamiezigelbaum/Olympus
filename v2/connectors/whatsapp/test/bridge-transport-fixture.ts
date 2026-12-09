import { execFileSync } from 'node:child_process';
import { lstat, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkLocalRelPath,
  localRelInside,
  type ConnectorHelperRunResult,
  type CustomSessionStore,
} from '@olympus/memory-core';
import type { ScriptedConnectorLocalHandler } from '@olympus/memory-core/conformance/connector';

const bridgeDir = fileURLToPath(new URL('../../../../tools/whatsapp-bridge/', import.meta.url));

export async function buildBridgeFixture(dir: string): Promise<string> {
  const overlay = join(dir, 'overlay.json');
  const binary = join(dir, 'bridge-fixture');
  const fixture = fileURLToPath(new URL('./bridge-fixture.go', import.meta.url));
  // Compile the fixture in package main without writing into the bridge's source tree.
  await writeFile(
    overlay,
    JSON.stringify({ Replace: { [join(bridgeDir, 'connector_fixture_test.go')]: fixture } }),
  );
  execFileSync('go', ['test', '-overlay', overlay, '-c', '-o', binary, '.'], { cwd: bridgeDir });
  return binary;
}

export function runBridgeFixture(
  binary: string,
  stateDir: string,
  mode: string,
  archiveStream?: string,
  captureScope?: string,
): string {
  return execFileSync(binary, ['-test.v', '-test.run=^TestConnectorFixture$'], {
    encoding: 'utf8',
    env: {
      OLYMPUS_WHATSAPP_STATE_DIR: stateDir,
      L7_BRIDGE_FIXTURE: mode,
      L7_ARCHIVE_STREAM: archiveStream ?? '',
      ...(captureScope ? { OLYMPUS_WHATSAPP_ALLOWED_CHAT_JIDS: captureScope } : {}),
    },
  });
}

export function makeLocalHandler(
  helperDir: string,
  options: {
    readonly handover?: string;
    readonly run?: (action: string) => ConnectorHelperRunResult | Promise<ConnectorHelperRunResult>;
  } = {},
): ScriptedConnectorLocalHandler {
  const handover = options.handover ?? 'spool';

  async function resolveChecked(rel: string, forList: boolean): Promise<string | null> {
    if (checkLocalRelPath(rel, forList) !== null) return null;
    if (rel === '') return helperDir;
    let current = helperDir;
    for (const seg of rel.split('/')) {
      current = join(current, seg);
      const st = await lstat(current);
      if (st.isSymbolicLink()) return null;
    }
    return current;
  }

  return {
    async list(rel) {
      try {
        const target = await resolveChecked(rel, true);
        if (!target) return { outcome: 'item_bad', message: `invalid path: ${rel}` };
        const st = await lstat(target);
        if (!st.isDirectory()) return { outcome: 'item_bad', message: `not a directory: ${rel}` };
        const inHandover = rel === handover || localRelInside(rel, handover);
        const names = (await readdir(target))
          .filter((name) => !inHandover || !name.startsWith('.'))
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const entries = await Promise.all(
          names.map(async (name) => {
            const est = await lstat(join(target, name));
            const kind = est.isSymbolicLink()
              ? ('other' as const)
              : est.isDirectory()
                ? ('dir' as const)
                : est.isFile()
                  ? ('file' as const)
                  : ('other' as const);
            return {
              name,
              kind,
              size_bytes: kind === 'file' ? est.size : null,
              modified_ms: kind === 'file' ? Math.trunc(est.mtimeMs) : null,
            };
          }),
        );
        return { outcome: 'ok', entries };
      } catch (error) {
        return { outcome: 'item_bad', message: String(error) };
      }
    },
    async read(rel) {
      try {
        const target = await resolveChecked(rel, false);
        if (!target) return { outcome: 'item_bad', message: `invalid path: ${rel}` };
        const st = await lstat(target);
        if (!st.isFile()) return { outcome: 'item_bad', message: `not a regular file: ${rel}` };
        return {
          outcome: 'ok',
          bytes: new Uint8Array(await readFile(target)),
          modified_ms: Math.trunc(st.mtimeMs),
        };
      } catch (error) {
        return { outcome: 'item_bad', message: String(error) };
      }
    },
    async remove(rel) {
      if (!localRelInside(rel, handover)) {
        return { outcome: 'item_bad', message: `outside handover: ${rel}` };
      }
      try {
        const target = await resolveChecked(rel, false);
        if (!target) return { outcome: 'item_bad', message: `invalid path: ${rel}` };
        const st = await lstat(target);
        if (!st.isFile()) return { outcome: 'item_bad', message: `not a regular file: ${rel}` };
        await unlink(target);
        return { outcome: 'ok', removed: true };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { outcome: 'ok', removed: false };
        }
        return { outcome: 'item_bad', message: String(error) };
      }
    },
    async run(action) {
      if (options.run) return await options.run(action);
      if (action === 'pair') return { outcome: 'ok', exit_code: null, output: '' };
      if (action === 'unlink') {
        return { outcome: 'ok', exit_code: 0, output: '{"unlinked":true}' };
      }
      return { outcome: 'item_bad', message: `unknown action: ${action}` };
    },
  };
}

// A per-account store over a disposable JSON file for synthetic keys only.
export async function fileSession(
  dir: string,
  initial: Readonly<Record<string, string>> = {},
): Promise<CustomSessionStore> {
  const path = join(dir, 'connector-session.json');
  const save = (values: Record<string, string>) => writeFile(path, JSON.stringify(values));
  const read = async () => JSON.parse(await readFile(path, 'utf8')) as Record<string, string>;
  await save(initial);
  return {
    async get(key) {
      return (await read())[key] ?? null;
    },
    async set(key, value) {
      await save({ ...(await read()), [key]: value });
    },
    async delete(key) {
      const values = await read();
      if (!Object.hasOwn(values, key)) return false;
      delete values[key];
      await save(values);
      return true;
    },
    async keys() {
      return Object.keys(await read());
    },
  };
}
