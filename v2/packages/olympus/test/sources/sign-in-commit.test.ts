// Doors for all three matrices: Gate.manage and the engine's sign-in open and callback HTTP routes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { test } from '../../../../testkit.ts';
import { EngineApiError, type GateCaller } from '../../src/contracts.ts';
import {
  connect,
  type Fixture,
  limits,
  oauthSource,
  owner,
  sessionSource,
  type SourceDoor,
  step,
  withSources,
} from './fixture.ts';

const dashboard: GateCaller = {
  token: { ...owner.token, surface: 'dashboard' },
  turn: null,
  unlock: { unlocked: true, fresh_touch: true },
};
type Phase = 'begin' | 'open' | 'finish';
type Call = SourceDoor & { readonly phase: Phase };
type Fault = 'throw' | 'stall' | 'expire' | 'replace' | 'disconnect';
type Flow = { readonly kind: 'oauth' | 'pairing'; readonly reconnect: boolean };

const flows: readonly Flow[] = [
  { kind: 'oauth', reconnect: false },
  { kind: 'oauth', reconnect: true },
  { kind: 'pairing', reconnect: false },
  { kind: 'pairing', reconnect: true },
];

async function snapshot(f: Fixture) {
  const keys = [...(await f.credentials.store.listKeys())].sort();
  const credentials = await Promise.all(
    keys.map(async (key) => {
      const record = await f.credentials.store.get(key);
      assert.ok(record);
      return {
        key,
        digest: createHash('sha256').update(record.secret).digest('hex'),
        metadata: record.metadata,
      };
    }),
  );
  return { accounts: await f.store.listAccounts(), credentials };
}

type Snapshot = Awaited<ReturnType<typeof snapshot>>;

function comparable(state: Snapshot, before: Snapshot) {
  const identities = new Map(
    state.accounts
      .filter((account) => !before.accounts.some(({ id }) => id === account.id))
      .map(({ id }, index) => [id, `new account ${index}`]),
  );
  const stableAccount = ({ created_at, updated_at, ...account }: Snapshot['accounts'][number]) =>
    account;
  const encodedChange = <T>(old: readonly T[], current: readonly T[]) => ({
    removed: old.filter((entry) => !current.some((other) => isDeepStrictEqual(entry, other))),
    added: current.filter((entry) => !old.some((other) => isDeepStrictEqual(entry, other))),
  });
  let encoded = JSON.stringify({
    accounts: encodedChange(before.accounts.map(stableAccount), state.accounts.map(stableAccount)),
    credentials: encodedChange(before.credentials, state.credentials),
  });
  for (const [actual, stable] of identities) encoded = encoded.replaceAll(actual, stable);
  return JSON.parse(encoded) as unknown;
}

async function prepare(f: Fixture, flow: Flow) {
  const source = flow.kind === 'oauth' ? oauthSource : sessionSource;
  let id: string | undefined;
  if (flow.kind === 'oauth') assert.ok((await f.register()).ok);
  if (flow.reconnect) {
    const account = flow.kind === 'oauth' ? await f.seed() : await f.seedSession('active');
    id = account.id;
    const keys =
      flow.kind === 'oauth'
        ? ['oauth.access_token', 'oauth.refresh_token', 'oauth.client_secret']
        : ['session.session'];
    for (const key of keys) await f.credentials.store.set(`${id}.${key}`, `working-${key}`);
  }
  const operation = connect(source, id);
  const refusal = await f.callback('unissued-state');
  const before = await snapshot(f);
  if (!flow.reconnect) assert.deepEqual(before.accounts, []);
  return { source, id, operation, refusal, before };
}

function typedRefusal(error: unknown): boolean {
  return error instanceof EngineApiError;
}

async function runSignIn(
  f: Fixture,
  setup: Awaited<ReturnType<typeof prepare>>,
  mark: (phase: Phase) => void,
) {
  let targetId = setup.id;
  let address: string | undefined;
  let browser: { state: string; cookie: string } | undefined;
  let offer = false;
  let completed = false;
  let refused = false;
  let error: unknown;
  try {
    mark('begin');
    const begin = await f.gate.manage(dashboard, setup.operation);
    const next = step(begin);
    offer = next?.kind === 'open_address' || next?.kind === 'show_code';
    refused = !offer;
    if (next?.kind === 'open_address') {
      address = next.address;
      mark('open');
      const opened = await fetch(address, { redirect: 'manual', headers: { connection: 'close' } });
      const location = opened.headers.get('location');
      const cookie = opened.headers.get('set-cookie')?.split(';')[0];
      const state = location ? new URL(location).searchParams.get('state') : null;
      const pageText = await opened.text();
      if (state && cookie) {
        browser = { state, cookie };
        mark('finish');
        const page = await f.callback(state, undefined, cookie);
        refused = isDeepStrictEqual(page, setup.refusal);
        completed = !refused;
      } else {
        const unknown = new URL(address);
        unknown.searchParams.set('token', 'unissued-open-token');
        const fixed = await fetch(unknown, {
          redirect: 'manual',
          headers: { connection: 'close' },
        });
        refused = opened.status === fixed.status && (await fixed.text()) === pageText;
      }
    }
    if (next?.kind === 'show_code') {
      targetId ??= f.pairingAccountIds.at(-1);
      if (!targetId) return { targetId, offer, completed, refused, address, browser, error };
      await f.plantHandover(targetId);
      mark('finish');
      const finish = await f.gate.manage(owner, connect(setup.source, targetId));
      completed = step(finish)?.kind === 'done';
      refused =
        finish.status === 'done' && finish.action === 'setup' && Boolean(finish.approval_required);
    }
  } catch (caught) {
    error = caught;
    refused = typedRefusal(caught);
  }
  if (setup.source === sessionSource) targetId ??= f.pairingAccountIds.at(0);
  return { targetId, offer, completed, refused, address, browser, error };
}

async function proveEnded(
  f: Fixture,
  setup: Awaited<ReturnType<typeof prepare>>,
  attempt: Awaited<ReturnType<typeof runSignIn>>,
) {
  const before = await snapshot(f);
  const requestCount = f.requests.length;
  if (attempt.browser) {
    const { state, cookie } = attempt.browser;
    assert.deepEqual(await f.callback(state, undefined, cookie), setup.refusal);
  }
  if (attempt.address) {
    const original = new URL(attempt.address);
    const unknown = new URL(original);
    unknown.searchParams.set('token', 'unissued-open-token');
    const used = await fetch(original, { redirect: 'manual', headers: { connection: 'close' } });
    const fixed = await fetch(unknown, { redirect: 'manual', headers: { connection: 'close' } });
    assert.equal(used.status, fixed.status);
    assert.equal(await used.text(), await fixed.text());
  }
  if (attempt.targetId && setup.source === sessionSource) {
    try {
      const again = await f.gate.manage(owner, connect(setup.source, attempt.targetId));
      assert.ok(
        again.status === 'done' && again.action === 'setup' && again.approval_required,
        'pairing can still finish',
      );
    } catch (error) {
      assert.ok(
        error instanceof EngineApiError && error.code === 'not_found',
        'the ended pairing still accepted a finishing call',
      );
    }
  }
  assert.equal(f.requests.length, requestCount, 'an ended record contacted the provider');
  assert.deepEqual(await snapshot(f), before, 'an ended record still changed durable state');
}

async function learn(flow: Flow) {
  const calls: Call[] = [];
  let phase: Phase | undefined;
  let expected: unknown;
  await withSources(
    async (f) => {
      const setup = await prepare(f, flow);
      const attempt = await runSignIn(f, setup, (next) => {
        phase = next;
      });
      phase = undefined;
      assert.ok(attempt.completed, `clean sign-in must finish: ${attempt.error}`);
      expected = comparable(await snapshot(f), setup.before);
      assert.ok(
        calls.some((call) => call.phase === 'begin'),
        'begin was not recorded',
      );
      assert.ok(
        calls.some((call) => call.phase === 'finish' && call.write),
        'no commit door',
      );
    },
    {
      runPair: true,
      visit(door) {
        if (phase) calls.push({ ...door, phase });
      },
    },
  );
  const firstCommit = calls.findIndex((call) => {
    if (call.phase !== 'finish' || !call.write) return false;
    // A first pairing can stage session keys before the commit inserts its account.
    if (flow.kind === 'pairing' && !flow.reconnect) return call.name === 'account.upsertAccount';
    return true;
  });
  return { calls, expected, firstCommit };
}

async function raceWith(
  f: Fixture,
  setup: Awaited<ReturnType<typeof prepare>>,
  fault: 'replace' | 'disconnect',
) {
  if (fault === 'replace') return f.gate.manage(dashboard, setup.operation);
  const account = (await f.store.listAccounts({ source: setup.source })).at(0);
  return f.gate.manage(dashboard, {
    action: 'setup',
    op: 'disconnect_source',
    source: setup.source,
    account_id: account?.id,
  });
}

type Race = 'replace' | 'disconnect';

async function serialState(flow: Flow, rival: Race, finishFirst: boolean) {
  let expected: unknown;
  await withSources(
    async (f) => {
      const setup = await prepare(f, flow);
      if (finishFirst) {
        const completed = await runSignIn(f, setup, () => undefined);
        assert.ok(completed.completed, 'serial control must finish the older sign-in');
      }
      try {
        const reply = await raceWith(f, setup, rival);
        if (rival === 'replace') {
          assert.equal(step(reply)?.kind, flow.kind === 'oauth' ? 'open_address' : 'show_code');
        } else {
          assert.ok(reply.status === 'done' && reply.action === 'setup');
        }
      } catch (error) {
        assert.ok(
          !finishFirst &&
            !flow.reconnect &&
            rival === 'disconnect' &&
            error instanceof EngineApiError &&
            error.code === 'not_found',
          `serial contender failed: ${error}`,
        );
      }
      expected = comparable(await snapshot(f), setup.before);
    },
    { runPair: true },
  );
  return expected;
}

async function replay(
  flow: Flow,
  clean: Awaited<ReturnType<typeof learn>>,
  index: number,
  fault: Fault,
  serial?: { readonly rivalOnly: unknown; readonly finishFirst: unknown },
) {
  const expectedPrefix = clean.calls.slice(0, index + 1);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const rivalEntered = Promise.withResolvers<void>();
  const subsequent: Call[] = [];
  const observed: Call[] = [];
  const target = clean.calls[index]!;
  const committed = clean.firstCommit >= 0 && index >= clean.firstCommit;
  let phase: Phase | undefined;
  let hit = false;
  await withSources(
    async (f) => {
      const setup = await prepare(f, flow);
      const end = f.nowMs() + limits.APPROVAL_EXPIRY_MS;
      const attempt = runSignIn(f, setup, (next) => {
        phase = next;
        if (fault === 'expire' && !hit && next === 'finish') f.setNow(end - 1);
      });
      let competitor: ReturnType<typeof raceWith> | undefined;
      try {
        await Promise.race([
          entered.promise,
          attempt.then(() => assert.fail('clean trace boundary was not reached')),
        ]);
        if (fault === 'expire') f.setNow(end);
        if (fault === 'replace' || fault === 'disconnect') {
          competitor = raceWith(f, setup, fault);
          void competitor.catch(() => undefined);
          await Promise.race([rivalEntered.promise, competitor.catch(() => undefined)]);
          await setImmediate();
        }
      } finally {
        release.resolve();
      }
      const result = await attempt;
      phase = undefined;
      assert.deepEqual(observed, expectedPrefix, 'replay diverged before the selected call');
      const after = await snapshot(f);
      if (fault === 'throw' || fault === 'stall' || (fault === 'expire' && !committed)) {
        if (fault === 'stall') {
          assert.deepEqual(f.helperOutput, ['helper stalled'], 'the real helper did not time out');
        }
        assert.deepEqual(after, setup.before, 'cancelled sign-in left an account or credentials');
        assert.equal(result.completed, false, 'cancelled sign-in replied with success');
        if (fault === 'expire' && flow.kind === 'oauth') {
          assert.equal(
            subsequent.some((call) => call.name === 'provider.token' || call.write),
            false,
            'an expired sign-in started a new exchange or write',
          );
        }
        if (fault === 'stall') {
          assert.equal(result.offer, false, 'a stalled helper returned a pending pairing');
        }
        await proveEnded(f, setup, result);
        assert.equal(result.refused, true, `expected a typed refusal, got ${result.error}`);
        return;
      }
      if (fault === 'expire') {
        assert.deepEqual(comparable(after, setup.before), clean.expected, 'commit was partial');
        assert.ok(result.completed, 'a commit started before the end did not finish');
        await proveEnded(f, setup, result);
        return;
      }
      assert.ok(competitor && serial);
      const reply = await competitor.catch((error: unknown) => ({ error }));
      const final = await snapshot(f);
      if (!committed) assert.equal(result.completed, false, 'superseded sign-in committed');
      assert.deepEqual(
        comparable(final, setup.before),
        result.completed ? serial.finishFirst : serial.rivalOnly,
        'overlapping sign-in and contender did not match a whole serial order',
      );
      if (fault === 'replace') {
        assert.ok(!('error' in reply), 'replacement did not return a setup result');
        const next = step(reply);
        assert.equal(next?.kind, flow.kind === 'oauth' ? 'open_address' : 'show_code');
        if (flow.kind === 'oauth') await proveEnded(f, setup, result);
      } else {
        if ('error' in reply) {
          assert.ok(!setup.id && !result.completed && typedRefusal(reply.error));
        } else {
          assert.ok(reply.status === 'done' && reply.action === 'setup');
        }
        await proveEnded(f, setup, result);
      }
    },
    {
      runPair: true,
      stallPair: fault === 'stall',
      afterManage(operation) {
        if (
          hit &&
          (fault === 'replace' || fault === 'disconnect') &&
          operation.action === 'setup'
        ) {
          rivalEntered.resolve();
        }
      },
      async visit(door) {
        if (!phase) return;
        if (hit) {
          subsequent.push({ ...door, phase });
          return;
        }
        observed.push({ ...door, phase });
        if (observed.length !== index + 1) return;
        hit = true;
        entered.resolve();
        if (fault === 'throw') throw new Error('injected source door failure');
        await release.promise;
      },
    },
  );
}

async function matrix(faults: readonly Fault[]) {
  const failures: string[] = [];
  for (const flow of flows) {
    const name = `${flow.kind} ${flow.reconnect ? 'reconnect' : 'first connect'}`;
    const clean = await learn(flow);
    if (flow.kind === 'pairing' && !flow.reconnect) {
      const firstAccountWrite = clean.calls.findIndex(({ name, write }) => {
        return write && name.startsWith('account.');
      });
      if (firstAccountWrite < 0 || firstAccountWrite !== clean.firstCommit) {
        failures.push(`${name}: first account write must be the commit's account insert`);
      }
    }
    const serial = new Map<Race, { rivalOnly: unknown; finishFirst: unknown }>();
    for (const fault of faults) {
      if (fault !== 'replace' && fault !== 'disconnect') continue;
      const rivalOnly = await serialState(flow, fault, false);
      const finishFirst = await serialState(flow, fault, true);
      serial.set(fault, { rivalOnly, finishFirst });
    }
    for (const [index, call] of clean.calls.entries()) {
      for (const fault of faults) {
        if (fault === 'stall' && call.name !== 'helper.pair') continue;
        try {
          const orders =
            fault === 'replace' || fault === 'disconnect' ? serial.get(fault) : undefined;
          await replay(flow, clean, index, fault, orders);
        } catch (error) {
          const message = error instanceof Error ? error.message.split('\n')[0] : String(error);
          failures.push(`${name}, ${call.phase} ${call.name} [${index + 1}], ${fault}: ${message}`);
        }
      }
    }
  }
  assert.deepEqual(failures, []);
}

test(
  'must-hold: every sign-in door failure restores the pre-begin state',
  async () => {
    await matrix(['throw', 'stall']);
  },
  limits.OPENCLAW_APPROVAL_CARD_WAIT_MS,
);

test(
  'must-hold: sign-in tests expiry after its last read and before its first commit write',
  async () => {
    await matrix(['expire']);
  },
  limits.OPENCLAW_APPROVAL_CARD_WAIT_MS,
);

test(
  'must-hold: a newer begin or disconnect cannot interleave with a sign-in commit',
  async () => {
    await matrix(['replace', 'disconnect']);
  },
  limits.OPENCLAW_APPROVAL_CARD_WAIT_MS,
);
