// Class test: "setup never replaces a file" goes through the exported runCli.
import { lstat, mkdir, readdir, readFile, readlink, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { surfaceTokenPath } from '../src/install-defaults.ts';
import { runCli, type CliSetupProvisioner } from '../src/surfaces/cli/index.ts';
import { startFakeEngine } from './surface-fake-engine.ts';

type TreeEntry =
  | { kind: 'file'; mode: number; bytes: Buffer }
  | { kind: 'directory'; mode: number }
  | { kind: 'link'; mode: number; target: string };

async function snapshot(root: string) {
  const tree = new Map<string, TreeEntry>();

  async function visit(path: string): Promise<void> {
    const name = relative(root, path) || '.';
    const info = await lstat(path);
    if (info.isSymbolicLink()) {
      tree.set(name, { kind: 'link', mode: info.mode, target: await readlink(path) });
    } else if (info.isDirectory()) {
      tree.set(name, { kind: 'directory', mode: info.mode });
      for (const child of await readdir(path)) {
        await visit(join(path, child));
      }
    } else if (info.isFile()) {
      tree.set(name, { kind: 'file', mode: info.mode, bytes: await readFile(path) });
    } else {
      throw new Error(`Unexpected fixture entry at ${path}`);
    }
  }

  await visit(root);
  return tree;
}

const targetStates = [
  'absent',
  'equal bytes',
  'other bytes',
  'link to file',
  'link to folder',
  'link to missing',
  'folder',
  'linked parent with file',
  'linked parent without file',
] as const;

async function placeTarget(
  root: string,
  path: string,
  state: (typeof targetStates)[number],
  expectedBytes: string,
  otherBytes: string,
): Promise<string> {
  const parent = dirname(path);
  await mkdir(dirname(parent), { recursive: true });
  const backing = join(root, 'backing');
  await mkdir(backing);
  const outside = join(backing, basename(path));
  if (state === 'linked parent with file' || state === 'linked parent without file') {
    await symlink(backing, parent);
    if (state === 'linked parent with file') {
      await writeFile(outside, otherBytes);
    }
    return outside;
  }

  await mkdir(parent);
  switch (state) {
    case 'equal bytes':
      await writeFile(path, expectedBytes, { mode: 0o640 });
      break;
    case 'other bytes':
      await writeFile(path, otherBytes);
      break;
    case 'folder':
      await mkdir(path);
      await writeFile(join(path, 'keep'), 'Keep these bytes\n');
      break;
    case 'link to file':
      await writeFile(outside, otherBytes);
      await symlink(outside, path);
      break;
    case 'link to folder':
      await mkdir(outside);
      await writeFile(join(outside, 'keep'), 'Keep these bytes\n');
      await symlink(outside, path);
      break;
    case 'link to missing':
      await symlink(outside, path);
      break;
  }
  return path;
}

test('must-hold: setup never replaces a file', async () => {
  const engine = await startFakeEngine();
  const failures: string[] = [];
  const token = 'oly_test_cli_token';
  const serviceBytes = 'Synthetic engine service\n';
  const tokenBytes = `${token}\n`;
  try {
    for (const target of ['service', 'token'] as const) {
      for (const state of targetStates) {
        for (const failAt of ['neither', 'start', 'token issue'] as const) {
          await withTempDir('olympus-cli-create-only-', async (home) => {
            const dataDir = join(home, 'data');
            const servicePath = join(home, 'service', 'engine');
            const tokenPath = surfaceTokenPath(dataDir, 'cli');
            const targetPath = target === 'service' ? servicePath : tokenPath;
            const fixturePath = await placeTarget(
              home,
              targetPath,
              state,
              target === 'service' ? serviceBytes : tokenBytes,
              target === 'service' ? 'Existing service definition\n' : ' \n',
            );
            const otherPath = target === 'service' ? tokenPath : servicePath;
            await mkdir(dirname(otherPath), { recursive: true });
            await writeFile(join(dirname(otherPath), 'keep'), 'Unrelated fixture\n');

            const before = await snapshot(home);
            const steps: string[] = [];
            const injectedFailure = `Synthetic setup failure at ${failAt}`;
            const provisioner: CliSetupProvisioner = {
              homeDir: home,
              renderServiceFile() {
                return { path: servicePath, content: serviceBytes };
              },
              async startEngine() {
                steps.push('start');
                if (failAt === 'start') {
                  throw new Error(injectedFailure);
                }
              },
              async issueCliToken() {
                steps.push('token issue');
                if (failAt === 'token issue') {
                  throw new Error(injectedFailure);
                }
                return { token };
              },
            };
            const result = await runCli(
              ['setup', '--data-dir', dataDir, '--port', String(engine.port)],
              { setupProvisioner: provisioner },
            );
            const after = await snapshot(home);

            const label = `${target}, ${state}, fail at ${failAt}`;
            const canCreate = state === 'absent' || state === 'linked parent without file';
            const conflict = !canCreate && state !== 'equal bytes';
            const reuseToken = target === 'token' && state === 'equal bytes';
            const injected = failAt === 'start' || (failAt === 'token issue' && !reuseToken);
            const expectedSteps = conflict ? [] : ['start'];
            if (!conflict && failAt !== 'start' && !reuseToken) {
              expectedSteps.push('token issue');
            }
            if (!isDeepStrictEqual(steps, expectedSteps)) {
              failures.push(`${label}: expected steps [${expectedSteps}], saw [${steps}]`);
            }

            const success = !conflict && !injected;
            if ((result.exitCode === 0) !== success) {
              failures.push(`${label}: unexpected exit ${result.exitCode} ${result.stderr}`);
            }
            if (
              conflict &&
              (!result.stderr.includes(targetPath) || !/\bremove\b/i.test(result.stderr))
            ) {
              failures.push(
                `${label}: expected a diagnostic telling the user to remove ${targetPath}`,
              );
            }
            if (!conflict && injected && !result.stderr.includes(injectedFailure)) {
              failures.push(`${label}: setup did not report the injected failure`);
            }

            const additions = new Map<string, string>();
            if (success) {
              additions.set(
                relative(home, otherPath),
                target === 'service' ? tokenBytes : serviceBytes,
              );
              if (canCreate) {
                additions.set(
                  relative(home, fixturePath),
                  target === 'service' ? serviceBytes : tokenBytes,
                );
              }
            }
            for (const [path, entry] of before) {
              if (!isDeepStrictEqual(after.get(path), entry)) {
                failures.push(`${label}: changed pre-existing path ${path}`);
              }
            }
            for (const path of after.keys()) {
              if (!before.has(path) && !additions.has(path)) {
                failures.push(`${label}: left unexpected new path ${path}`);
              }
            }
            for (const [path, bytes] of additions) {
              const entry = after.get(path);
              if (entry?.kind !== 'file' || !entry.bytes.equals(Buffer.from(bytes))) {
                failures.push(`${label}: expected a new file with the setup bytes at ${path}`);
              }
            }
          });
        }
      }
    }
  } finally {
    await engine.close();
  }
  expect(failures).toEqual([]);
});
