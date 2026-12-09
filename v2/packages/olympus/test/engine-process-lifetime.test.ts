// must-hold: stopped is not gone — Bun daemon entry, HTTP unlock status, and terminal reset.
// (g) The same composed Bun entry and terminal reset, across SIGKILL and a failed start.
// (h) The lifecycle package's holdDataFolder export in a Bun process, with a competing reset.
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import {
  ENGINE_V1_ROUTES as routes,
  type UnlockChallengeResponse,
  type UnlockStatusResponse,
} from '../src/engine/api-types.ts';
import { ENGINE_STOP_STEPS } from '../src/engine/daemon.ts';
import { createSoftAuthenticator, extractSessionCookie } from './engine-test-helpers.ts';
import { endpoint, json, turn } from './engine-wall-fixture.ts';

const entry = fileURLToPath(
  new URL('../../lifecycle/test/data-folder-hold.test.ts', import.meta.url),
);
const fixture = [entry, 'engine-lifetime-fixture'];

type Message =
  | { event: 'ready'; url: string; token: string; helperPid?: number }
  | { event: 'start failed' | 'refused'; error: string }
  | { event: 'stopped'; errors: string[]; observed: string[] }
  | { event: 'armed' | 'parked' | 'stopping' | 'held' | 'retaken' };

function start(dataDir: string, mode: string, faults: string[] = []) {
  const child = spawn(process.execPath, [...fixture, dataDir, mode, ...faults], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exit = once(child, 'exit');
  async function next(command?: string): Promise<Message> {
    const message = once(child, 'message', {
      signal: AbortSignal.timeout(DEFAULT_LIMITS.DB_BUSY_TIMEOUT_MS),
    });
    if (command) child.send(command);
    const result = await Promise.race([
      message.then(([value]) => value as Message),
      exit.then(([code, signal]) => {
        throw new Error(`${mode} fixture exited before its next message: ${code ?? signal}`);
      }),
    ]);
    return result;
  }
  return {
    child,
    exit,
    next,
    async finish() {
      if (child.connected) child.send('exit');
      return exit;
    },
    async cleanup() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exit;
    },
  };
}

async function reset(dataDir: string): Promise<string | null> {
  try {
    await promisify(execFile)(process.execPath, [...fixture, dataDir, 'reset'], {
      timeout: DEFAULT_LIMITS.DB_BUSY_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    return null;
  } catch (error) {
    const failure = error as { code?: unknown; stderr?: string };
    if (failure.code !== 1 || !failure.stderr) throw error;
    return failure.stderr;
  }
}

function refusedByName(result: string | null, dataDir: string) {
  return result?.includes(dataDir) === true && /stop the engine/i.test(result);
}

async function snapshot(dataDir: string) {
  const names = (await readdir(dataDir)).sort();
  return Promise.all(names.map(async (name) => [name, await readFile(join(dataDir, name))]));
}

async function status(ready: Extract<Message, { event: 'ready' }>, cookie: string) {
  const response = await endpoint(ready.url, routes.unlockStatus, ready.token, undefined, cookie);
  if (!response.ok) throw new Error(`Fixture unlock status failed: ${await response.text()}`);
  return json<UnlockStatusResponse>(response);
}

async function claimDashboard(ready: Extract<Message, { event: 'ready' }>) {
  const claim = await endpoint(ready.url, routes.unlockVerifyPhrase, ready.token, {
    purpose: 'setup',
    phrase: 'A synthetic phrase for the stopped daemon',
  });
  const session = extractSessionCookie(claim.headers.get('set-cookie'));
  if (!claim.ok || !session) throw new Error(`Fixture claim failed: ${await claim.text()}`);
  const origin = `http://localhost:${new URL(ready.url).port}`;
  const challenge = await endpoint(
    ready.url,
    routes.unlockChallenge,
    ready.token,
    {
      purpose: 'register',
      origin,
    },
    session,
  );
  if (!challenge.ok) throw new Error(`Fixture challenge failed: ${await challenge.text()}`);
  const registration = await json<UnlockChallengeResponse>(challenge);
  const authenticator = createSoftAuthenticator(registration.rp_id, origin);
  const verify = await endpoint(
    ready.url,
    routes.unlockVerifyPasskey,
    ready.token,
    {
      challenge_id: registration.challenge_id,
      response_json: authenticator.register(registration.challenge),
    },
    session,
  );
  const passkeySession = extractSessionCookie(verify.headers.get('set-cookie'));
  if (!verify.ok || !passkeySession)
    throw new Error(`Fixture registration failed: ${await verify.text()}`);
  const policy = await endpoint(
    ready.url,
    routes.manage,
    ready.token,
    {
      operation: { action: 'setup', op: 'set_policy', secure_send_mode: 'ask_me_first' },
      turn,
    },
    passkeySession,
  );
  if (!policy.ok) throw new Error(`Fixture policy write failed: ${await policy.text()}`);
  return passkeySession;
}

const holderFiles = ['limits.yaml', 'policy.json', 'unlock.json'];

type ClaimedDashboard = {
  cookie: string;
  files: ReadonlyArray<readonly [string, Buffer]>;
};

async function stopCase(faults: string[], seed?: ClaimedDashboard) {
  return withTempDir('l4-stop-process-', async (dataDir) => {
    const findings: string[] = [];
    if (seed) {
      await Promise.all(seed.files.map(([name, bytes]) => writeFile(join(dataDir, name), bytes)));
    } else {
      await writeFile(
        join(dataDir, 'limits.yaml'),
        '{} # Synthetic settings retained during shutdown\n',
      );
    }
    const engine = start(dataDir, 'shutdown', faults);
    const pending = new AbortController();
    let cookie: string;
    let observed: string[];
    let saved: ClaimedDashboard;
    try {
      const ready = await engine.next();
      if (ready.event !== 'ready') throw new Error('Expected a running daemon');
      cookie = seed?.cookie ?? (await claimDashboard(ready));
      saved = seed ?? {
        cookie,
        files: await Promise.all(
          holderFiles.map(async (name) => [name, await readFile(join(dataDir, name))] as const),
        ),
      };
      const before = await status(ready, cookie);
      expect(before.unlocked).toBe(true);
      expect(before.methods).toContain('phrase');
      expect(before.passkeys).toHaveLength(1);
      expect((await engine.next('park')).event).toBe('armed');
      const parked = engine.next();
      const pendingRequest = fetch(ready.url + routes.unlockStatus, {
        headers: { Authorization: `Bearer ${ready.token}`, Cookie: cookie },
        signal: pending.signal,
      })
        .then((response) => response.text())
        .catch((error: unknown) => error);
      expect((await parked).event).toBe('parked');
      expect((await engine.next('stop')).event).toBe('stopping');
      const whileParked = await snapshot(dataDir);
      if (!refusedByName(await reset(dataDir), dataDir)) findings.push('reset ran during stop');
      expect(await snapshot(dataDir)).toEqual(whileParked);

      const stopped = await engine.next('resume');
      if (stopped.event !== 'stopped') throw new Error('Expected stop to settle');
      observed = stopped.observed;
      expect(stopped.errors.sort()).toEqual([...faults].sort());
      pending.abort();
      await pendingRequest;

      const afterStop = await snapshot(dataDir);
      if (!refusedByName(await reset(dataDir), dataDir)) {
        findings.push('reset ran after stop settled while the daemon process was still alive');
      }
      const afterAttempt = await snapshot(dataDir);
      if (JSON.stringify(afterAttempt) !== JSON.stringify(afterStop)) {
        findings.push('reset changed holder bytes while the daemon process was still alive');
      }
      expect(await engine.finish()).toEqual([0, null]);
    } finally {
      pending.abort();
      await engine.cleanup();
    }
    expect(await reset(dataDir)).toBeNull();

    const restarted = start(dataDir, 'restart');
    try {
      const ready = await restarted.next();
      if (ready.event !== 'ready') throw new Error('Expected a restarted daemon');
      const after = await status(ready, cookie);
      expect(after.claimed).toBe(false);
      expect(after.methods).toEqual([]);
      expect(after.passkeys).toEqual([]);
      expect(after.unlocked).toBe(false);
      expect(after.session_expires_at).toBeNull();
      expect(await restarted.finish()).toEqual([0, null]);
    } finally {
      await restarted.cleanup();
    }
    return { observed, findings, saved };
  });
}

test('must-hold: stopped is not gone', async () => {
  const clean = await stopCase([]);
  const steps = ENGINE_STOP_STEPS.map(({ id }) => id);
  expect([...clean.observed].sort()).toEqual([...steps].sort());

  const failures = await Promise.all(
    [...steps.map((step) => [step]), steps].map(async (faults) => {
      const result = await stopCase(faults, clean.saved);
      expect([...result.observed].sort()).toEqual([...steps].sort());
      return result.findings.map((finding) => `${faults.join(', ')}: ${finding}`);
    }),
  );

  expect([...clean.findings.map((finding) => `clean: ${finding}`), ...failures.flat()]).toEqual([]);
});

test('must-hold: the hold ends with the process and with nothing else', async () => {
  await withTempDir('l4-crash-process-', async (dataDir) => {
    const engine = start(dataDir, 'crash');
    let helperPid: number | undefined;
    try {
      const ready = await engine.next();
      if (ready.event !== 'ready' || !ready.helperPid) throw new Error('Expected a live helper');
      helperPid = ready.helperPid;
      expect(refusedByName(await reset(dataDir), dataDir)).toBe(true);
      engine.child.kill('SIGKILL');
      expect(await engine.exit).toEqual([null, 'SIGKILL']);
      process.kill(helperPid, 0);
      expect(await reset(dataDir)).toBeNull();
      process.kill(helperPid, 0);
    } finally {
      await engine.cleanup();
      if (helperPid !== undefined) process.kill(helperPid, 'SIGKILL');
    }
  });

  await withTempDir('l4-failed-start-', async (dataDir) => {
    const engine = start(dataDir, 'startup-fault');
    try {
      const failed = await engine.next();
      if (failed.event !== 'start failed') throw new Error('Expected a failed start');
      expect(failed.error).toContain('injected store open failure');
      const whileAlive = await reset(dataDir);
      expect(await engine.finish()).toEqual([1, null]);
      expect(await reset(dataDir)).toBeNull();
      expect(whileAlive ?? 'reset succeeded before the failed-start process exited').toContain(
        dataDir,
      );
      expect(whileAlive).toMatch(/stop the engine/i);
    } finally {
      await engine.cleanup();
    }
  });
});

test('must-hold: a replaced lock file stops the taker', async () => {
  await withTempDir('l4-replaced-lock-', async (dataDir) => {
    const holder = start(dataDir, 'replace');
    try {
      expect((await holder.next()).event).toBe('held');
      expect(refusedByName(await reset(dataDir), dataDir)).toBe(true);
      const result = await holder.next('replace');
      expect(await holder.finish()).toEqual([0, null]);
      expect(result.event).toBe('refused');
      if (result.event === 'refused') expect(result.error).toContain(dataDir);
    } finally {
      await holder.cleanup();
    }
  });
});
