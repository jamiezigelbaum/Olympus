// Class test: "setup removes and replaces nothing" goes through runCli.
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ENGINE_V1_ROUTES } from '@olympus/olympus/api-types';
import { fail, test, withTempDir } from '../../../testkit.ts';
import { surfaceTokenPath } from '../src/install-defaults.ts';
import { runCli, type CliSetupProvisioner } from '../src/surfaces/cli/index.ts';
import { type FakeTokenInfo, startFakeEngine } from './surface-fake-engine.ts';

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
  if (state === 'absent') {
    return path;
  }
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

const failureSteps = [
  'none',
  'service file create',
  'start',
  'start with swapped parent',
  'engine unavailable',
  'token issue',
  'token file create',
  'status',
] as const;

const token = 'oly_test_cli_token';
const serviceBytes = 'Synthetic engine service\n';
const tokenBytes = `${token}\n`;

function changedPaths(before: Map<string, TreeEntry>, after: Map<string, TreeEntry>): string[] {
  return [...before]
    .filter(([path, entry]) => !isDeepStrictEqual(after.get(path), entry))
    .map(([path]) => path);
}

function expectFiles(
  tree: Map<string, TreeEntry>,
  paths: Map<string, string>,
  report: (message: string) => void,
): void {
  for (const [path, bytes] of paths) {
    const entry = tree.get(path);
    if (entry?.kind !== 'file' || !entry.bytes.equals(Buffer.from(bytes))) {
      report(`expected the completed file at ${path}`);
    }
  }
}

test('must-hold: setup removes and replaces nothing', async () => {
  const tokens: Record<string, FakeTokenInfo> = {};
  const engine = await startFakeEngine({ tokens });
  const unavailable = await startFakeEngine({ return503: true });
  const failures: string[] = [];
  try {
    for (const target of ['service', 'token'] as const) {
      for (const state of targetStates) {
        for (const failure of failureSteps) {
          const reusable = state === 'equal bytes';
          const canCreate = state === 'absent' || state === 'linked parent without file';
          const conflict = !reusable && !canCreate;
          if (conflict && failure !== 'none') {
            // The conflict is resolved before any of the injected failures can occur.
            continue;
          }
          if (reusable && target === 'service' && failure === 'service file create') {
            continue;
          }
          if (
            reusable &&
            target === 'token' &&
            (failure === 'token issue' || failure === 'token file create')
          ) {
            continue;
          }
          await withTempDir('olympus-cli-create-only-', async (home) => {
            const report = (message: string) => {
              failures.push(`${target}, ${state}, ${failure}: ${message}`);
            };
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
            const serviceEntry = target === 'service' ? fixturePath : servicePath;
            const tokenEntry = target === 'token' ? fixturePath : tokenPath;
            const expectedFiles = new Map([
              [relative(home, serviceEntry), serviceBytes],
              [relative(home, tokenEntry), tokenBytes],
            ]);
            await writeFile(join(home, 'keep'), 'Unrelated fixture\n');

            const blockedFile = failure === 'service file create' ? serviceEntry : tokenEntry;
            const blocked = failure === 'service file create' || failure === 'token file create';
            const blockedDir = dirname(blockedFile);
            let originalMode: number | undefined;
            if (blocked) {
              await mkdir(blockedDir, { recursive: true });
              originalMode = (await lstat(blockedDir)).mode;
              await chmod(blockedDir, 0o555);
            }

            const serviceDir = dirname(servicePath);
            const parked = join(home, 'parked');
            const replacement = join(home, 'replacement');
            const replacementFile = join(replacement, basename(servicePath));
            if (failure === 'start with swapped parent') {
              await mkdir(replacement);
              await writeFile(replacementFile, 'Independent service file\n');
            }

            const before = await snapshot(home);
            let failAt = failure;
            let swapped = false;
            const steps: string[] = [];
            const provisioner: CliSetupProvisioner = {
              homeDir: home,
              renderServiceFile() {
                return { path: servicePath, content: serviceBytes };
              },
              async startEngine() {
                steps.push('start');
                if (failAt === 'start with swapped parent') {
                  await rename(serviceDir, parked);
                  await rename(replacement, serviceDir);
                  swapped = true;
                }
                if (failAt === 'start' || failAt === 'start with swapped parent') {
                  throw new Error('Synthetic start failure');
                }
              },
              async issueCliToken() {
                steps.push('token issue');
                if (failAt === 'token issue') {
                  throw new Error('Synthetic token issue failure');
                }
                return { token };
              },
            };
            const firstEngine = failure === 'engine unavailable' ? unavailable : engine;
            const requestOffset = firstEngine.requests.length;
            if (failure === 'status') {
              delete tokens[token];
            } else {
              tokens[token] = { surface: 'cli' };
            }
            const setup = (port: number) =>
              runCli(['setup', '--data-dir', dataDir, '--port', String(port)], {
                setupProvisioner: provisioner,
              });

            let first: Awaited<ReturnType<typeof runCli>>;
            try {
              first = await setup(firstEngine.port);
              if (swapped) {
                const retry = await setup(firstEngine.port);
                if (retry.exitCode !== 1 || !retry.stderr.includes(servicePath)) {
                  report(`expected setup to stop at the swapped path: ${retry.stderr}`);
                }
                if (/\b(?:remove|delete|move)\b/i.test(first.stderr + retry.stderr)) {
                  report('setup advised removing, deleting or moving the swapped path');
                }
              }
            } finally {
              if (swapped) {
                // Undo the test's own fixture move before comparing the two trees.
                await rename(serviceDir, replacement);
                await rename(parked, serviceDir);
              }
            }
            const after = await snapshot(home);
            for (const path of changedPaths(before, after)) {
              report(`changed or removed pre-existing path ${path}`);
            }

            const shouldSucceed = !conflict && failure === 'none';
            if ((first.exitCode === 0) !== shouldSucceed) {
              report(`unexpected exit ${first.exitCode}: ${first.stderr}`);
            }
            const added = [...after.keys()].filter((path) => !before.has(path));
            if (conflict) {
              if (added.length || steps.length) {
                report('wrote files or started the service before refusing an existing entry');
              }
              if (
                !first.stderr.includes(targetPath) ||
                /\b(?:remove|delete|move)\b/i.test(first.stderr)
              ) {
                report(`expected a diagnostic identifying the existing entry at ${targetPath}`);
              }
              return;
            }

            const requests = firstEngine.requests.slice(requestOffset).map(({ path }) => path);
            const shouldStart = failure !== 'service file create';
            const shouldCheckHealth =
              shouldStart && failure !== 'start' && failure !== 'start with swapped parent';
            const shouldIssue =
              shouldCheckHealth &&
              failure !== 'engine unavailable' &&
              !(reusable && target === 'token');
            const shouldCheckStatus =
              shouldCheckHealth &&
              failure !== 'engine unavailable' &&
              failure !== 'token issue' &&
              failure !== 'token file create';
            const expectedSteps = shouldStart ? ['start'] : [];
            if (shouldIssue) {
              expectedSteps.push('token issue');
            }
            const expectedRequests: string[] = shouldCheckHealth ? [ENGINE_V1_ROUTES.health] : [];
            if (shouldCheckStatus) {
              expectedRequests.push(ENGINE_V1_ROUTES.limits);
            }
            if (
              !isDeepStrictEqual(steps, expectedSteps) ||
              !isDeepStrictEqual(requests, expectedRequests)
            ) {
              report(`wrong failure boundary, saw [${steps}] and [${requests}]`);
            }

            const retained = new Map<string, string>();
            if (shouldStart) {
              retained.set(relative(home, serviceEntry), serviceBytes);
            }
            if (shouldCheckStatus) {
              retained.set(relative(home, tokenEntry), tokenBytes);
            }
            expectFiles(after, retained, report);
            const tokenName = relative(home, tokenEntry);
            const writtenToken = after.get(tokenName);
            if (!before.has(tokenName) && writtenToken && (writtenToken.mode & 0o077) !== 0) {
              report('a newly created token was accessible to users other than its owner');
            }

            const printedPaths = first.stderr.split(/[\s,;"'`\[\]():]+/);
            for (const path of added) {
              const directory = after.get(path)?.kind === 'directory';
              const setupPath = directory
                ? [...expectedFiles.keys()].some((file) => file.startsWith(`${path}/`))
                : expectedFiles.has(path);
              if (!setupPath) {
                report(`left an unexpected path ${path}`);
              }
              // A path through a linked parent can be reported by its configured name.
              const absolute = join(home, path);
              const names = [absolute];
              if (absolute === serviceEntry) {
                names.push(servicePath);
              }
              if (absolute === tokenEntry) {
                names.push(tokenPath);
              }
              if (!shouldSucceed && !names.some((name) => printedPaths.includes(name))) {
                report(`failure did not report created path ${path}`);
              }
            }
            if (!shouldSucceed && added.length) {
              if (
                !/\bleft in place\b/i.test(first.stderr) ||
                !/\b(?:run again|second run|retry|rerun|run .*again)\b/i.test(first.stderr)
              ) {
                report('failure did not tell the user that setup left its work in place for retry');
              }
            }

            if (shouldSucceed) {
              return;
            }
            if (originalMode !== undefined) {
              await chmod(blockedDir, originalMode);
            }
            const beforeRetry = await snapshot(home);
            failAt = 'none';
            tokens[token] = { surface: 'cli' };
            const retried = await setup(engine.port);
            if (retried.exitCode !== 0) {
              report(`retry failed: ${retried.stderr}`);
            }
            const afterRetry = await snapshot(home);
            for (const path of changedPaths(beforeRetry, afterRetry)) {
              report(`retry changed or removed existing path ${path}`);
            }
            expectFiles(afterRetry, expectedFiles, report);
          });
        }
      }
    }
  } finally {
    await unavailable.close();
    await engine.close();
  }
  if (failures.length) {
    fail(failures.join('\n'));
  }
});
