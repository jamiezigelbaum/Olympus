// Doors: approval expiry and disconnect race — Gate.manage and engine sign-in HTTP routes.
// Doors: per-account sync, failed unlink and fresh pairing — Gate.manage.
import assert from 'node:assert/strict';
import { expect, test } from '../../../../testkit.ts';
import {
  callbackCode,
  connect,
  type Fixture,
  oauthSource,
  owner,
  pairing,
  part,
  sessionSource,
  settled,
  setupAddress,
  step,
  withSources,
} from './fixture.ts';

async function registerApp(fixture: Fixture) {
  const response = await fixture.register();
  assert.ok(response.ok, `Engine sign-in secret route returned HTTP ${response.status}`);
}

async function openSignIn(fixture: Fixture, reply: Awaited<ReturnType<Fixture['gate']['manage']>>) {
  const address = setupAddress(reply);
  assert.equal(address.origin, new URL(fixture.base).origin);
  const response = await fetch(address, { redirect: 'manual' });
  const location = response.headers.get('location');
  assert.ok(location, 'Engine sign-in open route did not redirect');
  const provider = new URL(location);
  const state = provider.searchParams.get('state');
  assert.ok(state, 'Provider redirect is missing the callback state');
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie, 'Engine sign-in open route did not set a browser cookie');
  return { state, cookie };
}

test('must-hold: callback expires with the approval that began it', async () => {
  await withSources(async (fixture) => {
    await registerApp(fixture);
    const approved = await fixture.tap(connect(), (expiry) => fixture.setNow(expiry - 1));
    const { state, cookie } = await openSignIn(fixture, approved.reply);
    const params = { code: callbackCode };
    const refusal = await fixture.callback('unissued-state', params, cookie);
    fixture.credentials.writes.length = 0;

    // Move the fixture clock half a second past the approval's own expiry.
    const halfSecondMs = 500;
    fixture.setNow(approved.expires + halfSecondMs);
    const late = await fixture.callback(state, params, cookie);

    expect(fixture.requests).toEqual([]);
    expect(fixture.credentials.writes).toEqual([]);
    expect(await fixture.store.listAccounts()).toEqual([]);
    expect(late).toEqual(refusal);
  });
});

test('must-hold: disconnect wins over a pending reconnect callback', async () => {
  await withSources(
    async (fixture) => {
      await registerApp(fixture);
      const account = await fixture.seed();
      const approved = await fixture.tap(connect(oauthSource, account.id));
      const { state, cookie } = await openSignIn(fixture, approved.reply);
      const params = { code: callbackCode };
      const refusal = await fixture.callback('unissued-state', params, cookie);
      const callback = fixture.callback(state, params, cookie);
      try {
        await Promise.race([
          fixture.tokenEntered.promise,
          callback.then(() =>
            assert.fail('Callback returned before the provider received the code'),
          ),
        ]);
        await fixture.gate.manage(owner, {
          action: 'setup',
          op: 'disconnect_source',
          account_id: account.id,
        });
        expect((await fixture.store.getAccount(account.id))?.status).toBe('paused');
        fixture.credentials.writes.length = 0;
        fixture.tokenRelease.resolve();

        const page = await callback;
        expect(fixture.credentials.writes).toEqual([]);
        expect(await fixture.credentials.store.listKeys(account.id)).toEqual([]);
        expect((await fixture.store.getAccount(account.id))?.status).toBe('paused');
        expect(page).toEqual(refusal);
      } finally {
        fixture.tokenRelease.resolve();
        await callback;
      }
    },
    { holdToken: true },
  );
});

test('must-hold: sync now reports the queue outcome for each account', async () => {
  const slowId = 'slow-account';
  await withSources(
    async (fixture) => {
      const fast = await fixture.seed();
      await fixture.store.upsertAccount({
        id: slowId,
        source: oauthSource,
        part,
        external_account_id: 'external-slow',
        display_name: 'Slow account',
        status: 'active',
      });
      const result = settled(
        await fixture.gate.manage(owner, {
          action: 'setup',
          op: 'sync_now',
          source: oauthSource,
        }),
      );
      expect(result.summary).not.toMatch(/completed for 2 accounts/i);
      const entries = result.detail?.accounts;
      assert.ok(Array.isArray(entries), 'Sync result did not carry account entries');
      expect(entries).toHaveLength(2);
      expect(entries.find((entry) => entry.account_id === fast.id)?.outcome).toBe('done');
      expect(entries.find((entry) => entry.account_id === slowId)?.outcome).toBe('timed_out');
    },
    {
      async freshness(filter) {
        const accountId = filter?.account_id;
        assert.ok(accountId, 'Queue was not given an account');
        const timedOut = accountId === slowId;
        return {
          all_fresh: !timedOut,
          sources: [
            {
              source: oauthSource,
              part,
              account_id: accountId,
              outcome: timedOut ? 'timed_out' : 'synced',
              checked_at: 1,
              items_emitted: 0,
            },
          ],
        };
      },
    },
  );
});

test('must-hold: unlink failure leaves the account connected', async () => {
  await withSources(
    async (fixture) => {
      const account = await fixture.store.upsertAccount({
        id: 'paired-account',
        source: sessionSource,
        part,
        external_account_id: 'external-pairing',
        display_name: 'Paired account',
        status: 'active',
      });
      const key = `${account.id}.session.session`;
      await fixture.credentials.store.set(key, fixture.session);
      const result = settled(
        await fixture.gate.manage(owner, {
          action: 'setup',
          op: 'disconnect_source',
          account_id: account.id,
        }),
      );

      expect(fixture.sessionCalls).toEqual(['unlink']);
      expect(await fixture.store.getAccount(account.id)).toEqual(account);
      expect((await fixture.credentials.store.get(key))?.secret).toBe(fixture.session);
      expect(result.summary).toMatch(/not unlinked/i);
      await fixture.assertNoLeak([fixture.unlinkFailure], result);
    },
    { failUnlink: true },
  );
});

test('must-hold: fresh pairing reaches the connector helper without a passkey', async () => {
  await withSources(
    async (fixture) => {
      const { reply } = await fixture.tap(connect(sessionSource));
      expect(fixture.helperOutput).toEqual(['pair']);
      expect(step(reply)).toEqual({ kind: 'show_code', form: 'qr', code: pairing });
      expect(await fixture.store.listAccounts()).toEqual([]);
      expect(fixture.credentials.writes).toEqual([]);
    },
    { runPair: true },
  );
});
