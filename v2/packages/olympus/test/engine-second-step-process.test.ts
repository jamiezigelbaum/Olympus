import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import {
  ENGINE_V1_ROUTES as routes,
  type ApiErrorResponse,
  type ManageOperation,
  type ManageResponse,
  type RedeemOneTimeLinkResponse,
  type UnlockChallengeResponse,
  type UnlockStatusResponse,
} from '../src/engine/api-types.ts';
import { origin } from './engine-second-step-fixture.ts';
import { createSoftAuthenticator, extractSessionCookie } from './engine-test-helpers.ts';
import { endpoint, json, turn } from './engine-wall-fixture.ts';

type Ready = { url: string; cli?: string; dashboard?: string; agent?: string };

function launch(dir: string, seed = false) {
  const entry = fileURLToPath(new URL('./engine-second-step-child.ts', import.meta.url));
  const child = spawn(process.execPath, [entry, dir, ...(seed ? ['--seed'] : [])], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const message = Promise.withResolvers<Ready>();
  let diagnostics = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (text: string) => {
    diagnostics += text;
  });
  child.once('message', (value) => message.resolve(value as Ready));
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  const startup = Promise.race([
    message.promise.then((ready) => ({ ready, diagnostics: '' })),
    exit.then(() => ({ ready: null, diagnostics })),
  ]);
  return {
    startup,
    async kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      return exit;
    },
  };
}

test('must-hold: every acknowledged holder change survives SIGKILL', async () => {
  await withTempDir('engine-second-save-', async (dir) => {
    let child = launch(dir, true);
    try {
      async function ready() {
        const result = await child.startup;
        if (!result.ready) throw new Error(`Fixture failed to start: ${result.diagnostics}`);
        return result.ready;
      }
      const { cli, dashboard, agent, url: seedUrl } = await ready();
      if (!cli || !dashboard || !agent) throw new Error('Fixture did not seed all bearers');
      let url = seedUrl;

      function manage(operation: ManageOperation) {
        return endpoint(url, routes.manage, cli, { operation, turn });
      }

      async function restartAtReply(response: Response) {
        const exit = await child.kill();
        expect(exit.signal).toBe('SIGKILL');
        expect(response.ok).toBe(true);
        child = launch(dir);
        url = (await ready()).url;
      }

      await restartAtReply(
        await manage({ action: 'setup', op: 'set_policy', secure_send_mode: 'ask_me_first' }),
      );
      const policy = await json<ManageResponse>(
        await manage({ action: 'status', detail: 'summary' }),
      );
      expect(policy).toEqual({ status: 'done', action: 'setup', summary: 'ask_me_first' });

      const limitName = 'SURFACE_WAIT_BUDGET_MS';
      const limitValue = DEFAULT_LIMITS[limitName] - 1;
      await restartAtReply(
        await manage({
          action: 'setup',
          op: 'set_limit',
          limit_name: limitName,
          limit_value: limitValue,
        }),
      );
      const status = await json<ManageResponse>(await manage({ action: 'status' }));
      if (status.status !== 'done' || status.action !== 'status')
        throw new Error('Expected status data');
      expect(status.data.limits.find(({ name }) => name === limitName)?.value).toBe(limitValue);

      const beforeRevoke = await endpoint(url, routes.manage, agent, {
        operation: { action: 'status' },
        turn,
      });
      expect(beforeRevoke.ok).toBe(true);
      await beforeRevoke.text();
      const revokeReply = await json<ApiErrorResponse>(
        await endpoint(url, routes.manage, cli, {
          operation: { action: 'setup', op: 'revoke_secure_agent' },
          turn,
        }),
      );
      expect(revokeReply.error.code).toBe('bad_request');
      expect(revokeReply.error.message).toBe(
        'Action "setup" requires a valid op (connect_source, disconnect_source, sync_now, ' +
          'open_dashboard_link, set_limit, set_policy, continue_spending_cap)',
      );
      const stillActive = await endpoint(url, routes.manage, agent, {
        operation: { action: 'status' },
        turn,
      });
      expect(stillActive.ok).toBe(true);
      await stillActive.text();

      const challengeResponse = await endpoint(url, routes.unlockChallenge, dashboard, {
        purpose: 'register',
        origin,
      });
      expect(challengeResponse.ok).toBe(true);
      const challenge = await json<UnlockChallengeResponse>(challengeResponse);
      const authenticator = createSoftAuthenticator('localhost', origin);
      const claim = await endpoint(url, routes.unlockVerifyPasskey, dashboard, {
        challenge_id: challenge.challenge_id,
        response_json: authenticator.register(challenge.challenge),
      });
      await restartAtReply(claim);
      const cookie = extractSessionCookie(claim.headers.get('set-cookie'));
      const readUnlock = () => endpoint(url, routes.unlockStatus, dashboard, undefined, cookie);
      const claimed = await json<UnlockStatusResponse>(await readUnlock());
      expect(claimed.claimed).toBe(true);
      expect(claimed.unlocked).toBe(true);
      expect(claimed.passkeys.map(({ credential_id }) => credential_id)).toEqual([
        authenticator.credentialId,
      ]);

      async function newLink() {
        const outcome = await json<ManageResponse>(
          await manage({ action: 'setup', op: 'open_dashboard_link' }),
        );
        if (outcome.status !== 'done' || outcome.action !== 'setup' || !outcome.dashboard_url) {
          throw new Error('Expected a dashboard link');
        }
        const token = new URL(outcome.dashboard_url).searchParams.get('link');
        if (!token) throw new Error('Missing link token');
        return token;
      }
      const usedLink = await newLink();
      const unusedLink = await newLink();
      const redeem = (token: string) =>
        endpoint(url, routes.unlockRedeemLink, dashboard, { token }, cookie);
      const redeemed = await redeem(usedLink);
      await restartAtReply(redeemed);
      expect((await json<RedeemOneTimeLinkResponse>(redeemed)).unlocked).toBe(true);
      const replay = await json<RedeemOneTimeLinkResponse>(await redeem(usedLink));
      expect(replay.valid).toBe(false);
      expect(replay.unlocked).toBe(false);
      // A restart that forgets every link cannot demonstrate durable consumption.
      const untouched = await json<RedeemOneTimeLinkResponse>(await redeem(unusedLink));

      await restartAtReply(await endpoint(url, routes.unlockRevoke, dashboard, {}, cookie));
      expect((await json<UnlockStatusResponse>(await readUnlock())).unlocked).toBe(false);
      expect(untouched.valid).toBe(true);
      expect(untouched.unlocked).toBe(true);
    } finally {
      await child.kill();
    }
  });
});

test('must-hold: a damaged settings file stops the daemon and is named', async () => {
  const differences: string[] = [];
  for (const [file, contents] of [
    ['unlock.json', '{}'],
    ['policy.json', '{}'],
    ['limits.yaml', 'NOT_A_LIMIT: 1\n'],
  ] as const) {
    await withTempDir('engine-second-damaged-', async (dir) => {
      await writeFile(join(dir, file), contents);
      const child = launch(dir);
      try {
        const result = await child.startup;
        if (result.ready) {
          const health = await json<{ status: string }>(
            await endpoint(result.ready.url, routes.health),
          );
          differences.push(`${file}: daemon answered health with ${health.status}`);
        } else if (!result.diagnostics.includes(file)) {
          differences.push(
            `${file}: startup error did not name the file (${result.diagnostics.trim()})`,
          );
        }
      } finally {
        await child.kill();
      }
    });
  }
  expect(differences).toEqual([]);
});
