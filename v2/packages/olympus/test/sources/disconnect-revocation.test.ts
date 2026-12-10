// Door for confirmed, rejected, timed-out and undeclared revocation: Gate.manage.
import assert from 'node:assert/strict';
import { test } from '../../../../testkit.ts';
import { type Revocation, owner, settled, withSources } from './fixture.ts';

async function disconnect(revocation: Revocation) {
  await withSources(
    async (f) => {
      const account = await f.seed();
      const accessKey = `${account.id}.oauth.access_token`;
      const refreshKey = `${account.id}.oauth.refresh_token`;
      const clientKey = `${account.id}.oauth.client_secret`;
      await f.credentials.store.set(accessKey, 'held-access');
      await f.credentials.store.set(refreshKey, 'held-refresh');
      await f.credentials.store.set(clientKey, 'held-client-secret');
      const reply = settled(
        await f.gate.manage(owner, {
          action: 'setup',
          op: 'disconnect_source',
          account_id: account.id,
        }),
      );
      assert.deepEqual(await f.credentials.store.listKeys(account.id), []);
      assert.equal((await f.store.getAccount(account.id))?.status, 'paused');
      assert.deepEqual(
        f.requests.map(({ path }) => path),
        revocation === 'undeclared' ? [] : ['/revoke'],
      );
      if (revocation === 'confirmed') {
        assert.match(reply.summary, /revoked|withdrawn|confirm(?:ed|s)/i);
        assert.doesNotMatch(reply.summary, /unconfirmed|not confirmed|could not confirm/i);
      } else {
        assert.match(reply.summary, /\b(?:here|local(?:ly)?)\b/i);
        assert.match(reply.summary, /(?:unconfirmed|not confirmed|could not confirm)/i);
        assert.match(reply.summary, /remove .*access.*settings/i);
      }
      await f.assertNoLeak(
        ['held-access', 'held-refresh', 'held-client-secret', 'synthetic revocation rejected'],
        reply,
      );
    },
    { revocation },
  );
}

test('must-hold: disconnect reports confirmed provider revocation', async () => {
  await disconnect('confirmed');
});

test('must-hold: disconnect removes local sign-in when revocation fails', async () => {
  await disconnect('failed');
});

test('must-hold: disconnect removes local sign-in when revocation times out', async () => {
  await disconnect('timed out');
});

test('must-hold: disconnect removes local sign-in when revocation is undeclared', async () => {
  await disconnect('undeclared');
});
