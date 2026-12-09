// Doors: (a), (c), (d), (e), (g) Gate.manage; (b) Gate.manage and sign-in open/callback HTTP;
// (h) CLI process and secret HTTP; (i), (j) sign-in open/callback HTTP after Gate.manage.
// (f), (k) inspect the owned source tree. Round two CLI error case: CLI process and secret HTTP.
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, withTempDir } from '../../../../testkit.ts';
import { ENGINE_V1_ROUTES } from '../../src/engine/api-types.ts';
import { surfaceTokenPath } from '../../src/install-defaults.ts';
import { createPrivateReadScope } from '../../../memory-core/src/index.ts';
import {
  access,
  callbackCode,
  clientId,
  clientSecret,
  connect,
  limits,
  oauthSource,
  openSignIn,
  owner,
  pairing,
  refresh,
  sessionSource,
  settled,
  setupAddress,
  step,
  withSources,
} from './fixture.ts';

function credentialsFor(id: string) {
  return {
    access: `${id}.oauth.access_token`,
    refresh: `${id}.oauth.refresh_token`,
    app: `${id}.oauth.client_secret`,
  };
}

test('must-hold: connect without owner approval writes nothing', async () => {
  await withSources(async (f) => {
    expect((await f.register()).ok).toBe(true);
    f.credentials.writes.length = 0;
    const operation = connect();
    const guest = { ...owner, turn: { ...owner.turn!, sender_is_owner: false } };
    const denied = settled(await f.gate.manage(guest, operation));
    expect(denied.approval_required).toBeUndefined();
    expect(step(denied)).toBeUndefined();
    expect(await f.store.listAccounts()).toEqual([]);
    expect(f.credentials.writes).toEqual([]);
    expect(f.requests).toEqual([]);
    const waiting = settled(await f.gate.manage(owner, operation));
    const approvalId = waiting.approval_required?.approval_id;
    assert.ok(approvalId, 'Expected an approval prompt');
    expect((await f.gate.getApproval(owner, approvalId))?.kind).toBe('connect_source');
    expect(step(waiting)).toBeUndefined();
    expect(await f.store.listAccounts()).toEqual([]);
    expect(f.credentials.writes).toEqual([]);
    expect(f.requests).toEqual([]);
  });
});

test('must-hold: OAuth connect confines sign-in to declared hosts and credential keys', async () => {
  await withSources(async (f) => {
    expect((await f.register()).ok).toBe(true);
    f.credentials.writes.length = 0;
    const { reply } = await f.tap(connect());
    const address = setupAddress(reply);
    const auth = f.oauth.descriptor.auth;
    if (auth.kind !== 'oauth2') throw new Error('Expected the OAuth fixture');
    const opened = await openSignIn(f.base, address);
    expect([...address.searchParams.keys()]).toEqual(['token']);
    expect(address.searchParams.get('token')).toBeTruthy();
    expect(opened.provider.origin + opened.provider.pathname).toBe(auth.authUrl);
    expect(opened.provider.searchParams.get('scope')).toBe(auth.scopes.join(' '));
    const challenge = opened.provider.searchParams.get('code_challenge');
    assert.ok(challenge, 'Provider redirect is missing the PKCE challenge');
    expect(opened.provider.searchParams.get('code_challenge_method')).toBe('S256');
    expect(opened.provider.searchParams.get('redirect_uri')).toBe(
      f.base + ENGINE_V1_ROUTES.signInCallback,
    );
    const refusal = await f.callback('unissued-state', { code: callbackCode }, opened.cookie);
    const replay = await fetch(address, { redirect: 'manual' });
    expect(replay.status).toBe(refusal.status);
    expect(replay.headers.get('location')).toBeNull();
    expect(replay.headers.get('set-cookie')).toBeNull();
    expect(await replay.text()).toBe(refusal.text);
    expect(await f.callback(opened.state)).toEqual(refusal);
    expect(await f.store.listAccounts()).toEqual([]);
    expect(f.credentials.writes).toEqual([]);
    expect(f.requests).toEqual([]);
    await fetch(opened.provider);
    const callback = await f.callback(opened.state, { code: callbackCode }, opened.cookie);
    expect(callback.text).not.toBe(refusal.text);
    const accounts = await f.store.listAccounts();
    expect(accounts).toHaveLength(1);
    const account = accounts[0]!;
    expect(account.source).toBe(oauthSource);
    const keys = credentialsFor(account.id);
    expect((await f.credentials.store.get(keys.access))?.secret).toBe(access);
    expect((await f.credentials.store.get(keys.refresh))?.secret).toBe(refresh);
    expect((await f.credentials.store.get(keys.app))?.secret).toBe(clientSecret);
    expect(new Set(f.credentials.writes)).toEqual(new Set(Object.values(keys)));
    expect(f.requests.map(({ path }) => path)).toEqual(['/authorize', '/token']);
    expect(new URLSearchParams(f.requests[1]!.body).get('code')).toBe(callbackCode);
    const encodedApp = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    expect(f.requests[1]?.authorization).toBe(`Basic ${encodedApp}`);
    const writes = [...f.credentials.writes];
    const redirect = await f.tap(connect());
    const redirectOpen = await openSignIn(f.base, setupAddress(redirect.reply));
    const stopped = await f.callback(
      redirectOpen.state,
      { code: 'redirect-me' },
      redirectOpen.cookie,
    );
    expect(stopped).toEqual(refusal);
    expect(f.undeclaredRequests).toEqual([]);
    expect(f.credentials.writes).toEqual(writes);
    expect(await f.store.listAccounts()).toHaveLength(1);
    const cookieValue = opened.cookie.slice(opened.cookie.indexOf('=') + 1);
    await f.assertNoLeak(
      [access, refresh, clientId, clientSecret, opened.state, challenge, cookieValue],
      reply,
      redirect.reply,
      callback,
      refusal,
      stopped,
      accounts,
    );
  });
});

test('must-hold: first pairing stays disconnected, reuses its account and stores only the session', async () => {
  await withSources(
    async (f) => {
      const operation = connect(sessionSource);
      const started = f.nowMs();
      const initial = await f.tap(operation);
      expect(step(initial.reply)).toEqual({ kind: 'show_code', form: 'qr', code: pairing });
      const accounts = await f.store.listAccounts({ source: sessionSource });
      expect(accounts).toHaveLength(1);
      const [unpaired] = accounts;
      assert.ok(unpaired);
      expect(unpaired.status).not.toBe('active');
      const sync = settled(
        await f.gate.manage(owner, {
          action: 'setup',
          op: 'sync_now',
          account_id: unpaired.id,
        }),
      );
      expect(sync.summary).toMatch(/disconnected|not connected|sign-in|reconnect/i);
      expect(f.queueCalls).toEqual([]);
      expect(await f.credentials.store.listKeys()).toEqual([]);
      expect(f.credentials.writes).toEqual([]);

      f.setNow(started + limits.APPROVAL_EXPIRY_MS);
      const reply = await f.tap(operation);
      expect(step(reply.reply)).toEqual({ kind: 'show_code', form: 'qr', code: pairing });
      expect(JSON.stringify(settled(reply.reply).detail ?? {})).not.toContain(pairing);
      expect(f.sessionCalls).toEqual(['begin', 'begin']);
      expect((await f.store.listAccounts()).map(({ id }) => id)).toEqual([unpaired.id]);
      expect(f.credentials.writes).toEqual([]);

      await f.plantHandover(unpaired.id);
      const finished = await f.gate.manage(owner, connect(sessionSource, unpaired.id));
      expect(step(finished)).toEqual({ kind: 'done' });
      expect(f.sessionCalls).toContain('complete');
      expect(f.sessionCalls).toContain('validate');
      const key = `${unpaired.id}.session.session`;
      expect(f.credentials.writes).toEqual([key]);
      expect((await f.credentials.store.get(key))?.secret).toBe(f.session);
      await f.assertNoLeak([f.session], initial.reply, reply.reply, finished);
    },
    {
      runPair: true,
      async freshness() {
        assert.fail('Unpaired account was sent to the queue for syncing');
      },
    },
  );
});

test('must-hold: disconnect revokes credentials and keeps held items readable', async () => {
  await withSources(async (f) => {
    expect((await f.register()).ok).toBe(true);
    const account = await f.seed();
    const a = await f.seedItem(account.id, 'first');
    const b = await f.seedItem(account.id, 'second');
    const keys = credentialsFor(account.id);
    await f.credentials.store.set(keys.access, access);
    await f.credentials.store.set(keys.refresh, refresh, { client_id: clientId });
    await f.credentials.store.set(keys.app, clientSecret);
    const scope = createPrivateReadScope('fixture-reader');
    const read = () =>
      Promise.all([f.store.getItem(scope, a.item_id), f.store.getItem(scope, b.item_id)]);
    const before = await read();
    expect(JSON.stringify(before)).toContain('Held body for first');
    expect(JSON.stringify(before)).toContain('Held body for second');
    const reply = await f.gate.manage(owner, {
      action: 'setup',
      op: 'disconnect_source',
      account_id: account.id,
    });
    settled(reply);
    expect(f.requests.map(({ path }) => path)).toEqual(['/revoke']);
    expect(new URLSearchParams(f.requests[0]!.body).get('token')).toBe(refresh);
    expect(await f.credentials.store.listKeys(account.id)).toEqual([]);
    const disconnected = await f.store.getAccount(account.id);
    expect(disconnected?.status).toBe('paused');
    const after = await read();
    expect(JSON.stringify(after)).toContain('Held body for first');
    expect(JSON.stringify(after)).toContain('Held body for second');
    const sync = settled(
      await f.gate.manage(owner, {
        action: 'setup',
        op: 'sync_now',
        account_id: account.id,
      }),
    );
    expect(sync.summary).toMatch(/reconnect/i);
    expect(f.queueCalls).toEqual([]);
    await f.assertNoLeak([access, refresh, clientSecret], reply, sync, disconnected);
  });
});

test('must-hold: sync now coalesces a running account and tells expired accounts to reconnect', async () => {
  await withSources(async (f) => {
    const account = await f.seed();
    const operation = { action: 'setup', op: 'sync_now', account_id: account.id } as const;
    const first = f.gate.manage(owner, operation);
    await Promise.race([
      f.entered.promise,
      first.then(() => {
        if (!f.queueCalls.length) throw new Error('Sync completed without asking the queue');
      }),
    ]);
    const second = await f.gate.manage(owner, operation);
    expect(settled(second).summary).toMatch(/already syncing|in progress/i);
    expect(f.queueCalls).toHaveLength(1);
    expect(f.queueCalls[0]?.filter?.account_id).toBe(account.id);
    expect(f.queueCalls[0]?.force).toBe(true);
    f.release.resolve({ sources: [], all_fresh: true });
    settled(await first);

    await f.seed('auth_error');
    const expired = settled(await f.gate.manage(owner, operation));
    expect(expired.summary).toMatch(/reconnect/i);
    expect(f.queueCalls).toHaveLength(1);
  });
});

async function sourceFiles() {
  const root = fileURLToPath(new URL('../../src/sources/', import.meta.url));
  try {
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    return Promise.all(
      entries
        .filter((entry) => entry.isFile())
        .map(async (entry) => {
          const file = join(entry.parentPath, entry.name);
          return { file, text: await readFile(file, 'utf8') };
        }),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

test('must-hold: source operations name no connector', async () => {
  const root = new URL('../../../../connectors/', import.meta.url);
  const names = (await readdir(root, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name);
  const violations = [];
  for (const { file, text } of await sourceFiles()) {
    for (const name of names) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const sourceName =
        name.length === 1
          ? new RegExp(`['"\`]${escaped}['"\`]`, 'i')
          : new RegExp(`\\b${escaped}\\b`, 'i');
      if (sourceName.test(text)) violations.push({ file, name });
    }
  }
  expect(violations).toEqual([]);
});

test('must-hold: missing OAuth registration returns the terminal step without writing', async () => {
  await withSources(async (f) => {
    const { reply } = await f.tap(connect());
    expect(step(reply)).toEqual({ kind: 'owner_step', step: 'app_registration_at_terminal' });
    expect(await f.store.listAccounts()).toEqual([]);
    expect(f.credentials.writes).toEqual([]);
    expect(f.requests).toEqual([]);
  });
});

test('must-hold: the secret door accepts terminal input only from the owner CLI', async () => {
  // The actual CLI must prompt on a terminal and post over HTTP. The recorder avoids
  // depending on the L4 daemon to see an absent CLI command on the pre-build head.
  await withTempDir('olympus-sign-in-cli-', async (dir) => {
    const token = 'synthetic-cli-bearer';
    const path = surfaceTokenPath(dir, 'cli');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, token + '\n', { mode: 0o600 });
    const requests: {
      method: string;
      path: string;
      authorization: string | null;
      body: unknown;
    }[] = [];
    const server = bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        requests.push({
          method: request.method,
          path: new URL(request.url).pathname,
          authorization: request.headers.get('authorization'),
          body: await request.json(),
        });
        return Response.json({ ok: true });
      },
    });
    try {
      const entry = fileURLToPath(new URL('../../src/surfaces/cli/main.ts', import.meta.url));
      const argv = [
        process.execPath,
        entry,
        'sign-in',
        oauthSource,
        '--data-dir',
        dir,
        '--port',
        server.url.port,
      ];
      const output = await runTerminal(argv);
      assert.ok(!output.text.includes('Unknown command: sign-in'), 'CLI sign-in command is absent');
      assert.equal(output.code, 0, 'Expected the CLI sign-in command to succeed');
      expect(output.text).not.toContain(clientId);
      expect(output.text).not.toContain(clientSecret);
      expect(requests).toEqual([
        {
          method: 'POST',
          path: '/v1/sign-in/secret',
          authorization: `Bearer ${token}`,
          body: {
            kind: 'oauth_app',
            source: oauthSource,
            client_id: clientId,
            client_secret: clientSecret,
          },
        },
      ]);
    } finally {
      server.stop(true);
    }
  });

  await withSources(async (f) => {
    const surface = await f.issue('mcp');
    f.credentials.writes.length = 0;
    const refused = await f.register(surface);
    expect([401, 403]).toContain(refused.status);
    const refusedText = await refused.text();
    expect(f.credentials.writes).toEqual([]);

    const token = await f.issue('cli');
    const registered = await f.register(token);
    const registeredBody = await registered.json();
    expect(registeredBody).toEqual({ ok: true });
    const records = await Promise.all(
      [...new Set(f.credentials.writes)].map((key) => f.credentials.store.get(key)),
    );
    expect(JSON.stringify(records)).toContain(clientId);
    expect(JSON.stringify(records)).toContain(clientSecret);
    expect(await f.store.listAccounts()).toEqual([]);
    expect(f.requests).toEqual([]);
    await f.assertNoLeak([clientId, clientSecret], refusedText, registeredBody);
  });
});

test('must-hold: callback state is approved and single-use', async () => {
  await withSources(async (f) => {
    expect((await f.register()).ok).toBe(true);
    f.credentials.writes.length = 0;
    const unknown = await f.callback('unissued-state');
    expect(f.requests).toEqual([]);
    expect(f.credentials.writes).toEqual([]);
    expect(await f.store.listAccounts()).toEqual([]);

    const good = await f.tap(connect());
    const chosen = await openSignIn(f.base, setupAddress(good.reply));
    const arrive = () => f.callback(chosen.state, { code: callbackCode }, chosen.cookie);
    const arrivals = await Promise.all([arrive(), arrive()]);
    expect(arrivals.filter((page) => page.text === unknown.text)).toEqual([unknown]);
    expect(arrivals.filter((page) => page.text !== unknown.text)).toHaveLength(1);
    expect(f.requests.map(({ path }) => path)).toEqual(['/token']);
    expect(await f.store.listAccounts()).toHaveLength(1);
    const writes = [...f.credentials.writes];
    expect(await arrive()).toEqual(unknown);
    expect(f.requests).toHaveLength(1);
    expect(f.credentials.writes).toEqual(writes);
  });
});

test('must-hold: callback replies and logs contain no query values', async () => {
  await withSources(async (f) => {
    expect((await f.register()).ok).toBe(true);
    const success = await f.tap(connect());
    const opened = await openSignIn(f.base, setupAddress(success.reply));
    const ok = await f.callback(opened.state, { code: callbackCode }, opened.cookie);
    const rejected = await f.tap(connect());
    const deniedOpen = await openSignIn(f.base, setupAddress(rejected.reply));
    const error = 'synthetic-provider-error-query';
    const errorDescription = 'synthetic-provider-error-description-query';
    const bad = await f.callback(deniedOpen.state, { error }, deniedOpen.cookie);
    const unknown = 'synthetic-unissued-query-state';
    const denied = await f.callback(
      unknown,
      { error, error_description: errorDescription },
      deniedOpen.cookie,
    );
    await f.assertNoLeak(
      [opened.state, deniedOpen.state, callbackCode, error, errorDescription, unknown],
      ok,
      bad,
      denied,
    );
    expect(f.requests.map(({ path }) => path)).toEqual(['/token']);
  });
});

test('must-hold: source operations take callback addresses and paths from composition', async () => {
  const violations = [];
  for (const { file, text } of await sourceFiles()) {
    if (
      /https?:\/\/|\/v1\/sign-in\/(?:callback|open)|\blocalhost\b|\b127\.0\.0\.1\b|\[::1\]/i.test(
        text,
      )
    ) {
      violations.push(file);
    }
  }
  expect(violations).toEqual([]);
});

test('must-hold: CLI sign-in errors keep submitted app values out of the terminal', async () => {
  await withTempDir('olympus-sign-in-refused-', async (dir) => {
    const path = surfaceTokenPath(dir, 'cli');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'synthetic-cli-bearer\n', { mode: 0o600 });
    const requests: unknown[] = [];
    const server = bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const submitted = (await request.json()) as { client_id: string; client_secret: string };
        requests.push(submitted);
        return Response.json(
          {
            error: {
              code: 'forbidden',
              message: `Synthetic refusal: ${submitted.client_id} ${submitted.client_secret}`,
            },
          },
          { status: 403 },
        );
      },
    });
    try {
      const entry = fileURLToPath(new URL('../../src/surfaces/cli/main.ts', import.meta.url));
      const output = await runTerminal([
        process.execPath,
        entry,
        'sign-in',
        oauthSource,
        '--data-dir',
        dir,
        '--port',
        server.url.port,
      ]);
      expect(requests).toEqual([
        {
          kind: 'oauth_app',
          source: oauthSource,
          client_id: clientId,
          client_secret: clientSecret,
        },
      ]);
      expect(output.code).not.toBe(0);
      assert.ok(!output.text.includes(clientId), 'CLI printed the submitted app identifier');
      assert.ok(!output.text.includes(clientSecret), 'CLI printed the submitted app secret');
      expect(output.text).not.toContain('Synthetic refusal');
    } finally {
      server.stop(true);
    }
  });
});

type Terminal = { write(input: string): void; close(): void };
const bun = (
  globalThis as unknown as {
    Bun: {
      serve(options: {
        hostname: string;
        port: number;
        fetch(request: Request): Promise<Response>;
      }): { url: URL; stop(closeConnections: boolean): void };
      spawn(
        argv: string[],
        options: {
          terminal: { data(terminal: Terminal, bytes: Uint8Array): void };
        },
      ): { exited: Promise<number>; terminal: Terminal; kill(): void };
    };
  }
).Bun;

async function runTerminal(argv: string[]) {
  let text = '';
  let promptText = '';
  let sentId = false;
  let sentSecret = false;
  const decoder = new TextDecoder();
  const child = bun.spawn(argv, {
    terminal: {
      data(terminal, bytes) {
        const chunk = decoder.decode(bytes, { stream: true });
        text += chunk;
        promptText += chunk;
        if (!sentId && /(?:client|app)[ _-]*(?:id|identifier)/i.test(promptText)) {
          sentId = true;
          promptText = '';
          terminal.write(clientId + '\r');
        } else if (sentId && !sentSecret && /(?:client|app)[ _-]*secret/i.test(promptText)) {
          sentSecret = true;
          promptText = '';
          terminal.write(clientSecret + '\r');
        }
      },
    },
  });
  const timer = setTimeout(() => child.kill(), limits.HELPER_COMMAND_STALL_MS);
  try {
    const code = await child.exited;
    return { code, text };
  } finally {
    clearTimeout(timer);
    child.terminal.close();
  }
}
