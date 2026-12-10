// Doors: Gate.manage for pairing; Gate.manage and sign-in HTTP routes for OAuth.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { test } from '../../../../testkit.ts';
import {
  connect,
  type Fixture,
  oauthSource,
  openSignIn,
  owner,
  sessionSource,
  setupAddress,
  step,
  withSources,
} from './fixture.ts';

async function snapshot(fixture: Fixture) {
  const credentials = await Promise.all(
    [...(await fixture.credentials.store.listKeys())].sort().map(async (key) => {
      const record = await fixture.credentials.store.get(key);
      assert.ok(record);
      const hash = createHash('sha256').update(record.secret).digest('hex');
      return { key, hash, metadata: record.metadata };
    }),
  );
  return { credentials, accounts: await fixture.store.listAccounts() };
}

async function prepareOAuth(fixture: Fixture, reconnect: boolean) {
  assert.ok((await fixture.register()).ok);
  const account = reconnect ? await fixture.seed() : undefined;
  if (account) {
    await fixture.credentials.store.set(`${account.id}.oauth.access_token`, 'old-access');
    await fixture.credentials.store.set(`${account.id}.oauth.refresh_token`, 'old-refresh');
    await fixture.credentials.store.set(`${account.id}.oauth.client_secret`, 'old-client-secret');
  }
  const operation = connect(oauthSource, account?.id);
  return async () => {
    const begun = await fixture.tap(operation);
    const opened = await openSignIn(fixture.base, setupAddress(begun.reply));
    const refused = await fixture.callback('unissued-state', undefined, opened.cookie);
    const page = await fixture.callback(opened.state, undefined, opened.cookie);
    return page.text !== refused.text;
  };
}

async function preparePairing(fixture: Fixture, reconnect: boolean) {
  const account = await fixture.seedSession(reconnect ? 'active' : 'auth_error');
  if (reconnect) {
    await fixture.credentials.store.set(`${account.id}.session.session`, 'old-session');
  }
  const operation = connect(sessionSource, account.id);
  await fixture.plantHandover(account.id);
  return async () => {
    const { reply } = await fixture.tap(operation);
    assert.equal(step(reply)?.kind, 'show_code');
    const finished = await fixture.gate.manage(owner, operation);
    return (
      finished.status === 'done' && finished.action === 'setup' && finished.sign_in?.kind === 'done'
    );
  };
}

async function prepareFirstPairing(fixture: Fixture) {
  return async () => {
    const { reply } = await fixture.tap(connect(sessionSource));
    assert.equal(step(reply)?.kind, 'show_code');
    const pendingId = fixture.pairingAccountIds.at(-1);
    assert.ok(pendingId);
    await fixture.plantHandover(pendingId);
    const finished = await fixture.gate.manage(owner, connect(sessionSource, pendingId));
    return step(finished)?.kind === 'done';
  };
}

test('must-hold: every failed connect and reconnect write preserves accounts and credentials', async () => {
  const failures: string[] = [];
  for (const prepare of [prepareOAuth, preparePairing, prepareFirstPairing]) {
    const modes = prepare === prepareFirstPairing ? [false] : [false, true];
    for (const reconnect of modes) {
      const scenario = `${prepare.name} ${reconnect ? 'reconnect' : 'connect'}`;
      const writes: string[] = [];
      let beforeWrite: ((step: string) => void) | undefined;
      const options = { beforeWrite: (step: string) => beforeWrite?.(step) };
      await withSources(async (fixture) => {
        const run = await prepare(fixture, reconnect);
        beforeWrite = (step) => writes.push(step);
        try {
          assert.ok(await run(), `${scenario} must succeed before injecting faults`);
          assert.notDeepEqual(writes, [], `${scenario} must reach the write boundaries`);
        } catch (error) {
          failures.push(`${scenario} positive control: ${error}`);
        } finally {
          beforeWrite = undefined;
        }
      }, options);

      for (const [index, target] of writes.entries()) {
        await withSources(async (fixture) => {
          const run = await prepare(fixture, reconnect);
          const before = await snapshot(fixture);
          if (prepare === prepareFirstPairing) assert.deepEqual(before.accounts, []);
          const fault = new Error('injected write fault');
          const observed: string[] = [];
          let hit = false;
          beforeWrite = (step) => {
            observed.push(step);
            if (observed.length - 1 === index) {
              hit = true;
              throw fault;
            }
          };
          try {
            const completed = await run().catch((error: unknown) => {
              if (!hit) throw error;
              return false;
            });
            assert.deepEqual(observed.slice(0, index + 1), writes.slice(0, index + 1));
            assert.ok(hit, 'the selected write was reached');
            const after = await snapshot(fixture);
            assert.ok(isDeepStrictEqual(after, before), 'stored state changed');
            assert.equal(completed, false, 'sign-in reported success after a failed write');
          } catch (error) {
            failures.push(`${scenario} write ${index + 1} (${target}): ${error}`);
          } finally {
            beforeWrite = undefined;
          }
        }, options);
      }
    }
  }
  assert.deepEqual(failures, []);
});
