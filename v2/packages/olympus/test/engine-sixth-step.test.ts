// must-hold: the reply and the restart agree — POST /v1/manage, POST /v1/manage (status),
// and POST /v1/unlock/redeem-link on a composed loopback process.
// must-hold: no approval above the value in force — POST /v1/manage (status) and POST /v1/manage.
// must-hold: a terminal reset stays done — terminal reset in a second Bun process,
// plus the daemon's HTTP unlock routes and a restart.
// must-hold: nothing is left — POST /v1/manage and POST /v1/manage (status), with a data folder inventory.
// must-hold: set_limit changes one row — POST /v1/manage and POST /v1/manage (status) after restart.
import { spawn } from 'node:child_process';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS, type LimitName } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import {
  type ApiErrorResponse,
  ENGINE_V1_ROUTES as routes,
  type ManageOperation,
  type ManageResponse,
  type RedeemOneTimeLinkResponse,
  type UnlockChallengeResponse,
  type UnlockStatusResponse,
} from '../src/engine/api-types.ts';
import { origin, phrase } from './engine-second-step-fixture.ts';
import type { ChildConfig, FaultMode } from './engine-settings-fault-child.ts';
import {
  type DaemonAddress,
  type Holder,
  holders,
  withSettingsDaemon,
} from './engine-settings-process.ts';
import {
  allocateTestInstall,
  createSoftAuthenticator,
  extractSessionCookie,
} from './engine-test-helpers.ts';
import { endpoint, json, turn } from './engine-wall-fixture.ts';

const privacyLimit = 'PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN';
const ordinaryLimit = 'SURFACE_WAIT_BUDGET_MS';
const defaultValue = DEFAULT_LIMITS[privacyLimit];
const lowerApproval = defaultValue + 1;
const higherApproval = defaultValue + 2;
const unapproved = higherApproval + 1;
const limitsFile = 'limits.yaml';
const unlockFile = 'unlock.json';

function setLimit(limit_name: LimitName, limit_value: number) {
  return { action: 'setup', op: 'set_limit', limit_name, limit_value } as const;
}

const scenarios = [
  {
    name: 'first approved raise',
    operation: setLimit(privacyLimit, higherApproval),
    expectedWrites: ['policy.json', limitsFile],
  },
  {
    name: 'lower approved limit',
    operation: setLimit(privacyLimit, lowerApproval),
    expectedWrites: ['policy.json', limitsFile],
  },
  {
    name: 'ordinary limit',
    operation: setLimit(ordinaryLimit, DEFAULT_LIMITS[ordinaryLimit] - 1),
    expectedWrites: [limitsFile],
  },
  {
    name: 'policy',
    operation: {
      action: 'setup',
      op: 'set_policy',
      policy_prompt: 'Keep fixture notes Secure',
      secure_send_mode: 'ask_me_first',
    },
    expectedWrites: ['policy.json'],
  },
  {
    name: 'dashboard link',
    operation: { action: 'setup', op: 'open_dashboard_link' },
    expectedWrites: [unlockFile],
  },
] as const satisfies readonly {
  name: string;
  operation: ManageOperation;
  expectedWrites: readonly Holder[];
}[];

type Scenario = (typeof scenarios)[number];
type Files = ReadonlyMap<string, Buffer>;
const faultModes: readonly FaultMode[] = ['fail', 'before', 'after'];

function manage(daemon: DaemonAddress, operation: ManageOperation, cookie?: string) {
  const token = cookie ? daemon.dashboard : daemon.cli;
  return endpoint(daemon.url, routes.manage, token, { operation, turn }, cookie);
}

async function done(response: Response) {
  if (!response.ok) throw new Error(`Expected success: ${await response.text()}`);
  const result = await json<ManageResponse>(response);
  if (result.status !== 'done') throw new Error('Expected a settled management reply');
  return result;
}

async function readStatus(daemon: DaemonAddress) {
  const result = await done(await manage(daemon, { action: 'status' }));
  if (result.action !== 'status') throw new Error('Expected status data');
  return result.data;
}

async function filesIn(dir: string): Promise<Files> {
  const names = await readdir(dir);
  return new Map(
    await Promise.all(names.map(async (name) => [name, await readFile(join(dir, name))] as const)),
  );
}

async function copyFiles(files: Files, dir: string) {
  for (const [name, bytes] of files) {
    await writeFile(join(dir, name), bytes);
  }
}

async function seed() {
  return withTempDir('engine-settings-seed-', async (dir) => {
    const install = await allocateTestInstall(dir);
    return withSettingsDaemon({ install, now: 1 }, async (daemon) => {
      const setup = await endpoint(daemon.url, routes.unlockVerifyPhrase, daemon.dashboard, {
        purpose: 'setup',
        phrase,
      });
      expect(setup.ok).toBe(true);
      const cookie = extractSessionCookie(setup.headers.get('set-cookie'));
      if (!cookie) throw new Error('Fixture claim did not create a session');
      const fresh = await filesIn(dir);
      await done(await manage(daemon, setLimit(privacyLimit, higherApproval)));
      return { cookie, fresh, approved: await filesIn(dir) };
    });
  });
}

function linkCount(files: Files) {
  const bytes = files.get(unlockFile);
  if (!bytes) return 0;
  const state = JSON.parse(bytes.toString()) as { links: unknown[] };
  return state.links.length;
}

async function readSettings(daemon: DaemonAddress, folder: Files) {
  const status = await readStatus(daemon);
  // This fixture gate projects the frozen policy reader through the HTTP summary request.
  const policy = await done(await manage(daemon, { action: 'status', detail: 'summary' }));
  if (policy.action !== 'setup') throw new Error('Expected the fixture policy projection');
  return {
    privacy: status.limits.find((entry) => entry.name === privacyLimit)?.value,
    ordinary: status.limits.find((entry) => entry.name === ordinaryLimit)?.value,
    policy: policy.summary,
    prompt: policy.detail?.policy_prompt,
    links: linkCount(folder),
  };
}

function changedSettings(before: Awaited<ReturnType<typeof readSettings>>, scenario: Scenario) {
  switch (scenario.name) {
    case 'first approved raise':
      return { ...before, privacy: higherApproval };
    case 'lower approved limit':
      return { ...before, privacy: lowerApproval };
    case 'ordinary limit':
      return { ...before, ordinary: DEFAULT_LIMITS[ordinaryLimit] - 1 };
    case 'policy':
      return { ...before, policy: 'ask_me_first', prompt: scenario.operation.policy_prompt };
    case 'dashboard link':
      return { ...before, links: before.links + 1 };
  }
}

async function probeApproval(daemon: DaemonAddress, current: number | undefined) {
  if (current === undefined) throw new Error('Status omitted the tap-marked limit');
  const requested = Math.max(defaultValue, current) + 1;
  const result = await done(await manage(daemon, setLimit(privacyLimit, requested)));
  return result.summary;
}

async function handEdit(dir: string, value: number) {
  await writeFile(join(dir, limitsFile), `${privacyLimit}: ${value}\n`);
}

async function runCase(
  scenario: Scenario,
  baseline: Files,
  cookie: string,
  config: Pick<ChildConfig, 'fault' | 'rejectRestart'> = {},
) {
  return withTempDir('engine-settings-case-', async (dir) => {
    await copyFiles(baseline, dir);
    const install = await allocateTestInstall(dir);
    const run = await withSettingsDaemon({ ...config, install, now: 2 }, async (daemon, trace) => {
      const before = await readSettings(daemon, baseline);
      const response = await manage(daemon, scenario.operation, cookie).catch((error: unknown) => {
        if (!trace.interrupted) throw error;
        return null;
      });
      const reply = response?.ok ? await done(response) : null;
      const error = response && !response.ok ? await json<ApiErrorResponse>(response) : null;
      const doctor =
        config.rejectRestart && response
          ? await done(await manage(daemon, { action: 'doctor' }))
          : null;
      return { before, reply, error, doctor, trace };
    });

    const crashed = config.fault && config.fault.mode !== 'fail';
    expect(run.trace.signal).toBe('SIGKILL');
    expect(run.trace.interrupted).toBe(Boolean(crashed));
    if (crashed) {
      expect(run.reply).toBeNull();
      expect(run.error).toBeNull();
    }
    const stopped = await filesIn(dir);
    const after = await withSettingsDaemon({ install, now: 2, noTap: true }, async (daemon) => {
      const files = await filesIn(dir);
      const settings = await readSettings(daemon, files);
      const tap = await probeApproval(daemon, settings.privacy);
      const url = run.reply?.action === 'setup' ? run.reply.dashboard_url : undefined;
      let linkValid = false;
      if (url) {
        const token = new URL(url).searchParams.get('link');
        const response = await endpoint(
          daemon.url,
          routes.unlockRedeemLink,
          daemon.dashboard,
          {
            token,
          },
          cookie,
        );
        linkValid = (await json<RedeemOneTimeLinkResponse>(response)).valid;
      }
      return { files, settings, tap, linkValid };
    });
    return { ...run, after, stopped };
  });
}

async function matrix() {
  const { cookie, fresh, approved } = await seed();
  return Promise.all(
    scenarios.map(async (scenario) => {
      const baseline = scenario.name === 'first approved raise' ? fresh : approved;
      const saved = await runCase(scenario, baseline, cookie);
      expect(saved.reply?.status).toBe('done');
      for (const holder of scenario.expectedWrites) {
        expect(saved.trace.writes).toContain(holder);
      }
      const cases = [{ label: 'acknowledged', ...saved }];
      for (const [index, holder] of saved.trace.writes.entries()) {
        for (const mode of faultModes) {
          const result = await runCase(scenario, baseline, cookie, { fault: { index, mode } });
          expect(result.trace.writes[index]).toBe(holder);
          cases.push({ label: `${mode} replacement ${index + 1} of ${holder}`, ...result });
        }
      }
      if (scenario.operation.op === 'set_limit') {
        const rejected = await runCase(scenario, baseline, cookie, { rejectRestart: true });
        expect(rejected.trace.restartRequests).toBe(1);
        cases.push({ label: 'restart hook rejected', ...rejected });
      }
      return { scenario, cases, cookie };
    }),
  );
}

let runs: ReturnType<typeof matrix> | undefined;
function observations() {
  runs ??= matrix();
  return runs;
}

async function observeTappedRaise(
  baseline: Files,
  fileValue: number | undefined,
  approval: number,
  requested: number,
  fault?: ChildConfig['fault'],
) {
  return withTempDir('engine-tapped-raise-', async (dir) => {
    await copyFiles(baseline, dir);
    if (fileValue !== undefined) await handEdit(dir, fileValue);
    const install = await allocateTestInstall(dir);
    const before = Math.min(fileValue ?? defaultValue, approval);
    const { reply, trace } = await withSettingsDaemon(
      { install, now: 2, fault },
      async (daemon, trace) => {
        const status = await readStatus(daemon);
        expect(status.limits.find((entry) => entry.name === privacyLimit)?.value).toBe(before);
        const response = await manage(daemon, setLimit(privacyLimit, requested)).catch(
          (error: unknown) => {
            if (!trace.interrupted) throw error;
            return null;
          },
        );
        if (!response) return { reply: 'no reply', trace } as const;
        if (response.ok) {
          await done(response);
          return { reply: 'success', trace } as const;
        }
        const error = await json<ApiErrorResponse>(response);
        expect(error.error.code).toBe('internal_error');
        return { reply: 'failure', trace } as const;
      },
    );
    const after = await withSettingsDaemon({ install, now: 2 }, async (daemon) => {
      const status = await readStatus(daemon);
      return status.limits.find((entry) => entry.name === privacyLimit)?.value;
    });
    return { before, reply, after, trace };
  });
}

async function checkTappedRaises() {
  const { fresh, approved } = await seed();
  const scenarios = [
    { name: 'absent row', baseline: fresh, fileValue: undefined, approval: defaultValue },
    { name: 'below default', baseline: fresh, fileValue: defaultValue - 1, approval: defaultValue },
    {
      name: 'approved raise',
      baseline: approved,
      fileValue: higherApproval,
      approval: higherApproval,
    },
    {
      name: 'above approval',
      baseline: approved,
      fileValue: higherApproval + 2,
      approval: higherApproval,
    },
  ];
  const checks = scenarios.flatMap(({ name, baseline, fileValue, approval }) => {
    const file = fileValue ?? defaultValue;
    const candidates = [file - 1, file, Math.max(defaultValue, file) + 1];
    return (
      candidates
        // Only values above both the default and the value in force are tapped raises.
        .filter((requested) => requested > defaultValue && requested > Math.min(file, approval))
        .map((requested) => ({ name, baseline, fileValue, approval, requested }))
    );
  });
  const results = await Promise.all(
    checks.map(async ({ name, baseline, fileValue, approval, requested }) => {
      const differences: string[] = [];
      const label = `${name} (file ${fileValue ?? 'absent'}, approval ${approval}, ask ${requested})`;
      const saved = await observeTappedRaise(baseline, fileValue, approval, requested);
      expect(saved.reply).toBe('success');
      expect(saved.after).toBe(requested);
      const binding = (fileValue ?? defaultValue) > approval ? 'policy.json' : limitsFile;
      const expectedWrites =
        fileValue === requested
          ? ['policy.json']
          : binding === 'policy.json'
            ? [limitsFile, binding]
            : ['policy.json', binding];
      if (JSON.stringify(saved.trace.writes) !== JSON.stringify(expectedWrites)) {
        differences.push(
          `${label}: wrote ${saved.trace.writes.join(', ')}; expected ${expectedWrites.join(', ')}`,
        );
      }

      for (const [index, holder] of saved.trace.writes.entries()) {
        await Promise.all(
          faultModes.map(async (mode) => {
            const run = await observeTappedRaise(baseline, fileValue, approval, requested, {
              index,
              mode,
            });
            const point = `${label}, ${mode} replacement ${index + 1} of ${holder}`;
            expect(run.trace.writes[index]).toBe(holder);
            expect(run.trace.interrupted).toBe(mode !== 'fail');
            expect(run.reply).toBe(mode === 'fail' ? 'failure' : 'no reply');
            if (mode !== 'fail') expect(run.trace.signal).toBe('SIGKILL');
            const allowed = run.reply === 'failure' ? [run.before] : [run.before, requested];
            if (!allowed.includes(run.after ?? NaN)) {
              differences.push(
                `${point}: restart applied ${run.after}; expected ${allowed.join(' or ')}`,
              );
            }
          }),
        );
      }
      return differences;
    }),
  );
  return results.flat();
}

test('must-hold: the reply and the restart agree', async () => {
  const differences: string[] = [];
  const [casesByScenario, tappedRaiseDifferences] = await Promise.all([
    observations(),
    checkTappedRaises(),
  ]);
  for (const { scenario, cases } of casesByScenario) {
    for (const run of cases) {
      const label = `${scenario.name}, ${run.label}`;
      const changed = changedSettings(run.before, scenario);
      const actual = JSON.stringify(run.after.settings);
      const old = JSON.stringify(run.before);
      const next = JSON.stringify(changed);
      const allowed = run.reply ? [next] : run.error ? [old] : [old, next];
      if (!allowed.includes(actual)) differences.push(`${label}: restarted with ${actual}`);
      if (run.error && run.error.error.code !== 'internal_error') {
        differences.push(`${label}: expected a typed write failure`);
      }
      if (run.reply && scenario.name === 'dashboard link' && !run.after.linkValid) {
        differences.push(`${label}: the acknowledged link did not survive`);
      }
      if (run.label === 'restart hook rejected') {
        if (!run.reply || !/\brestart(?:ed)?\b/i.test(run.reply.summary)) {
          differences.push(`${label}: reply must succeed and tell the caller to restart`);
        }
        const check =
          run.doctor?.action === 'doctor'
            ? run.doctor.checks.find((entry) => entry.name === 'limits')
            : undefined;
        if (!check || !/restart|differ|pending/i.test(check.message)) {
          differences.push(`${label}: doctor did not report saved limits pending restart`);
        }
      }
    }
  }
  differences.push(...tappedRaiseDifferences.sort());
  expect(differences).toEqual([]);
});

test('must-hold: no approval above the value in force', async () => {
  const differences: string[] = [];
  const checks = (await observations()).flatMap(({ scenario, cases }) =>
    cases.map((run) => ({
      label: `${scenario.name}, ${run.label}`,
      files: run.after.files,
      value: run.after.settings.privacy,
      tap: run.after.tap,
    })),
  );
  for (const check of checks) {
    if (check.tap !== 'needs_tap') differences.push(`${check.label}: no tap required`);
  }
  const { approved } = await seed();
  await withTempDir('engine-settings-manual-limit-', async (dir) => {
    await copyFiles(approved, dir);
    const install = await allocateTestInstall(dir);
    await handEdit(dir, lowerApproval);
    await withSettingsDaemon({ install, now: 2, noTap: true }, async (daemon) => {
      const status = await readStatus(daemon);
      expect(status.limits.find((entry) => entry.name === privacyLimit)?.value).toBe(lowerApproval);
      const result = await done(await manage(daemon, setLimit(privacyLimit, higherApproval)));
      if (result.summary !== 'needs_tap') differences.push('hand edit down: no tap required');
    });
    checks.push({
      label: 'hand edit down',
      files: await filesIn(dir),
      value: lowerApproval,
      tap: '',
    });
  });
  await Promise.all(
    checks.map(async ({ label, files, value }) => {
      await withTempDir('engine-settings-raise-limit-', async (dir) => {
        await copyFiles(files, dir);
        await handEdit(dir, unapproved);
        const install = await allocateTestInstall(dir);
        await withSettingsDaemon({ install, now: 2 }, async (daemon) => {
          const status = await readStatus(daemon);
          const actual = status.limits.find((entry) => entry.name === privacyLimit)?.value;
          if (actual !== value)
            differences.push(`${label}: hand edit raised ${value} to ${actual}`);
          if (!status.unapproved_limit_raises?.includes(privacyLimit)) {
            differences.push(`${label}: status omitted the unapproved raise`);
          }
        });
      });
    }),
  );
  expect(differences.sort()).toEqual([]);
});

async function terminalReset(dir: string, port: number) {
  const entry = fileURLToPath(new URL('./engine-reset-process-child.ts', import.meta.url));
  const child = spawn(process.execPath, [entry, dir, String(port)], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let diagnostics = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text: string) => {
    diagnostics += text;
  });
  return new Promise<{ code: number | null; diagnostics: string }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, diagnostics }));
  });
}

async function unlockStatus(daemon: DaemonAddress, cookie: string) {
  const response = await endpoint(
    daemon.url,
    routes.unlockStatus,
    daemon.dashboard,
    undefined,
    cookie,
  );
  expect(response.ok).toBe(true);
  return json<UnlockStatusResponse>(response);
}

async function claimUnlock(daemon: DaemonAddress) {
  const challengeReply = await endpoint(daemon.url, routes.unlockChallenge, daemon.dashboard, {
    purpose: 'register',
    origin,
  });
  expect(challengeReply.ok).toBe(true);
  const challenge = await json<UnlockChallengeResponse>(challengeReply);
  const authenticator = createSoftAuthenticator(challenge.rp_id, origin);
  const claim = await endpoint(daemon.url, routes.unlockVerifyPasskey, daemon.dashboard, {
    challenge_id: challenge.challenge_id,
    response_json: authenticator.register(challenge.challenge),
  });
  expect(claim.ok).toBe(true);
  const passkeyCookie = extractSessionCookie(claim.headers.get('set-cookie'));
  if (!passkeyCookie) throw new Error('Expected the passkey session cookie');
  const fallback = await endpoint(
    daemon.url,
    routes.unlockVerifyPhrase,
    daemon.dashboard,
    { purpose: 'setup', phrase },
    passkeyCookie,
  );
  expect(fallback.ok).toBe(true);
  const cookie = extractSessionCookie(fallback.headers.get('set-cookie'));
  if (!cookie) throw new Error('Expected the phrase session cookie');
  return cookie;
}

test('must-hold: a terminal reset stays done', async () => {
  const differences: string[] = [];
  const busyReset = withTempDir('engine-reset-while-running-', async (dir) => {
    const install = await allocateTestInstall(dir);
    let { port: folderHoldPort } = await allocateTestInstall(dir);
    while (folderHoldPort === install.port) {
      folderHoldPort = (await allocateTestInstall(dir)).port;
    }
    const config = { install, now: 1, folderHoldPort };
    const cookie = await withSettingsDaemon(config, async (daemon) => {
      const cookie = await claimUnlock(daemon);
      const before = await unlockStatus(daemon, cookie);
      expect(before.unlocked).toBe(true);
      expect(before.passkeys).toHaveLength(1);
      expect(before.methods).toContain('phrase');
      const path = join(dir, unlockFile);
      const bytes = await readFile(path);
      const reset = await terminalReset(dir, folderHoldPort);
      if (reset.code === 0) {
        differences.push('terminal reset succeeded while the daemon held the folder');
      } else if (!reset.diagnostics.includes(dir) || !/stop the engine/i.test(reset.diagnostics)) {
        differences.push('busy reset did not name the folder and say to stop the engine');
      }
      if (!(await readdir(dir)).includes(unlockFile) || !bytes.equals(await readFile(path))) {
        differences.push('busy reset changed unlock.json');
      }
      return cookie;
    });
    await withSettingsDaemon(config, async (daemon) => {
      const status = await unlockStatus(daemon, cookie);
      if (!status.unlocked || !status.claimed) {
        differences.push('the old cookie stopped unlocking after the busy reset and restart');
      }
    });
    const stoppedReset = await terminalReset(dir, folderHoldPort);
    expect(stoppedReset.code).toBe(0);
    await withSettingsDaemon(config, async (daemon) => {
      const status = await unlockStatus(daemon, cookie);
      expect(status.claimed).toBe(false);
      expect(status.unlocked).toBe(false);
      expect(status.methods).toEqual([]);
      expect(status.passkeys).toEqual([]);
      expect(status.session_expires_at).toBeNull();
    });
  });
  const resetAfterFaults = (await observations()).flatMap(({ scenario, cases, cookie }) =>
    cases.map((run) =>
      withTempDir('engine-settings-reset-', async (dir) => {
        await copyFiles(run.stopped, dir);
        const { port } = await allocateTestInstall(dir);
        const reset = await terminalReset(dir, port);
        expect(reset.code).toBe(0);
        expect(await readdir(dir)).not.toContain(unlockFile);
        const install = await allocateTestInstall(dir);
        await withSettingsDaemon({ install, now: 2 }, async (daemon) => {
          const status = await unlockStatus(daemon, cookie);
          if (status.claimed || status.unlocked || (await readdir(dir)).includes(unlockFile)) {
            differences.push(`${scenario.name}, ${run.label}: restart undid the terminal reset`);
          }
        });
      }),
    ),
  );
  await Promise.all([busyReset, ...resetAfterFaults]);
  expect(differences.sort()).toEqual([]);
});

test('must-hold: set_limit changes one row', async () => {
  const differences: string[] = [];
  const otherLimit = 'UNLOCK_FRESH_TOUCH_MS';
  const original = [
    '# The owner keeps this comment and the order of the rows.',
    `${privacyLimit}: ${higherApproval}`,
    `${otherLimit}: ${DEFAULT_LIMITS[otherLimit]} # explicit default`,
    `${ordinaryLimit}: ${DEFAULT_LIMITS[ordinaryLimit]}`,
    '',
  ];
  const [comment, pending, explicitDefault] = original;
  const requested = DEFAULT_LIMITS[ordinaryLimit] - 1;
  const expected = [comment, pending, explicitDefault, `${ordinaryLimit}: ${requested}`, ''];
  await withTempDir('engine-limits-one-row-', async (dir) => {
    const path = join(dir, limitsFile);
    await writeFile(path, original.join('\n'));
    const install = await allocateTestInstall(dir);
    await withSettingsDaemon({ install, now: 1 }, async (daemon) => {
      await done(await manage(daemon, setLimit(ordinaryLimit, requested)));
    });
    const replaced = await readFile(path);
    if (!replaced.equals(Buffer.from(expected.join('\n')))) {
      differences.push(`single-row change rewrote unrelated bytes in ${limitsFile}`);
    }
    await withSettingsDaemon({ install, now: 1 }, async (daemon) => {
      const status = await readStatus(daemon);
      expect(status.limits.find((entry) => entry.name === ordinaryLimit)?.value).toBe(requested);
      if (!status.unapproved_limit_raises?.includes(privacyLimit)) {
        differences.push('restart lost the unrelated pending raise');
      }
    });

    // Both rows refer to the same multiline scalar. A one-line edit cannot change just one value.
    const shared = Buffer.from(
      [
        `${ordinaryLimit}: &shared`,
        `  ${DEFAULT_LIMITS[ordinaryLimit]}`,
        `${otherLimit}: *shared`,
        '',
      ].join('\n'),
    );
    await writeFile(path, shared);
    await withSettingsDaemon({ install, now: 1 }, async (daemon) => {
      const status = await readStatus(daemon);
      expect(status.limits.find((entry) => entry.name === otherLimit)?.value).toBe(
        DEFAULT_LIMITS[ordinaryLimit],
      );
      const response = await manage(daemon, setLimit(ordinaryLimit, requested));
      if (response.ok) {
        await response.text();
        differences.push('set_limit accepted a change it could not express in one line');
      } else {
        const reply = await json<ApiErrorResponse>(response);
        if (!reply.error.message.includes(limitsFile)) {
          differences.push('refusal did not name limits.yaml');
        }
      }
    });
    if (!(await readFile(path)).equals(shared)) {
      differences.push('the uneditable mapping changed on disk');
    }
  });
  expect(differences).toEqual([]);
});

test('must-hold: nothing is left', async () => {
  const differences: string[] = [];
  for (const { scenario, cases } of await observations()) {
    for (const run of cases) {
      const allowed = new Set<string>(holders);
      // A hard kill before rename can leave the documented atomic-writer temp.
      if (run.trace.temp) allowed.add(run.trace.temp);
      const unexpected = [...run.after.files.keys()].filter((name) => !allowed.has(name));
      if (unexpected.length) differences.push(`${scenario.name}, ${run.label}: ${unexpected}`);
    }
  }

  const rows = (await observations()).find(
    ({ scenario }) => scenario.name === 'first approved raise',
  );
  const interrupted = rows?.cases.find(
    (run) => run.label.startsWith('after') && run.label.endsWith(limitsFile),
  );
  if (!interrupted) throw new Error('Expected an interruption after the first limits replacement');
  await withTempDir('engine-settings-owner-file-', async (dir) => {
    await copyFiles(interrupted.stopped, dir);
    const ownerValue = defaultValue - 1;
    await handEdit(dir, ownerValue);
    const install = await allocateTestInstall(dir);
    await withSettingsDaemon({ install, now: 2 }, async (daemon) => {
      const status = await readStatus(daemon);
      const value = status.limits.find((entry) => entry.name === privacyLimit)?.value;
      if (value !== ownerValue || !(await readdir(dir)).includes(limitsFile)) {
        differences.push('restart removed the limits.yaml supplied by the owner');
      }
    });
  });
  expect(differences).toEqual([]);
});
