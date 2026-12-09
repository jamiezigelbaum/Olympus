// Class test door: POST /v1/manage on the daemon's loopback HTTP server.
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import {
  type CredentialRecord,
  type CredentialStore,
  DEFAULT_LIMITS,
  type SurfaceTokenRecord,
} from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import {
  type ApiErrorResponse,
  ENGINE_V1_ROUTES as routes,
  type ManageResponse,
  type UnlockChallengeResponse,
} from '../src/engine/api-types.ts';
import { origin, source, startSecondStep } from './engine-second-step-fixture.ts';
import { createSoftAuthenticator, extractSessionCookie } from './engine-test-helpers.ts';
import { endpoint, turn } from './engine-wall-fixture.ts';

async function snapshot(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[path] = (await readFile(path)).toString('base64');
  }
  return files;
}

test('must-hold: management rejects IDs of other kinds without changing any holder', async () => {
  await withTempDir('engine-target-kinds-', async (dir) => {
    const credentialDir = join(dir, 'fixture-credentials');
    await mkdir(credentialDir);
    const credentialPath = (key: string) => join(credentialDir, encodeURIComponent(key));
    const credentials: CredentialStore = {
      async get(key) {
        try {
          return JSON.parse(await readFile(credentialPath(key), 'utf8')) as CredentialRecord;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw error;
        }
      },
      async set(key, secret, metadata) {
        const value = { key, secret, metadata, updated_at: Date.now() };
        await writeFile(credentialPath(key), JSON.stringify(value));
      },
      async delete(key) {
        const exists = (await this.get(key)) !== null;
        await rm(credentialPath(key), { force: true });
        return exists;
      },
      async listKeys(prefix = '') {
        const names = await readdir(credentialDir);
        return names.map(decodeURIComponent).filter((name) => name.startsWith(prefix));
      },
      async withRefreshLock(_accountId, run) {
        return run();
      },
    };
    const bearer = (id: string) => `synthetic-bearer-for-${id}`;
    const tokens = [
      { id: 'fixture-caller-id', surface: 'cli', kind: 'surface token' },
      { id: 'fixture-cli-id', surface: 'cli', kind: 'surface token' },
      { id: 'fixture-dashboard-id', surface: 'dashboard', kind: 'surface token' },
      { id: 'fixture-push-id', surface: 'cli', kind: 'push token' },
      { id: 'fixture-agent-id', surface: 'openclaw', kind: 'secure agent' },
    ] as const;
    for (const { id, surface, kind } of tokens) {
      const record: SurfaceTokenRecord = {
        id,
        surface,
        label: kind,
        created_at: 1,
        revoked_at: null,
        is_secure_model_agent: kind === 'secure agent',
        may_vouch_owner_turn: false,
        approval_channels: [],
      };
      const token_hash = createHash('sha256').update(bearer(id)).digest('hex');
      const grant = kind === 'push token' ? { kind: 'ingest', source } : { kind: 'surface' };
      await credentials.set(`surface_token:${id}`, JSON.stringify({ record, token_hash, grant }));
    }

    const engine = await startSecondStep(dir, { credentials });
    try {
      const [caller, , dashboard] = tokens;
      const manage = (operation: object) =>
        endpoint(engine.url, routes.manage, bearer(caller.id), { operation, turn });
      const limitName = 'SURFACE_WAIT_BUDGET_MS';
      const limitValue = DEFAULT_LIMITS[limitName] - 1;
      const policy = await manage({ action: 'setup', op: 'set_policy', policy_prompt: 'Fixture' });
      expect(policy.ok).toBe(true);
      const limit = await manage({
        action: 'setup',
        op: 'set_limit',
        limit_name: limitName,
        limit_value: limitValue,
      });
      expect(limit.ok).toBe(true);

      const challenge = await endpoint(engine.url, routes.unlockChallenge, bearer(dashboard.id), {
        purpose: 'register',
        origin,
      });
      expect(challenge.ok).toBe(true);
      const { challenge: nonce, challenge_id } =
        (await challenge.json()) as UnlockChallengeResponse;
      const authenticator = createSoftAuthenticator('localhost', origin);
      const claim = await endpoint(engine.url, routes.unlockVerifyPasskey, bearer(dashboard.id), {
        challenge_id,
        response_json: authenticator.register(nonce),
      });
      expect(claim.ok).toBe(true);
      const cookie = extractSessionCookie(claim.headers.get('set-cookie'));
      const sessionId = cookie.slice(cookie.indexOf('=') + 1);

      const linkResponse = await manage({ action: 'setup', op: 'open_dashboard_link' });
      const link = (await linkResponse.json()) as ManageResponse;
      if (link.status !== 'done' || link.action !== 'setup' || !link.dashboard_url) {
        throw new Error('Expected a stored dashboard link');
      }
      const linkId = new URL(link.dashboard_url).searchParams.get('link');
      if (!linkId) throw new Error('Expected a dashboard link token');

      const targets = [
        ...tokens.slice(1),
        { kind: 'limit', id: limitName },
        { kind: 'passkey', id: authenticator.credentialId },
        { kind: 'dashboard link', id: linkId },
        { kind: 'dashboard session', id: sessionId },
      ];
      const operations = [
        {
          op: 'revoke_secure_agent',
          kind: 'secure agent',
          fields: (id: string) => ({ agent_name: id }),
        },
        {
          op: 'set_limit',
          kind: 'limit',
          fields: (id: string) => ({ limit_name: id, limit_value: limitValue }),
        },
      ] as const;
      const wrongReplies: string[] = [];
      const changedFiles: string[] = [];
      for (const { op, kind, fields } of operations) {
        for (const target of targets) {
          if (target.kind === kind) continue;
          const label = `${op} with ${target.kind}`;
          const before = await snapshot(dir);
          const response = await manage({ action: 'setup', op, ...fields(target.id) });
          const body = (await response.json()) as Partial<ApiErrorResponse>;
          if (response.ok || body.error?.code !== 'not_found') {
            wrongReplies.push(`${label}: ${body.error?.code ?? response.status}`);
          }
          const after = await snapshot(dir);
          for (const path of new Set([...Object.keys(before), ...Object.keys(after)])) {
            if (before[path] !== after[path]) changedFiles.push(`${label}: ${relative(dir, path)}`);
          }
        }
      }
      expect({ wrongReplies, changedFiles }).toEqual({ wrongReplies: [], changedFiles: [] });
    } finally {
      await engine.stop();
    }
  });
});
