// Door: disconnect race — Gate.manage and engine sign-in HTTP routes.
// Door: both sync checks, failed unlink, successful unlink and fresh pairing — Gate.manage.
import assert from 'node:assert/strict';
import { expect, test } from '../../../../testkit.ts';
import {
  callbackCode,
  connect,
  oauthSource,
  openSignIn,
  owner,
  pairing,
  part,
  sessionDisplayName,
  sessionSource,
  settled,
  setupAddress,
  step,
  withSources,
} from './fixture.ts';

test('must-hold: disconnect wins over a pending reconnect callback', async () => {
  await withSources(
    async (fixture) => {
      expect((await fixture.register()).ok).toBe(true);
      const account = await fixture.seed();
      const approved = await fixture.tap(connect(oauthSource, account.id));
      const { state, cookie } = await openSignIn(fixture.base, setupAddress(approved.reply));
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

test('must-hold: source-wide sync names active and paused accounts', async () => {
  await withSources(
    async (fixture) => {
      const active = await fixture.seed();
      const paused = await fixture.store.upsertAccount({
        id: 'paused-account',
        source: oauthSource,
        part,
        external_account_id: 'external-paused',
        display_name: 'Paused account',
        status: 'paused',
      });
      const result = settled(
        await fixture.gate.manage(owner, {
          action: 'setup',
          op: 'sync_now',
          source: oauthSource,
        }),
      );
      const entries = result.detail?.accounts;
      assert.ok(Array.isArray(entries), 'Sync result did not carry account entries');
      expect(entries.map((entry) => entry.account_id).sort()).toEqual(
        [active.id, paused.id].sort(),
      );
      assert.equal(entries.find((entry) => entry.account_id === active.id)?.outcome, 'done');
      const skipped = entries.find((entry) => entry.account_id === paused.id);
      assert.match(`${skipped?.outcome} ${skipped?.reason}`, /disconnected|not.connected|paused/i);
      expect(fixture.queueCalls.map(({ filter }) => filter?.account_id)).toEqual([active.id]);
    },
    {
      async freshness(filter) {
        return {
          all_fresh: true,
          sources: [
            {
              source: oauthSource,
              part,
              account_id: filter?.account_id ?? null,
              outcome: 'synced',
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
      const account = await fixture.seedSession('active');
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
      expect(result.summary).toMatch(/not unlinked/i);
      expect(await fixture.store.getAccount(account.id)).toEqual(account);
      expect((await fixture.credentials.store.get(key))?.secret).toBe(fixture.session);
      expect(fixture.helperOutput).toEqual(['unlink']);
      await fixture.assertNoLeak([fixture.unlinkFailure], result);
    },
    { failUnlink: true },
  );
});

test('must-hold: fresh pairing reaches the connector helper without a passkey', async () => {
  await withSources(
    async (fixture) => {
      const unpaired = await fixture.seedSession('auth_error');
      const { reply } = await fixture.tap(connect(sessionSource, unpaired.id));
      expect(fixture.helperOutput).toEqual(['pair']);
      expect(step(reply)).toEqual({ kind: 'show_code', form: 'qr', code: pairing });
      expect(await fixture.store.listAccounts()).toEqual([unpaired]);
      expect(fixture.credentials.writes).toEqual([]);
    },
    { runPair: true },
  );
});

test('must-hold: session disconnect gives the fixed remove-device instruction', async () => {
  await withSources(async (fixture) => {
    const account = await fixture.seedSession('active');
    await fixture.credentials.store.set(`${account.id}.session.session`, fixture.session);
    const result = settled(
      await fixture.gate.manage(owner, {
        action: 'setup',
        op: 'disconnect_source',
        account_id: account.id,
      }),
    );

    expect(result.summary).toBe(
      `Disconnected ${sessionDisplayName} here, held items stay searchable, and if the app still ` +
        'lists this device, remove it there.',
    );
    expect(fixture.helperOutput).toEqual(['unlink']);
    expect(await fixture.credentials.store.listKeys(account.id)).toEqual([]);
    expect((await fixture.store.getAccount(account.id))?.status).toBe('paused');
  });
});
