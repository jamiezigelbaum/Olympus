import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type ConnectorContext, checkLocalRelPath, localRelInside } from '@olympus/memory-core';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { PEOPLE } from '../../../proving-ground/archive/world.ts';
import { makeTempDir } from '../../../testkit.ts';
import { buildBridgeFixture, runBridgeFixture } from './bridge-transport-fixture.ts';

export const handover = 'spool';
const peer = PEOPLE.find((person) => person.waJid && person.waLid)!;
export const chatPhone = peer.waJid!;
export const chatLid = peer.waLid!;
export const plantedTexts = ['fixture-orange-moon', 'fixture-blue-harbour'];
export const fixtureText = plantedTexts.join(' ');
export const fixtureId = 'l7-handover-message';
export const fixtureMedia = 'spool/media/audio/fixture-voice.ogg';

const workspace = await makeTempDir('l7-handover-binary-');
const bridge = await buildBridgeFixture(workspace.dir).catch(async (error: unknown) => {
  await workspace.cleanup();
  throw error;
});
process.once('exit', () => {
  rmSync(workspace.dir, { recursive: true, force: true });
});

export async function writeBridgeHandover(
  dir: string,
  { media = false, alias = false } = {},
): Promise<string> {
  const helper = join(dir, 'helper');
  await mkdir(helper);
  const input = join(dir, 'fixture.jsonl');
  await writeFile(
    input,
    JSON.stringify({
      record_version: 2,
      id: fixtureId,
      chat_jid: alias ? chatLid : chatPhone,
      chat_name: peer.name,
      sender_jid: chatPhone,
      timestamp: '2026-12-08T10:00:00Z',
      text: fixtureText,
      ...(alias ? { chat_alt_jid: chatPhone, chat_alt_source: 'message' } : {}),
      ...(media
        ? {
            media_type: 'audio',
            media_path: fixtureMedia,
            media_mime: 'audio/ogg',
            download_status: 'ok',
          }
        : {}),
    }),
  );
  // Plant bytes before the Go fixture publishes the record that names them.
  if (media) {
    await mkdir(join(helper, handover, 'media', 'audio'), { recursive: true });
    await writeFile(join(helper, fixtureMedia), 'fixture voice bytes');
    // The existing fixture creates spool itself. Run it separately and move its
    // complete batch into place after the media, as the helper would publish it.
    const staging = join(dir, 'writer');
    await mkdir(staging);
    runBridgeFixture(bridge, staging, 'spool', input);
    for (const name of await readdir(join(staging, handover))) {
      await rename(join(staging, handover, name), join(helper, handover, name));
    }
  } else {
    runBridgeFixture(bridge, helper, 'spool', input);
  }
  return helper;
}

export function seedBridgeSession(helper: string): void {
  // The lock fixture leaves the real, disposable session.db on disk.
  runBridgeFixture(bridge, helper, 'unlink-locked');
}

export function handoverContext(helper: string, beforeRemove?: (rel: string) => Promise<void>) {
  const scripted = createScriptedConnectorContext('whatsapp', {
    partId: 'messages',
    httpHandler: (req) => ({
      outcome: 'item_bad',
      status: 400,
      message: `Local fixture refuses HTTP ${req.method} to ${req.url}`,
    }),
  });

  function validate(rel: string, forList: boolean): void {
    const reason = checkLocalRelPath(rel, forList);
    if (reason !== null) throw new Error(`Invalid helper path (${reason}): ${rel}`);
  }

  async function checkedPath(rel: string, forList: boolean): Promise<string> {
    validate(rel, forList);
    if (rel === '') return helper;
    let path = helper;
    for (const segment of rel.split('/')) {
      path = join(path, segment);
      if ((await lstat(path)).isSymbolicLink()) throw new Error(`Symlink refused: ${rel}`);
    }
    return path;
  }

  const local: NonNullable<ConnectorContext['local']> = {
    async list(rel) {
      const reason = checkLocalRelPath(rel, true);
      if (reason !== null) return { outcome: 'item_bad', message: reason };
      try {
        const dirPath = await checkedPath(rel, true);
        const names = (await readdir(dirPath))
          .filter((name) => !name.startsWith('.'))
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const entries = await Promise.all(
          names.map(async (name) => {
            const st = await lstat(join(dirPath, name));
            const kind = st.isSymbolicLink()
              ? ('other' as const)
              : st.isDirectory()
                ? ('dir' as const)
                : st.isFile()
                  ? ('file' as const)
                  : ('other' as const);
            return {
              name,
              kind,
              size_bytes: kind === 'file' ? st.size : null,
              modified_ms: kind === 'file' ? Math.trunc(st.mtimeMs) : null,
            };
          }),
        );
        return { outcome: 'ok', entries };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { outcome: 'item_bad', message: String(error) };
        }
        throw error;
      }
    },
    async read(rel) {
      const reason = checkLocalRelPath(rel, false);
      if (reason !== null) return { outcome: 'item_bad', message: reason };
      try {
        const target = await checkedPath(rel, false);
        const st = await lstat(target);
        if (!st.isFile()) return { outcome: 'item_bad', message: `Not a regular file: ${rel}` };
        return {
          outcome: 'ok',
          bytes: new Uint8Array(await readFile(target)),
          modified_ms: Math.trunc(st.mtimeMs),
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { outcome: 'item_bad', message: String(error) };
        }
        throw error;
      }
    },
    async remove(rel) {
      validate(rel, false);
      if (!localRelInside(rel, handover)) throw new Error(`Outside hand-over: ${rel}`);
      await beforeRemove?.(rel);
      try {
        await unlink(await checkedPath(rel, false));
        return { outcome: 'ok', removed: true };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { outcome: 'ok', removed: false };
        }
        throw error;
      }
    },
    async run(action) {
      if (action !== 'unlink') throw new Error(`Unexpected fixture action: ${action}`);
      const result = spawnSync(bridge, ['-test.run=^TestHandoverUnlinkFixture$'], {
        encoding: 'utf8',
        env: { L7_HANDOVER_UNLINK: helper },
      });
      if (result.error) throw result.error;
      const output = result.stdout.split('\n')[0] ?? '';
      return { outcome: 'ok', exit_code: result.status ?? 1, output };
    },
  };
  return { ...scripted, ctx: { ...scripted.ctx, local } };
}
