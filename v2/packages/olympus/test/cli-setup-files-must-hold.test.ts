// Class tests through runCli: setup rejects linked destinations before writing,
// and failed setup cleans up only files it created.
import { mkdir, readdir, readFile, readlink, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { surfaceTokenPath } from '../src/install-defaults.ts';
import { runCli, type CliSetupProvisioner } from '../src/surfaces/cli/index.ts';
import { startFakeEngine } from './surface-fake-engine.ts';

type TreeEntry =
  | { kind: 'file'; bytes: Buffer }
  | { kind: 'directory'; entries: Record<string, TreeEntry> }
  | { kind: 'link'; target: string };

async function snapshot(dir: string): Promise<Record<string, TreeEntry>> {
  const entries: Record<string, TreeEntry> = {};
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      entries[entry.name] = { kind: 'link', target: await readlink(path) };
    } else if (entry.isDirectory()) {
      entries[entry.name] = { kind: 'directory', entries: await snapshot(path) };
    } else {
      entries[entry.name] = { kind: 'file', bytes: await readFile(path) };
    }
  }
  return entries;
}

const serviceContent = 'Synthetic engine service\n';
const token = 'oly_test_cli_token';

test('must-hold: setup rejects linked service and token paths before writing', async () => {
  const engine = await startFakeEngine();
  const failures: string[] = [];
  try {
    for (const destination of ['service', 'token']) {
      for (const target of ['file', 'directory', 'missing']) {
        await withTempDir('olympus-cli-linked-path-', async (home) => {
          const dataDir = join(home, 'data');
          const servicePath = join(home, 'service', 'engine');
          const tokenPath = surfaceTokenPath(dataDir, 'cli');
          const linkedPath = destination === 'service' ? servicePath : tokenPath;
          const outsidePath = join(home, 'existing', 'target');
          await mkdir(dirname(linkedPath), { recursive: true });
          await mkdir(dirname(outsidePath));
          await writeFile(join(home, 'existing', 'keep.txt'), 'Keep these bytes\n');
          if (target === 'file') {
            await writeFile(outsidePath, '');
          } else if (target === 'directory') {
            await mkdir(outsidePath);
            await writeFile(join(outsidePath, 'keep.txt'), 'Keep these bytes too\n');
          }
          await symlink(outsidePath, linkedPath);
          const before = await snapshot(home);
          const laterSteps: string[] = [];
          const provisioner: CliSetupProvisioner = {
            homeDir: home,
            renderServiceFile() {
              return { path: servicePath, content: serviceContent };
            },
            async startEngine() {
              laterSteps.push('start engine');
            },
            async issueCliToken() {
              laterSteps.push('issue token');
              return { token };
            },
          };

          const result = await runCli(
            ['setup', '--data-dir', dataDir, '--port', String(engine.port)],
            {
              setupProvisioner: provisioner,
            },
          );
          const label = `${destination} linked to ${target}`;
          if (result.exitCode === 0 || !result.stderr.includes(linkedPath)) {
            failures.push(`${label}: expected a non-zero exit naming the linked path`);
          }
          if (!isDeepStrictEqual(await snapshot(home), before)) {
            failures.push(`${label}: setup changed the filesystem`);
          }
          if (laterSteps.length !== 0) {
            failures.push(`${label}: setup continued to ${laterSteps.join(', ')}`);
          }
        });
      }
    }
  } finally {
    await engine.close();
  }
  expect(failures).toEqual([]);
});

test('must-hold: failed setup removes only files it created', async () => {
  const engine = await startFakeEngine();
  const remainingChanges: string[] = [];
  try {
    for (const existingToken of [false, true]) {
      await withTempDir('olympus-cli-setup-cleanup-', async (home) => {
        const dataDir = join(home, 'data');
        const servicePath = join(home, 'service', 'engine');
        const tokenPath = surfaceTokenPath(dataDir, 'cli');
        await mkdir(dirname(servicePath), { recursive: true });
        await mkdir(dirname(tokenPath), { recursive: true });
        await writeFile(servicePath, serviceContent);
        await writeFile(join(dirname(tokenPath), 'keep.txt'), 'Unrelated file beside the token\n');
        if (existingToken) {
          await writeFile(tokenPath, `${token}\n`);
        }
        const before = await snapshot(home);
        const failure = 'Test provisioner could not report the dashboard address';
        const provisioner: CliSetupProvisioner = {
          homeDir: home,
          renderServiceFile() {
            return { path: servicePath, content: serviceContent };
          },
          async startEngine() {},
          async issueCliToken() {
            return { token };
          },
          async dashboardUrl() {
            expect(await readFile(tokenPath, 'utf8')).toBe(`${token}\n`);
            throw new Error(failure);
          },
        };

        const result = await runCli(
          ['setup', '--data-dir', dataDir, '--port', String(engine.port)],
          {
            setupProvisioner: provisioner,
          },
        );

        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain(failure);
        if (!isDeepStrictEqual(await snapshot(home), before)) {
          remainingChanges.push(existingToken ? 'existing token' : 'new token');
        }
      });
    }
  } finally {
    await engine.close();
  }
  expect(remainingChanges).toEqual([]);
});
