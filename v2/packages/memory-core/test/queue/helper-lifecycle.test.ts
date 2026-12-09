import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '../../../../testkit.ts';
import { accountHelperFolder, accountOriginalPath } from '../../src/account-files.ts';
import { createConnectorContext } from '../../src/connectors/context.ts';
import { createBuiltinHelperTable } from '../../src/connectors/helpers.ts';
import { createConnectorRegistry } from '../../src/connectors/registry.ts';
import { createQueue } from '../../src/queue/index.ts';
import {
  addAccount,
  descriptor,
  item,
  limits,
  queueDeps,
  scriptedConnector,
  source,
  until,
  withStore,
} from './fixture.ts';

function isDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

test('10: capture stops before unlink executes and stops on queue.stop()', async () => {
  await withStore(async (store, dataDir) => {
    const account = await addAccount(store);
    await store.updateAccountHealth(account.id, {
      config_json: JSON.stringify({ capture_scope: 'chat:alpha' }),
    });
    const pidFile = join(dataDir, 'capture.pid');
    const captureScript = join(dataDir, 'capture.ts');
    const unlinkScript = join(dataDir, 'unlink.ts');
    await writeFile(
      captureScript,
      `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setInterval(() => {}, 1000);
      `,
    );
    await writeFile(
      unlinkScript,
      `
      import { readFileSync } from 'node:fs';
      const pid = Number(readFileSync(${JSON.stringify(pidFile)}, 'utf8').trim());
      let alive = true;
      try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') alive = false; }
      process.stdout.write(JSON.stringify({ captureAliveDuringUnlink: alive }));
      `,
    );

    let unlinkOutput = '';
    const connector = scriptedConnector(
      async (ctx) => {
        const res = await ctx.local!.run('unlink');
        if (res.outcome !== 'ok') throw new Error(`unlink failed: ${res.message}`);
        unlinkOutput = res.output;
        return { outcome: 'ok', items_emitted: 0 };
      },
      { ...descriptor, local: { helper: 'fixture-bridge', handover: 'spool' } },
    );

    const queue = createQueue({
      ...queueDeps(store, [connector]),
      dataDir,
      helpers: {
        'fixture-bridge': {
          program: process.execPath,
          actions: {
            capture: {
              args: [captureScript],
              wait: false,
              envFromConfig: { capture_scope: 'FIXTURE_SCOPE' },
            },
            unlink: { args: [unlinkScript], wait: true },
          },
        },
      },
    });

    try {
      await queue.start();
      let capturePid = 0;
      await until(async () => {
        try {
          capturePid = Number((await readFile(pidFile, 'utf8')).trim());
          return Number.isInteger(capturePid) && capturePid > 0;
        } catch {
          return false;
        }
      }, 'capture helper to start');
      expect(isDead(capturePid)).toBe(false);

      await queue.requestFreshness({ source }, { force: true });
      expect(JSON.parse(unlinkOutput)).toEqual({ captureAliveDuringUnlink: false });
      expect(isDead(capturePid)).toBe(true);
    } finally {
      await queue.stop();
    }
  });
});

test('10: exiting capture helper retries via WORK_RETRY_BASE_MS and parks at WORK_MAX_ATTEMPTS', async () => {
  await withStore(async (store, dataDir) => {
    const account = await addAccount(store);
    await store.updateAccountHealth(account.id, {
      config_json: JSON.stringify({ capture_scope: 'chat:flaky' }),
    });
    const logFile = join(dataDir, 'exits.log');
    const flakyScript = join(dataDir, 'flaky.ts');
    await writeFile(logFile, '');
    await writeFile(
      flakyScript,
      `
      import { appendFileSync } from 'node:fs';
      appendFileSync(${JSON.stringify(logFile)}, 'run\\n');
      process.exit(1);
      `,
    );

    const maxAttempts = 3;
    const fastLimits = Object.freeze({
      ...limits,
      WORK_MAX_ATTEMPTS: maxAttempts,
      WORK_RETRY_BASE_MS: 5,
      WORK_RETRY_MAX_MS: 10,
    });
    const connector = scriptedConnector(async () => ({ outcome: 'ok', items_emitted: 0 }), {
      ...descriptor,
      local: { helper: 'flaky-bridge', handover: 'spool' },
    });
    const queue = createQueue({
      ...queueDeps(store, [connector]),
      limits: fastLimits,
      dataDir,
      helpers: {
        'flaky-bridge': {
          program: process.execPath,
          actions: {
            capture: {
              args: [flakyScript],
              wait: false,
              envFromConfig: { capture_scope: 'FIXTURE_SCOPE' },
            },
          },
        },
      },
    });

    const countRuns = async () =>
      (await readFile(logFile, 'utf8')).trim().split('\n').filter(Boolean).length;

    try {
      await queue.start();
      await until(async () => (await countRuns()) >= maxAttempts, 'helper retries to reach cap');
      await new Promise((r) => setTimeout(r, 60));
      expect(await countRuns()).toBe(maxAttempts);
    } finally {
      await queue.stop();
    }
  });
});

test('10(c): crash between commit and original move is repaired by re-emitting the same batch', async () => {
  await withStore(async (store, dataDir) => {
    const account = await addAccount(store);
    const localSpec = { helper: 'fixture-bridge', handover: 'handover' } as const;
    const localRoot = accountHelperFolder(dataDir, account.id);
    const handoverDir = join(localRoot, localSpec.handover);
    await mkdir(handoverDir, { recursive: true });
    await writeFile(join(handoverDir, 'photo.txt'), 'recovered attachment bytes');

    const localItem = {
      ...item('repair-me'),
      body_text: null,
      media_kind: 'document' as const,
      attachment_ref: { local_path: 'handover/photo.txt', mime_type: 'text/plain' },
    };

    // Simulate crash right after store commit before moveKeptLocalOriginals ran.
    const committed = await store.upsertItem({
      account_id: account.id,
      source,
      part: localItem.part,
      external_id: localItem.external_id,
      media_kind: localItem.media_kind,
      body_text: null,
      saved_at: localItem.saved_at,
      extract_status: 'pending',
      original: { kind: 'local', mime_type: 'text/plain' },
    });
    const destPath = accountOriginalPath(dataDir, account.id, committed.item_id);
    await expect(lstat(destPath)).rejects.toThrow('ENOENT');

    // Re-emitting the same batch moves the file from handover to accountOriginalPath.
    const ctx = createConnectorContext({
      store,
      account,
      descriptor: { ...descriptor, local: localSpec },
      credentialStore: queueDeps(store).credentialStore,
      limits,
      signal: new AbortController().signal,
      dataDir,
    });
    await ctx.emit({ items: [localItem] });

    await expect(lstat(join(handoverDir, 'photo.txt'))).rejects.toThrow('ENOENT');
    expect(await readFile(destPath, 'utf8')).toBe('recovered attachment bytes');
  });
});

test('10: built-in helper table defines bridge actions and registry refuses unknown helper or bad handover', () => {
  const table = createBuiltinHelperTable('/opt/olympus/bin');
  const bridge = table['whatsapp-bridge'];
  expect(bridge).toBeDefined();
  expect(bridge!.actions.pair).toEqual({ args: ['--pair-only'], wait: false });
  expect(bridge!.actions.unlink).toEqual({ args: ['--unlink'], wait: true });
  expect(bridge!.actions.capture).toEqual({
    args: ['--capture-approved'],
    wait: false,
    envFromConfig: { capture_scope: 'OLYMPUS_WHATSAPP_ALLOWED_CHAT_JIDS' },
  });

  expect(() =>
    createConnectorRegistry([{ ...descriptor, local: { helper: 'unlisted', handover: 'spool' } }], {
      helpers: table,
    }),
  ).toThrow(/unknown helper/);

  expect(() =>
    createConnectorRegistry(
      [{ ...descriptor, local: { helper: 'whatsapp-bridge', handover: '../escape' } }],
      { helpers: table },
    ),
  ).toThrow(/invalid local\.handover/);

  const valid = createConnectorRegistry(
    [{ ...descriptor, local: { helper: 'whatsapp-bridge', handover: 'spool' } }],
    { helpers: table },
  );
  expect(valid.find(source)?.local?.helper).toBe('whatsapp-bridge');
});
