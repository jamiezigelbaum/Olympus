// Doors: (a), (c), (d), (e), (g) Gate.manage; (b) Gate.manage and callback HTTP;
// (h) CLI process and secret HTTP; (i), (j) callback HTTP after Gate.manage.
// (f), (k) inspect the owned source tree. Round two CLI error case: CLI process and secret HTTP.
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, withTempDir } from '../../../../testkit.ts';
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
  owner,
  pairing,
  part,
  refresh,
  sessionSource,
  settled,
  setupAddress,
  step,
  withSources,
} from './fixture.ts';

function state(address: URL): string {
  const value = address.searchParams.get('state');
  if (!value) throw new Error('Sign-in address did not carry a state');
  return value;
}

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
    await assert.rejects(f.gate.manage(guest, operation), { code: 'forbidden' });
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
    expect(address.origin + address.pathname).toBe(auth.authUrl);
    expect(address.searchParams.get('scope')).toBe(auth.scopes.join(' '));
    expect(address.searchParams.get('code_challenge')).toBeTruthy();
    expect(address.searchParams.get('code_challenge_method')).toBe('S256');
    expect(address.searchParams.get('redirect_uri')).toBe(f.base + '/v1/sign-in/callback');
    expect(await f.store.listAccounts()).toEqual([]);
    expect(f.credentials.writes).toEqual([]);
    expect(f.requests).toEqual([]);
    await fetch(address);
    const callback = await f.callback(state(address));
    expect(callback.status).toBe(200);
    const accounts = await f.store.listAccounts();
    expect(accounts).toHaveLength(1);
    const account = accounts[0]!;
    expect(account.source).toBe(oauthSource);
    const keys = credentialsFor(account.id);
    expect((await f.credentials.store.get(keys.access))?.secret).toBe(access);
    expect((await f.credentials.store.get(keys.refresh))?.secret).toBe(refresh);
    expect(new Set(f.credentials.writes)).toEqual(new Set(Object.values(keys)));
    expect(f.requests.map(({ path }) => path)).toEqual(['/authorize', '/token']);
    expect(new URLSearchParams(f.requests[1]!.body).get('code')).toBe(callbackCode);
    const writes = [...f.credentials.writes];
    const redirect = await f.tap(connect());
    const redirectState = state(setupAddress(redirect.reply));
    const stopped = await f.callback(redirectState, { code: 'redirect-me' });
    expect(f.undeclaredRequests).toEqual([]);
    expect(f.credentials.writes).toEqual(writes);
    expect(await f.store.listAccounts()).toHaveLength(1);
    await f.assertNoLeak([access, refresh, clientSecret], reply, callback, stopped, accounts);
  });
});

test('must-hold: custom pairing stores the session through the connector session store', async () => {
  await withSources(async (f) => {
    const reply = await f.tap(connect(sessionSource));
    expect(step(reply.reply)).toEqual({ kind: 'show_code', form: 'qr', code: pairing });
    expect(JSON.stringify(settled(reply.reply).detail ?? {})).not.toContain(pairing);
    expect(f.sessionCalls[0]).toBe('begin');
    expect(await f.store.listAccounts()).toEqual([]);
    expect(f.credentials.writes).toEqual([]);

    // A reconnect has a known account folder in which the stand-in bridge can hand over status.
    const known = await f.store.upsertAccount({
      id: 'fixture-chat-account',
      source: sessionSource,
      part,
      external_account_id: 'paired-account',
      display_name: 'Fixture chat',
      status: 'auth_error',
    });
    const reconnect = await f.tap(connect(sessionSource, known.id));
    expect(step(reconnect.reply)?.kind).toBe('show_code');
    await f.plantHandover(known.id);
    const finished = await f.gate.manage(owner, connect(sessionSource, known.id));
    expect(step(finished)).toEqual({ kind: 'done' });
    expect(f.sessionCalls).toContain('complete');
    expect(f.sessionCalls).toContain('validate');
    const key = `${known.id}.session.session`;
    expect(f.credentials.writes).toEqual([key]);
    expect((await f.credentials.store.get(key))?.secret).toBe(f.session);
    await f.assertNoLeak([f.session], reply.reply, reconnect.reply, finished);
  });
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

test('must-hold: callback state is approved, single-use and expires with the approval', async () => {
  await withSources(async (f) => {
    expect((await f.register()).ok).toBe(true);
    f.credentials.writes.length = 0;
    const unknown = await f.callback('unissued-state');
    const old = await f.tap(connect());
    f.expire(old.expires);
    expect(await f.callback(state(setupAddress(old.reply)))).toEqual(unknown);
    expect(f.requests).toEqual([]);
    expect(f.credentials.writes).toEqual([]);
    expect(await f.store.listAccounts()).toEqual([]);

    const good = await f.tap(connect());
    const chosen = state(setupAddress(good.reply));
    const arrivals = await Promise.all([f.callback(chosen), f.callback(chosen)]);
    expect(arrivals.filter((page) => page.text === unknown.text)).toEqual([unknown]);
    expect(arrivals.filter((page) => page.text !== unknown.text)).toHaveLength(1);
    expect(f.requests.map(({ path }) => path)).toEqual(['/token']);
    expect(await f.store.listAccounts()).toHaveLength(1);
    const writes = [...f.credentials.writes];
    expect(await f.callback(chosen)).toEqual(unknown);
    expect(f.requests).toHaveLength(1);
    expect(f.credentials.writes).toEqual(writes);
  });
});

test('must-hold: callback replies and logs contain no query values', async () => {
  await withSources(async (f) => {
    expect((await f.register()).ok).toBe(true);
    const success = await f.tap(connect());
    const approvedState = state(setupAddress(success.reply));
    const ok = await f.callback(approvedState);
    const rejected = await f.tap(connect());
    const rejectedState = state(setupAddress(rejected.reply));
    const error = 'synthetic-provider-error-query';
    const errorDescription = 'synthetic-provider-error-description-query';
    const bad = await f.callback(rejectedState, { error, error_description: errorDescription });
    const unknown = 'synthetic-unissued-query-state';
    const denied = await f.callback(unknown);
    await f.assertNoLeak(
      [approvedState, rejectedState, callbackCode, error, errorDescription, unknown],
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
    if (/https?:\/\/|\/v1\/sign-in\/callback|\blocalhost\b|\b127\.0\.0\.1\b|\[::1\]/i.test(text)) {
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
