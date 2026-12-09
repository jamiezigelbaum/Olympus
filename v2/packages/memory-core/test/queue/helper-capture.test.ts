import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '../../../../testkit.ts';
import { accountHelperFolder } from '../../src/account-files.ts';
import { createQueue } from '../../src/queue/index.ts';
import { observeStore } from './class-store.ts';
import {
  addAccount,
  descriptor,
  queueDeps,
  scriptedConnector,
  source,
  until,
  withStore,
} from './fixture.ts';

const helper = 'fixture-helper';
const captureEnv = 'FIXTURE_CAPTURE_SCOPE';
const unrelated = 'made-up unrelated setting';

interface Launch {
  readonly pid: number;
  readonly args: readonly string[];
  readonly scope?: string;
  readonly unrelatedSetting: boolean;
}

for (const hasScope of [false, true]) {
  const title = hasScope
    ? '10(f) queue starts capture with the selected scope and restarts it on a scope change'
    : '10(f) queue leaves capture idle for an account with no scope';

  test(title, async () => {
    await withStore(async (store, dataDir) => {
      const account = await addAccount(store);
      const configure = (scope?: string) =>
        store.updateAccountHealth(account.id, {
          config_json: JSON.stringify({ capture_scope: scope, unrelated_setting: unrelated }),
        });
      const firstScope = 'chat:fixture-east';
      const nextScope = 'chat:fixture-west';
      await configure(hasScope ? firstScope : undefined);
      const launches = join(dataDir, 'fixture-launches.jsonl');
      const program = join(dataDir, 'fixture-bridge.ts');
      await writeFile(launches, '');
      await writeFile(
        program,
        `
        import { appendFileSync } from 'node:fs';
        const [file, flag] = process.argv.slice(2);
        appendFileSync(file, JSON.stringify({
          pid: process.pid,
          args: [flag],
          scope: process.env.${captureEnv},
          unrelatedSetting: Object.values(process.env).includes(${JSON.stringify(unrelated)})
        }) + '\\n');
        setInterval(() => {}, 1000);
      `,
      );
      const readLaunches = async (): Promise<Launch[]> =>
        (await readFile(launches, 'utf8'))
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Launch);

      let settled = false;
      const tracked = observeStore(store, async (method, _args, run) => {
        const result = await run();
        if (method === 'settleJournal') settled = true;
        return result;
      });
      const connector = scriptedConnector(async () => ({ outcome: 'ok', items_emitted: 0 }), {
        ...descriptor,
        local: { helper, handover: 'handover' },
      });
      // Engine-owned fixture table. The connector never sees its program, args or environment map.
      const options = {
        ...queueDeps(tracked, [connector]),
        dataDir,
        helpers: {
          [helper]: {
            program: process.execPath,
            actions: {
              capture: {
                args: [program, launches, '--capture-approved'],
                wait: false,
                envFromConfig: { capture_scope: captureEnv },
              },
            },
          },
        },
      };
      const queue = createQueue(options);
      try {
        await queue.start();
        if (!hasScope) {
          await until(() => settled, 'first idle queue cycle');
          await queue.stop();
          expect(await readLaunches()).toEqual([]);
          expect(await store.listWorkFailures()).toEqual([]);
          return;
        }

        let log = await readLaunches();
        await until(async () => {
          log = await readLaunches();
          return log.length > 0;
        }, 'capture program with selected scope');
        expect(
          log.map(({ args, scope, unrelatedSetting }) => ({ args, scope, unrelatedSetting })),
        ).toEqual([{ args: ['--capture-approved'], scope: firstScope, unrelatedSetting: false }]);
        const firstPid = log[0]!.pid;
        await configure(nextScope);
        await queue.requestFreshness({ source }, { force: true });
        await until(async () => {
          log = await readLaunches();
          return log.length >= 2;
        }, 'capture program with changed scope');
        expect(log.map(({ scope, unrelatedSetting }) => [scope, unrelatedSetting])).toEqual([
          [firstScope, false],
          [nextScope, false],
        ]);
        expect(log[1]!.pid).not.toBe(firstPid);
        await until(() => {
          try {
            process.kill(firstPid, 0);
            return false;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
            throw error;
          }
        }, 'previous capture process to exit');
      } finally {
        await queue.stop();
      }
    });
  });
}

test('queue starter and local handle leave the hand-over directory for the helper to create', async () => {
  await withStore(async (store, dataDir) => {
    const account = await addAccount(store);
    await store.updateAccountHealth(account.id, {
      config_json: JSON.stringify({ capture_scope: 'chat:fixture-east' }),
    });
    const handover = 'handover';
    const dir = join(accountHelperFolder(dataDir, account.id), handover);
    const reportPath = join(dataDir, 'capture-directory-report.json');
    const program = join(dataDir, 'fixture-directory-check.ts');
    await writeFile(
      program,
      `
      import { existsSync, writeFileSync } from 'node:fs';
      const [report, handover] = process.argv.slice(2);
      writeFileSync(report, JSON.stringify({ handoverExists: existsSync(handover) }));
      setInterval(() => {}, 1000);
      `,
    );

    const localOutcomes: string[] = [];
    const connector = scriptedConnector(
      async (ctx) => {
        if (!ctx.local) throw new Error('Configured helper did not get a local context');
        localOutcomes.push((await ctx.local.list(handover)).outcome);
        return { outcome: 'ok', items_emitted: 0 };
      },
      { ...descriptor, local: { helper, handover } },
    );
    const queue = createQueue({
      ...queueDeps(store, [connector]),
      dataDir,
      helpers: {
        [helper]: {
          program: process.execPath,
          actions: {
            capture: {
              args: [program, reportPath, dir],
              wait: false,
              envFromConfig: { capture_scope: captureEnv },
            },
          },
        },
      },
    });
    try {
      await queue.start();
      await until(async () => {
        try {
          return (await lstat(reportPath)).size > 0;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw error;
        }
      }, 'capture helper to inspect the hand-over');
      expect(JSON.parse(await readFile(reportPath, 'utf8'))).toEqual({ handoverExists: false });
      const report = await queue.requestFreshness({ source }, { force: true });
      expect(report.sources.map(({ outcome }) => outcome)).toEqual(['synced']);
      expect(localOutcomes).toEqual(['item_bad']);
      await expect(lstat(dir)).rejects.toThrow('ENOENT');
    } finally {
      await queue.stop();
    }
  });
});
