// Class test door: ModelRouter.run, with loopback HTTP, an injected ledger and a fake clock.
import { stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DEFAULT_LIMITS, ModelCallError, type ModelRunResult } from '@olympus/memory-core';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import { makeSyntheticPcmWav } from './helpers.ts';
import {
  accountingDay,
  bucket,
  fixture,
  finishStream,
  http,
  json,
  list,
  partialJson,
  proofLifetime,
  redirect,
  reservation,
  resetAfterHeaders,
  streamUsage,
  usageCost,
} from './must-hold-endings-fixture.ts';

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Outcome = ModelRunResult<'answer' | 'transcribe'> | ModelCallError;

function expectFailure(outcome: Outcome, kind: ModelCallError['kind'], retryable: boolean) {
  if (!(outcome instanceof ModelCallError)) {
    fail(`Expected ${kind}, got a result from ${outcome.model_short_name}`);
  }
  expect(outcome.kind).toBe(kind);
  expect(outcome.retryable).toBe(retryable);
  expect(outcome.model_short_name).toBe('primary');
}

function expectSpend(f: Fixture, costs: number[]) {
  expect(
    f.rows.map((row) => [row.bucket, row.day_utc, row.model_short_name, row.cost_microusd]),
  ).toEqual(costs.map((cost) => [bucket, accountingDay, 'primary', cost]));
}

async function warm(f: Fixture) {
  const result = await f.run();
  if (result instanceof ModelCallError) throw result;
  expect(f.traffic.splice(0)).toEqual(['prove', 'send']);
  f.rows.length = 0;
}

function leaveOneEstimateOfHeadroom(f: Fixture) {
  f.onRead(async () => {
    const settled = f.rows.reduce((total, row) => total + row.cost_microusd, 0);
    return DEFAULT_LIMITS.PROVIDER_DAILY_CAP_MICROUSD - settled - reservation;
  });
}

async function expectNext(f: Fixture, rechecks: boolean) {
  expect(f.backup.requests).toHaveLength(0);
  f.restore();
  f.traffic.length = 0;
  leaveOneEstimateOfHeadroom(f);
  const next = await f.run();
  if (next instanceof ModelCallError) {
    fail(`The next request fits exactly under the cap, but got ${next.kind}: ${next.message}`);
  }
  expect(next.model_short_name).toBe('primary');
  expect(f.traffic).toEqual(rechecks ? ['prove', 'send'] : ['send']);
  expect(f.backup.requests).toHaveLength(0);
}

async function proveFailure(handler: Parameters<Fixture['onProof']>[0], retryable: boolean) {
  const f = await fixture();
  f.onProof(handler);
  const outcome = await f.run();
  expectFailure(outcome, 'provider_error', retryable);
  expect(f.traffic).toEqual(['prove']);
  expectSpend(f, []);
  await expectNext(f, true);
}

async function sentFailure(
  send: Parameters<Fixture['onSend']>[0],
  kind: ModelCallError['kind'],
  retryable: boolean,
  rechecks: boolean,
  cost: number,
) {
  const f = await fixture();
  await warm(f);
  f.onSend(send);
  const outcome = await f.run();
  expectFailure(outcome, kind, retryable);
  expect(f.traffic).toEqual(['send']);
  expectSpend(f, [cost]);
  expect(outcome.spend?.cost_microusd).toBe(cost);
  await expectNext(f, rechecks);
}

async function runWhileAdmissionWaits(f: Fixture, changeProof: () => void) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.onRead(async () => {
    entered.resolve();
    await release.promise;
    return 0;
  });
  const call = f.run();
  await Promise.race([
    entered.promise,
    call.then(() => fail('Call finished without reaching the held ledger read')),
  ]);
  try {
    expect(f.traffic).toEqual([]);
    f.advance(proofLifetime + 1);
    changeProof();
  } finally {
    release.resolve();
  }
  return call;
}

const faultPoints = ['progress callback', 'response hook', 'ledger write', 'fetch'] as const;
type FaultPoint = (typeof faultPoints)[number];

const thrownValues = {
  error: () => new Error('injected fixture fault'),
  'no prototype': () => Object.create(null),
  'throwing message getter': (describe: () => never) =>
    Object.defineProperty(new Error(), 'message', { get: describe }),
  'throwing toString': (describe: () => never) => ({ toString: describe }),
  symbol: () => Symbol('injected fixture fault'),
  undefined: () => undefined,
  'revoked proxy': () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  },
} satisfies Record<string, (describe: () => never) => unknown>;

async function expectReservationEnds(
  fault: FaultPoint,
  thrownValue: (describe: () => never) => unknown,
) {
  let armed = false;
  const reason = thrownValue(() => {
    throw new Error('describing the fixture fault threw');
  });
  const fetchImpl: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (armed && init?.method === 'POST' && fault === 'fetch') {
      // The loopback server saw the request, but the router never got response headers.
      await response.arrayBuffer();
      throw reason;
    }
    if (armed && init?.method === 'POST' && fault === 'response hook') {
      Object.defineProperty(response, 'ok', {
        get() {
          throw reason;
        },
      });
    }
    return response;
  };
  const f = await fixture({ fetchImpl });
  await warm(f);
  armed = true;
  if (fault === 'progress callback') {
    f.onSend((_req, res) => {
      streamUsage(res);
      finishStream(res);
    });
  }
  let attemptedWrites = 0;
  const ledgerFault = fault === 'ledger write';
  if (ledgerFault) {
    f.onWrite(async () => {
      attemptedWrites += 1;
      throw reason;
    });
  }

  // Capture an unexpected rejection without inspecting the thrown object.
  const outcome = await f
    .run(undefined, undefined, () => {
      if (fault === 'progress callback') throw reason;
    })
    .catch(() => undefined);
  const firstRows = f.rows.map((row) => row.cost_microusd);
  const firstTraffic = f.traffic.splice(0);
  const firstCost = fault === 'response hook' || fault === 'fetch' ? reservation : usageCost;

  armed = false;
  f.restore();
  leaveOneEstimateOfHeadroom(f);
  f.onSend((_req, res) => {
    json(res, {
      choices: [{ message: { content: 'Follow-up answer' } }],
      usage: { completion_tokens: reservation / usageCost },
    });
  });
  const next = await f.run();

  const typed = outcome instanceof ModelCallError;
  expect({
    firstOutcome: typed ? outcome.kind : outcome && 'result',
    firstRetryable: typed && fault !== 'fetch' ? outcome.retryable : undefined,
    firstMessageIsString: typed ? typeof outcome.message === 'string' : undefined,
    firstSpend: outcome?.spend?.cost_microusd,
    firstTraffic,
    firstRows,
    attemptedWrites,
    nextOutcome: next instanceof ModelCallError ? next.kind : next.model_short_name,
    nextSpend: next.spend?.cost_microusd,
    nextTraffic: f.traffic,
    backupTraffic: f.backup.requests,
    finalRows: f.rows.map((row) => row.cost_microusd),
  }).toEqual({
    firstOutcome: ledgerFault ? 'result' : 'provider_error',
    firstRetryable: ledgerFault || fault === 'fetch' ? undefined : false,
    firstMessageIsString: ledgerFault ? undefined : true,
    firstSpend: firstCost,
    firstTraffic: ['send'],
    firstRows: ledgerFault ? [] : [firstCost],
    attemptedWrites: ledgerFault ? 1 : 0,
    nextOutcome: 'primary',
    nextSpend: reservation,
    nextTraffic: fault === 'fetch' ? ['prove', 'send'] : ['send'],
    backupTraffic: [],
    finalRows: [firstCost, reservation],
  });
}

// Row identifiers come from the Third step ruling. Expected outcomes stay independent
// of the product table, so editing the table cannot silently change the oracle.
const cases = {
  'check: request refused': async () => {
    const f = await fixture();
    await warm(f);
    let reads = 0;
    f.onRead(async () => {
      reads += 1;
      return 0;
    });
    const outcome = await f.transcribe('');
    expectFailure(outcome, 'provider_error', false);
    expect(outcome.spend).toBeUndefined();
    expect(reads).toBe(0);
    expect(f.traffic).toEqual([]);
    expectSpend(f, []);
    await expectNext(f, false);
  },

  'route: no reachable entry': async () => {
    const f = await fixture();
    const empty = await f.runWithoutEntry();
    if (!(empty instanceof ModelCallError)) fail('An empty route returned a result');
    expect(empty.kind).toBe('unavailable');
    expect(empty.retryable).toBe(true);
    expect(empty.spend).toBeUndefined();
    expect(f.traffic).toEqual([]);
    expect(f.backup.requests).toEqual([]);
    expectSpend(f, []);
    await expectNext(f, true);

    f.rows.length = 0;
    f.traffic.length = 0;
    f.advance(proofLifetime + 1);
    f.onProof(() => {});
    f.onBackupProof(() => {});
    const exhausted = await f.run();
    expectFailure(exhausted, 'unavailable', true);
    expect(exhausted.spend).toBeUndefined();
    expect(f.traffic).toEqual(['prove']);
    expect(f.backup.requests.map(({ method }) => method)).toEqual(['GET']);
    expectSpend(f, []);
    f.backup.requests.length = 0;
    await expectNext(f, true);
  },

  'any: unexpected fault and reservation settlement': async () => {
    const failures: string[] = [];
    for (const fault of faultPoints) {
      for (const [name, thrownValue] of Object.entries(thrownValues)) {
        try {
          await expectReservationEnds(fault, thrownValue);
        } catch (error) {
          failures.push(`${fault}, ${name}: ${error instanceof Error ? error.stack : 'raw throw'}`);
        }
      }
    }
    if (failures.length > 0) fail(failures.join('\n'));
  },

  'admit: cap reached': async () => {
    const f = await fixture();
    f.refuseAtCap();
    const cold = await f.run();
    expectFailure(cold, 'cap_reached', false);
    expect(f.traffic).toEqual([]);
    expectSpend(f, []);
    await expectNext(f, true);

    f.traffic.length = 0;
    f.rows.length = 0;
    f.refuseAtCap();
    const outcome = await f.run();
    expectFailure(outcome, 'cap_reached', false);
    expect(f.traffic).toEqual([]);
    expectSpend(f, []);
    await expectNext(f, false);
  },

  'admit: ledger unavailable': async () => {
    const f = await fixture();
    await warm(f);
    f.onRead(async () => {
      throw new Error('fixture ledger read failed');
    });
    const readFailure = await f.run();
    expectFailure(readFailure, 'provider_error', true);
    expect(f.traffic).toEqual([]);
    expectSpend(f, []);
    await expectNext(f, false);

    f.rows.length = 0;
    const events: string[] = [];
    f.onWrite(async () => {
      events.push('failed write');
      throw new Error('fixture ledger write failed');
    });
    await f.run();
    f.traffic.length = 0;
    const pendingFailure = await f.run();
    expectFailure(pendingFailure, 'provider_error', true);
    expect(events).toEqual(['failed write', 'failed write']);
    expect(f.traffic).toEqual([]);
    expectSpend(f, []);
    await expectNext(f, false);
    expectSpend(f, [usageCost, usageCost]);
  },

  'prove: no response headers': async () => {
    const f = await fixture();
    f.onProof(() => {});
    const alone = await f.runOnlyPrimary();
    expectFailure(alone, 'unavailable', true);
    expect(f.backup.requests).toHaveLength(0);
    const routed = await f.run();
    if (routed instanceof ModelCallError) throw routed;
    expect(routed.model_short_name).toBe('backup');
    expect(f.backup.requests.map((req) => req.method)).toEqual(['GET', 'POST']);
    expect(f.traffic).toEqual(['prove', 'prove']);
    expectSpend(f, []);
    f.backup.requests.length = 0;
    await expectNext(f, true);
  },

  'prove: body cut, silent or unreadable': async () => {
    await proveFailure((_req, res, raw) => resetAfterHeaders(res, raw.socket), true);
    await proveFailure((_req, res) => partialJson(res), true);
    await proveFailure((_req, res) => json(res, { unrelated: true }), true);
  },

  'prove: error status or redirect': async () => {
    const destination = await fixture();
    await proveFailure((_req, res) => redirect(res, `${destination.primary.baseUrl}/models`), true);
    expect(destination.primary.requests).toHaveLength(0);
    await proveFailure(
      (_req, res) => json(res, { error: 'cannot list models' }, http.badRequest),
      true,
    );
  },

  'prove: trust mismatch': async () => {
    await proveFailure((_req, res) => list(res, 'anonymized'), false);
  },

  'leave: aged proof is refreshed': async () => {
    const f = await fixture();
    await warm(f);
    const result = await runWhileAdmissionWaits(f, () => {
      f.onProof((_req, res) => list(res));
    });
    if (result instanceof ModelCallError) throw result;
    expect(result.model_short_name).toBe('primary');
    expect(f.traffic).toEqual(['prove', 'send']);
    expectSpend(f, [usageCost]);
    await expectNext(f, false);
  },

  'headers: connection reset': async () => {
    await sentFailure(
      (_req, _res, raw) => {
        raw.socket.destroy();
      },
      'provider_error',
      true,
      true,
      reservation,
    );
  },

  'headers: first byte stalls': async () => {
    await sentFailure(() => {}, 'stalled', true, true, reservation);
  },

  'headers: redirect': async () => {
    await sentFailure(
      (req, res) => {
        if (req.url === '/redirected') json(res, { choices: [{ message: { content: 'ok' } }] });
        else redirect(res, '/redirected');
      },
      'provider_error',
      false,
      false,
      0,
    );
  },

  'body: retryable HTTP error': async () => {
    for (const status of [http.requestTimeout, http.tooManyRequests, http.unavailable]) {
      await sentFailure(
        (_req, res) => json(res, { error: 'fixture HTTP error' }, status),
        'provider_error',
        true,
        false,
        0,
      );
    }
  },

  'body: nonretryable HTTP error': async () => {
    await sentFailure(
      (_req, res) => json(res, { error: 'fixture HTTP error' }, http.badRequest),
      'provider_error',
      false,
      false,
      0,
    );
  },

  'body: connection reset': async () => {
    await sentFailure(
      (_req, res, raw) => resetAfterHeaders(res, raw.socket),
      'provider_error',
      true,
      false,
      reservation,
    );
  },

  'body: stalls between bytes': async () => {
    await sentFailure(
      (_req, res) => partialJson(res, http.unavailable),
      'stalled',
      true,
      false,
      reservation,
    );
    await sentFailure((_req, res) => streamUsage(res), 'stalled', true, false, usageCost);
  },

  'body: undecodable success': async () => {
    await sentFailure(
      (_req, res) => json(res, { usage: { completion_tokens: 1 } }),
      'bad_output',
      false,
      false,
      usageCost,
    );
    await sentFailure(
      (_req, res) => {
        partialJson(res);
        res.end();
      },
      'bad_output',
      false,
      false,
      reservation,
    );
  },

  'body: decoded success': async () => {
    const f = await fixture();
    let includeUsage: boolean | undefined;
    f.onSend((req, res) => {
      const body = JSON.parse(req.body) as { stream_options?: { include_usage?: boolean } };
      includeUsage = body.stream_options?.include_usage;
      streamUsage(res);
      finishStream(res);
    });
    const metered = await f.run();
    if (metered instanceof ModelCallError) throw metered;
    expect(metered.model_short_name).toBe('primary');
    expect(includeUsage).toBe(true);
    expect(metered.spend?.cost_microusd).toBe(usageCost);
    expectSpend(f, [usageCost]);

    f.onSend((_req, res) => {
      json(res, { choices: [{ message: { content: 'ok' } }] });
    });
    const estimated = await f.run();
    if (estimated instanceof ModelCallError) throw estimated;
    expect(estimated.model_short_name).toBe('primary');
    expect(estimated.spend?.cost_microusd).toBe(reservation);
    expectSpend(f, [usageCost, reservation]);
    expect(f.traffic).toEqual(['prove', 'send', 'send']);
    await expectNext(f, false);
  },

  'settle: ledger write stays pending': async () => {
    const f = await fixture();
    const events: string[] = [];
    f.onWrite(async () => {
      events.push('write refused');
      throw new Error('fixture ledger write failed');
    });
    const first = await f.run();
    if (first instanceof ModelCallError) throw first;
    expect(first.model_short_name).toBe('primary');
    expect(first.spend?.cost_microusd).toBe(usageCost);
    expectSpend(f, []);
    f.onWrite(async () => {
      events.push('recorded');
    });
    f.onSend((_req, res) => {
      events.push('sent');
      json(res, {
        choices: [{ message: { content: 'ok' } }],
        usage: { completion_tokens: 1 },
      });
    });
    const next = await f.run();
    if (next instanceof ModelCallError) throw next;
    expect(next.model_short_name).toBe('primary');
    expect(events).toEqual(['write refused', 'recorded', 'sent', 'recorded']);
    expect(f.traffic).toEqual(['prove', 'send', 'send']);
    expect(f.backup.requests).toHaveLength(0);
    expectSpend(f, [usageCost, usageCost]);
  },

  'any: caller cancels': async () => {
    const modes = ['admit', 'prove', 'headers', 'body'] as const;
    for (const mode of modes) {
      const f = await fixture();
      const controller = new AbortController();
      if (mode !== 'prove') await warm(f);
      if (mode === 'admit') {
        f.onRead(async () => {
          controller.abort();
          return 0;
        });
      }
      if (mode === 'prove') {
        f.onProof(() => controller.abort());
      }
      if (mode === 'headers') {
        f.onSend(() => controller.abort());
      }
      if (mode === 'body') {
        f.onSend((_req, res) => streamUsage(res));
      }
      const result =
        mode === 'body' ? await cancelOnBody(f, controller) : await f.run(controller.signal);
      const left = mode === 'headers' || mode === 'body';
      const cost = mode === 'body' ? usageCost : reservation;
      expectFailure(result, 'cancelled', false);
      expect(f.traffic).toEqual(left ? ['send'] : mode === 'prove' ? ['prove'] : []);
      expectSpend(f, left ? [cost] : []);
      expect(result.spend?.cost_microusd).toBe(left ? cost : undefined);
      await expectNext(f, mode === 'prove' || mode === 'headers');
    }
  },
} satisfies Record<string, () => Promise<void>>;

async function cancelOnBody(f: Fixture, controller: AbortController) {
  const timeout = setTimeout(() => controller.abort(), DEFAULT_LIMITS.MODEL_CONNECT_TIMEOUT_MS);
  try {
    return await f.run(controller.signal, undefined, () => controller.abort());
  } finally {
    clearTimeout(timeout);
  }
}

for (const [name, run] of Object.entries(cases)) test(`must-hold: ${name}`, run);

const senderFaults = {
  'sender throw before return releases the hold without a row': false,
  'sender returning an immediate rejection releases the hold with one row': true,
};

for (const [name, returnsPromise] of Object.entries(senderFaults)) {
  test(`must-hold: ${name}`, async () => {
    const observed = {} as Record<string, unknown>;
    const expected = {} as Record<string, unknown>;
    for (const [valueName, thrownValue] of Object.entries(thrownValues)) {
      const reason = thrownValue(() => {
        throw new Error('describing the fixture fault threw');
      });
      let faultArmed = true;
      let attempts = 0;
      let returns = 0;
      const fetchImpl: typeof fetch = (input, init) => {
        if (!faultArmed || init?.method !== 'POST') return fetch(input, init);
        attempts += 1;
        if (!returnsPromise) throw reason;
        returns += 1;
        return Promise.reject(reason);
      };
      const f = await fixture({ fetchImpl });
      const first = await f.run().catch(() => undefined);
      const firstCosts = f.rows.map((row) => row.cost_microusd);
      const firstPosts = f.primary.requests.filter(({ method }) => method === 'POST').length;

      faultArmed = false;
      leaveOneEstimateOfHeadroom(f);
      f.onSend((_req, res) => {
        json(res, {
          choices: [{ message: { content: 'Follow-up answer' } }],
          usage: { completion_tokens: reservation / usageCost },
        });
      });
      const next = await f.run();
      const expectedCosts = returnsPromise ? [reservation] : [];
      observed[valueName] = {
        attempts,
        returns,
        firstPosts,
        firstKind: first instanceof ModelCallError ? first.kind : undefined,
        retryable: first instanceof ModelCallError ? first.retryable : undefined,
        reportedSpend: first?.spend?.cost_microusd,
        firstCosts,
        nextModel: next instanceof ModelCallError ? next.kind : next.model_short_name,
        finalCosts: f.rows.map((row) => row.cost_microusd),
        backupRequests: f.backup.requests.length,
      };
      expected[valueName] = {
        attempts: 1,
        returns: expectedCosts.length,
        firstPosts: 0,
        firstKind: 'provider_error',
        retryable: returnsPromise,
        reportedSpend: expectedCosts[0],
        firstCosts: expectedCosts,
        nextModel: 'primary',
        finalCosts: [...expectedCosts, reservation],
        backupRequests: 0,
      };
    }
    expect(observed).toEqual(expected);
  });
}

test('must-hold: proof ages during spend admission', async () => {
  const f = await fixture();
  await warm(f);
  const outcome = await runWhileAdmissionWaits(f, () => {
    f.onProof((_req, res) => list(res, 'anonymized'));
  });
  expectFailure(outcome, 'provider_error', false);
  if (!(outcome instanceof ModelCallError)) fail('Trust mismatch was accepted');
  expect(outcome.message).toMatch(/anonymized/i);
  expect(f.traffic).toEqual(['prove']);
  expectSpend(f, []);
  await expectNext(f, true);
});

test('must-hold: content redirect never reaches a second origin', async () => {
  const f = await fixture();
  f.onSend((_req, res) => redirect(res, `${f.backup.baseUrl}/chat/completions`));
  const outcome = await f.run();
  expect(f.backup.requests).toHaveLength(0);
  expectFailure(outcome, 'provider_error', false);
  expect(f.traffic).toEqual(['prove', 'send']);
  expectSpend(f, [0]);
  await expectNext(f, false);
});

test('must-hold: prepared audio rejects a trailing byte', async () => {
  await withTempDir('models-prepared-audio-', async (dir) => {
    const f = await fixture();
    const audio = makeSyntheticPcmWav(1);
    const path = join(dir, 'fixture.wav');
    await writeFile(path, audio);
    f.onSend((_req, res) => json(res, { text: 'fixture transcript' }));
    const control = await f.transcribe(path);
    if (control instanceof ModelCallError) throw control;

    f.traffic.length = 0;
    f.rows.length = 0;
    await writeFile(path, Buffer.concat([audio, Buffer.of(1)]));
    const outcome = await f.transcribe(path);
    expect(f.traffic.filter((event) => event === 'send')).toEqual([]);
    expectFailure(outcome, 'provider_error', false);
    expectSpend(f, []);
  });
});

test('must-hold: abort during settlement preserves the spend row', async () => {
  const f = await fixture();
  const controller = new AbortController();
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.onWrite(async () => {
    writing.resolve();
    await release.promise;
  });
  const call = f.run(controller.signal);
  await Promise.race([
    writing.promise,
    call.then(() => fail('Call finished without reaching the held spend write')),
  ]);
  controller.abort();
  release.resolve();
  const outcome = await call;
  expectFailure(outcome, 'cancelled', false);
  expect(outcome.spend?.cost_microusd).toBe(usageCost);
  expect(f.traffic).toEqual(['prove', 'send']);
  expectSpend(f, [usageCost]);
  await expectNext(f, false);
});

test('must-hold: structural coverage of every transport ending row', async () => {
  const path = '../src/providers/endings.ts';
  const table = await stat(new URL(path, import.meta.url)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') fail(`Missing transport endings table at ${path}`);
    throw error;
  });
  expect(table.isFile()).toBe(true);
  const require = createRequire(import.meta.url);
  const { CALL_ENDINGS } = require('../src/providers/endings.ts') as {
    CALL_ENDINGS?: Readonly<Record<string, { phase: string; result: string }>>;
  };
  if (!CALL_ENDINGS)
    fail(`${path} must export CALL_ENDINGS keyed by the ruling's phase and ending`);
  const caseNames = Object.entries(CALL_ENDINGS).map(([name, row]) => {
    if (row.phase === 'check') return 'check: request refused';
    if (row.phase === 'route') return 'route: no reachable entry';
    if (row.phase === 'any' && row.result === 'provider_error')
      return 'any: unexpected fault and reservation settlement';
    return name;
  });
  expect(caseNames.sort()).toEqual(Object.keys(cases).sort());
});
