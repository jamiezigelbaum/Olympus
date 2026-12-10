// Doors: Gate.manage begins and finishes pairing. Engine sign-in HTTP routes open and finish OAuth.
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { expect, test } from '../../../../testkit.ts';
import {
  connect,
  limits,
  oauthSource,
  openSignIn,
  owner,
  pairing,
  sessionSource,
  settled,
  setupAddress,
  step,
  turn,
  withSources,
  type Fixture,
} from './fixture.ts';

async function beginOAuth(fixture: Fixture, accountId?: string) {
  const { reply } = await fixture.tap(connect(oauthSource, accountId));
  return setupAddress(reply);
}

async function finishOAuth(fixture: Fixture, opened: Awaited<ReturnType<typeof openSignIn>>) {
  return fixture.callback(opened.state, undefined, opened.cookie);
}

async function beginPairing(fixture: Fixture, accountId: string) {
  const operation = connect(sessionSource, accountId);
  const { reply } = await fixture.tap(operation);
  expect(step(reply)).toEqual({ kind: 'show_code', form: 'qr', code: pairing });
  return operation;
}

test('must-hold: sign-in finishes one millisecond before its deadline', async () => {
  await withSources(async (fixture) => {
    assert.ok((await fixture.register()).ok);
    const started = fixture.nowMs();
    const address = await beginOAuth(fixture);
    const opened = await openSignIn(fixture.base, address);
    const refusal = await fixture.callback('unissued-state', undefined, opened.cookie);
    fixture.setNow(started + limits.APPROVAL_EXPIRY_MS - 1);
    expect(await finishOAuth(fixture, opened)).not.toEqual(refusal);
    expect(fixture.requests.map(({ path }) => path)).toEqual(['/token']);
    const accounts = await fixture.store.listAccounts({ source: oauthSource });
    expect(accounts.map(({ status }) => status)).toEqual(['active']);
  });

  await withSources(async (fixture) => {
    const account = await fixture.seedSession('auth_error');
    const started = fixture.nowMs();
    const operation = await beginPairing(fixture, account.id);
    await fixture.plantHandover(account.id);
    fixture.setNow(started + limits.APPROVAL_EXPIRY_MS - 1);
    const finished = await fixture.gate.manage(owner, operation);
    expect(step(finished)).toEqual({ kind: 'done' });
    expect((await fixture.store.getAccount(account.id))?.status).toBe('active');
  });
});

test('must-hold: sign-in at its deadline writes nothing', async () => {
  await withSources(async (fixture) => {
    assert.ok((await fixture.register()).ok);
    const started = fixture.nowMs();
    const opened = await openSignIn(fixture.base, await beginOAuth(fixture));
    const refusal = await fixture.callback('unissued-state', undefined, opened.cookie);
    fixture.credentials.writes.length = 0;
    fixture.setNow(started + limits.APPROVAL_EXPIRY_MS);
    expect(await finishOAuth(fixture, opened)).toEqual(refusal);
    expect(fixture.requests).toEqual([]);
    expect(fixture.credentials.writes).toEqual([]);
    expect(await fixture.store.listAccounts()).toEqual([]);
  });

  await withSources(async (fixture) => {
    const account = await fixture.seedSession('auth_error');
    const started = fixture.nowMs();
    const operation = await beginPairing(fixture, account.id);
    await fixture.plantHandover(account.id);
    fixture.setNow(started + limits.APPROVAL_EXPIRY_MS);
    const late = settled(await fixture.gate.manage(owner, operation));
    assert.ok(late.approval_required);
    expect(fixture.sessionCalls).toEqual(['begin']);
    expect(fixture.credentials.writes).toEqual([]);
    expect(await fixture.store.getAccount(account.id)).toEqual(account);
  });

  await withSources(
    async (fixture) => {
      assert.ok((await fixture.register()).ok);
      const started = fixture.nowMs();
      const opened = await openSignIn(fixture.base, await beginOAuth(fixture));
      const refusal = await fixture.callback('unissued-state', undefined, opened.cookie);
      fixture.credentials.writes.length = 0;
      const end = started + limits.APPROVAL_EXPIRY_MS;
      fixture.setNow(end - 1);
      const pending = finishOAuth(fixture, opened);
      try {
        await Promise.race([
          fixture.tokenEntered.promise,
          pending.then(() =>
            assert.fail('Callback returned before the provider received the code'),
          ),
        ]);
        fixture.setNow(end);
        fixture.tokenRelease.resolve();
        expect(await pending).toEqual(refusal);
        expect(fixture.requests.map(({ path }) => path)).toEqual(['/token']);
        expect(fixture.credentials.writes).toEqual([]);
        expect(await fixture.store.listAccounts()).toEqual([]);
      } finally {
        fixture.tokenRelease.resolve();
        await pending;
      }
    },
    { holdToken: true },
  );
});

test('must-hold: open, check and unfinished pairing never extend sign-in', async () => {
  await withSources(async (fixture) => {
    assert.ok((await fixture.register()).ok);
    const started = fixture.nowMs();
    const address = await beginOAuth(fixture);
    const end = started + limits.APPROVAL_EXPIRY_MS;
    fixture.setNow(end - 1);
    const opened = await openSignIn(fixture.base, address);
    const refusal = await fixture.callback('unissued-state', undefined, opened.cookie);
    fixture.credentials.writes.length = 0;
    fixture.setNow(end);
    expect(await finishOAuth(fixture, opened)).toEqual(refusal);
    expect(fixture.requests).toEqual([]);
    expect(fixture.credentials.writes).toEqual([]);
    expect(await fixture.store.listAccounts()).toEqual([]);
  });

  await withSources(async (fixture) => {
    const account = await fixture.seedSession('auth_error');
    const started = fixture.nowMs();
    const operation = await beginPairing(fixture, account.id);
    const end = started + limits.APPROVAL_EXPIRY_MS;
    fixture.setNow(end - 1);
    const check = await fixture.gate.checkApproval(owner, { verb: 'manage', operation, turn });
    expect(check).toBeNull();
    expect(fixture.sessionCalls).toEqual(['begin']);
    const waiting = await fixture.gate.manage(owner, operation);
    expect(step(waiting)).toEqual({ kind: 'show_code', form: 'qr', code: pairing });
    expect(fixture.sessionCalls).toEqual(['begin', 'complete']);
    expect(fixture.credentials.writes).toEqual([]);
    await fixture.plantHandover(account.id);
    fixture.setNow(end);
    const late = settled(await fixture.gate.manage(owner, operation));
    assert.ok(late.approval_required);
    expect(fixture.sessionCalls).toEqual(['begin', 'complete']);
    expect(fixture.credentials.writes).toEqual([]);
    expect(await fixture.store.getAccount(account.id)).toEqual(account);
  });
});

test('must-hold: a newer sign-in invalidates the old open token and callback state', async () => {
  const attempts: Array<{
    reconnect: boolean;
    oldOpenRefused: boolean;
    oldCallbackRefused: boolean;
    requests: string[];
    unchangedAccount: boolean;
    wroteCredentials: boolean;
  }> = [];
  for (const reconnect of [false, true]) {
    await withSources(async (fixture) => {
      assert.ok((await fixture.register()).ok);
      const account = reconnect ? await fixture.seed() : undefined;
      const unused = await beginOAuth(fixture, account?.id);
      const old = await beginOAuth(fixture, account?.id);
      const opened = await openSignIn(fixture.base, old);
      const latest = await beginOAuth(fixture, account?.id);
      const unknownOpen = new URL(unused);
      unknownOpen.searchParams.set('token', 'unissued-open-token');
      const refusal = await fixture.callback('unissued-state', undefined, opened.cookie);
      fixture.credentials.writes.length = 0;
      const noRedirect = { redirect: 'manual' } as const;
      const openRefusal = await fetch(unknownOpen, noRedirect);
      const oldOpen = await fetch(unused, noRedirect);
      const oldCallback = await finishOAuth(fixture, opened);
      const oldPage = { status: oldOpen.status, text: await oldOpen.text() };
      const fixedPage = { status: openRefusal.status, text: await openRefusal.text() };
      const current = await openSignIn(fixture.base, latest);
      attempts.push({
        reconnect,
        oldOpenRefused: oldPage.status === fixedPage.status && oldPage.text === fixedPage.text,
        oldCallbackRefused:
          oldCallback.status === refusal.status && oldCallback.text === refusal.text,
        requests: fixture.requests.map(({ path }) => path),
        unchangedAccount: isDeepStrictEqual(
          await fixture.store.listAccounts(),
          account ? [account] : [],
        ),
        wroteCredentials: fixture.credentials.writes.length > 0,
      });
      expect(await finishOAuth(fixture, current)).not.toEqual(refusal);
    });
  }
  expect(attempts).toEqual(
    [false, true].map((reconnect) => ({
      reconnect,
      oldOpenRefused: true,
      oldCallbackRefused: true,
      requests: [],
      unchangedAccount: true,
      wroteCredentials: false,
    })),
  );
});
