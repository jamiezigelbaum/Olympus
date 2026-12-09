import { spawnSync } from 'node:child_process';
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type ConnectorContext, checkLocalRelPath, localRelInside } from '@olympus/memory-core';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { PEOPLE } from '../../../proving-ground/archive/world.ts';
import { afterAll, makeTempDir } from '../../../testkit.ts';
import { buildBridgeFixture, runBridgeFixture } from './bridge-transport-fixture.ts';

export const handover = 'spool';
const peer = PEOPLE.find((person) => person.waJid && person.waLid)!;
export const chatPhone = peer.waJid!;
export const chatLid = peer.waLid!;
export const plantedTexts = ['fixture-orange-moon', 'fixture-blue-harbour'];
export const fixtureText = plantedTexts.join(' ');
export const fixtureId = 'l7-handover-message';
export const fixtureMedia = 'spool/fixture-voice.ogg';

const workspace = await makeTempDir('l7-handover-binary-');
const bridge = await buildBridgeFixture(workspace.dir).catch(async (error: unknown) => {
  await workspace.cleanup();
  throw error;
});
afterAll(workspace.cleanup);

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
    await mkdir(join(helper, handover), { recursive: true });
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

  function validate(rel: string): void {
    const result: unknown = checkLocalRelPath(rel);
    if (result === false) throw new Error(`Invalid helper path: ${rel}`);
  }

  async function checkedPath(rel: string): Promise<string> {
    validate(rel);
    let path = helper;
    for (const segment of rel.split('/')) {
      path = join(path, segment);
      if ((await lstat(path)).isSymbolicLink()) throw new Error(`Symlink refused: ${rel}`);
    }
    return path;
  }

  const local: NonNullable<ConnectorContext['local']> = {
    async list(rel) {
      return (await readdir(await checkedPath(rel))).filter((name) => !name.startsWith('.'));
    },
    async read(rel) {
      try {
        return new Uint8Array(await readFile(await checkedPath(rel)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
    async remove(rel) {
      validate(rel);
      if (!localRelInside(rel, handover)) throw new Error(`Outside hand-over: ${rel}`);
      await beforeRemove?.(rel);
      try {
        await unlink(await checkedPath(rel));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    },
    async run(action) {
      if (action !== 'unlink') throw new Error(`Unexpected fixture action: ${action}`);
      const result = spawnSync(bridge, ['-test.run=^TestHandoverUnlinkFixture$'], {
        encoding: 'utf8',
        env: { ...process.env, L7_HANDOVER_UNLINK: helper },
      });
      if (result.error) throw result.error;
      const stdout = result.stdout.split('\n')[0] ?? '';
      return { exitCode: result.status ?? 1, stdout, stderr: result.stderr };
    },
  };
  return { ...scripted, ctx: { ...scripted.ctx, local } };
}
