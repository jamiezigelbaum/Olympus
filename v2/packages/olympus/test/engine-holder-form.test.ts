// must-hold: policy holder matches its writer — startEngineDaemon and loopback HTTP health.
// must-hold: unlock holder matches its writer — startEngineDaemon and loopback HTTP health.
// must-hold: limits holder matches its writer — startEngineDaemon and loopback HTTP health.
// Replaces "a damaged settings file stops the daemon and is named" (engine-second-step-process)
// and "a holder is a regular file with its whole shape" (engine-thirteenth-step).
// Startup probes supersede the comment and alias cases of "set_limit changes one row".

import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_LIMITS, parseLimitsYaml } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import {
  ENGINE_V1_ROUTES as routes,
  type ManageOperation,
  type ManageResponse,
  type UnlockChallengeResponse,
} from '../src/engine/api-types.ts';
import { issue, origin, phrase, startSecondStep } from './engine-second-step-fixture.ts';
import {
  allocateTestInstall,
  createSoftAuthenticator,
  extractSessionCookie,
} from './engine-test-helpers.ts';
import { endpoint, json, turn } from './engine-wall-fixture.ts';

type Holder = 'policy' | 'unlock' | 'limits';
type SeedEngine = Awaited<ReturnType<typeof startSecondStep>>;
type Candidate = {
  family: string;
  detail: string;
  bytes: Buffer;
  start?: 'required' | 'allowed';
};

async function successful(response: Response) {
  if (!response.ok) throw new Error(`Fixture request failed: ${await response.text()}`);
  return response;
}

async function drawText(holder: Holder, file: string) {
  return withTempDir('engine-holder-writer-', async (dir) => {
    const engine = await startSecondStep(dir, { nowMs: () => 1 });
    try {
      const cli = await issue(engine, 'cli');
      async function manage(operation: ManageOperation) {
        const response = await endpoint(engine.url, routes.manage, cli, { operation, turn });
        const result = await json<ManageResponse>(await successful(response));
        expect(result.status).toBe('done');
      }
      switch (holder) {
        case 'policy': {
          await manage({ action: 'setup', op: 'set_policy', policy_prompt: 'Café notes' });
          break;
        }
        case 'unlock': {
          await claimUnlock(engine);
          await manage({ action: 'setup', op: 'open_dashboard_link' });
          break;
        }
        case 'limits': {
          for (const limit_name of ['DB_BUSY_TIMEOUT_MS', 'SURFACE_WAIT_BUDGET_MS'] as const) {
            await manage({
              action: 'setup',
              op: 'set_limit',
              limit_name,
              limit_value: DEFAULT_LIMITS[limit_name] - 1,
            });
          }
          break;
        }
      }
      return await readFile(join(dir, file));
    } finally {
      await engine.stop();
    }
  });
}

async function claimUnlock(engine: SeedEngine) {
  const dashboard = await issue(engine, 'dashboard');
  const start = await endpoint(engine.url, routes.unlockChallenge, dashboard, {
    purpose: 'register',
    origin,
  });
  const challenge = await json<UnlockChallengeResponse>(await successful(start));
  const authenticator = createSoftAuthenticator('localhost', origin);
  const claim = await successful(
    await endpoint(engine.url, routes.unlockVerifyPasskey, dashboard, {
      challenge_id: challenge.challenge_id,
      response_json: authenticator.register(challenge.challenge),
    }),
  );
  const cookie = extractSessionCookie(claim.headers.get('set-cookie'));
  expect(cookie).toBeTruthy();
  await claim.text();
  const setup = await endpoint(
    engine.url,
    routes.unlockVerifyPhrase,
    dashboard,
    { purpose: 'setup', phrase },
    cookie ?? undefined,
  );
  await (await successful(setup)).text();
}

function candidate(family: string, detail: string, text: string): Candidate {
  return { family, detail, bytes: Buffer.from(text) };
}

function* byteEdits(original: Buffer, isPossibleWriterText: (bytes: Buffer) => boolean) {
  const text = original.toString();
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  for (const [index, line] of lines.entries()) {
    const doubled = [...lines];
    doubled.splice(index, 0, line);
    yield candidate('double line', String(index + 1), doubled.join(''));
  }
  for (let offset = 0; offset <= original.length; offset += 1) {
    for (const whitespace of [' ', '\n']) {
      const bytes = Buffer.concat([
        original.subarray(0, offset),
        Buffer.from(whitespace),
        original.subarray(offset),
      ]);
      yield {
        family: 'insert whitespace',
        detail: `${JSON.stringify(whitespace)} at byte ${offset}`,
        bytes,
        // A space within a string may be canonical, depending on that field's schema.
        start: isPossibleWriterText(bytes) ? 'allowed' : undefined,
      } satisfies Candidate;
    }
  }
  for (const extra of [Buffer.from('!'), Buffer.of(0xff)]) {
    yield {
      family: 'prepend byte',
      detail: extra.toString('hex'),
      bytes: Buffer.concat([extra, original]),
    };
    yield {
      family: 'append byte',
      detail: extra.toString('hex'),
      bytes: Buffer.concat([original, extra]),
    };
  }
}

function* alternateNumbers(raw: string, yaml: boolean) {
  const value = Number(raw);
  for (const marker of ['e', 'E']) {
    for (const exponent of ['0', '+0', '-0', '00']) {
      yield `${raw}${marker}${exponent}`;
      yield `${raw}.0${marker}${exponent}`;
    }
  }
  yield `${raw}.0`;
  if (/^\d+$/.test(raw) && raw.length > 1) {
    yield `${raw[0]}.${raw.slice(1)}e+${raw.length - 1}`;
  }
  yield `${value * 10}e-1`;
  if (value === 0) yield '-0';
  if (!yaml) return;
  yield `+${raw}`;
  yield `0${raw}`;
  yield `${raw}.`;
  yield `${raw}_`;
  if (raw.length > 1) yield `${raw[0]}_${raw.slice(1)}`;
  // Radices from the YAML integer syntax.
  for (const [prefix, radix] of [
    ['0b', 2],
    ['0o', 8],
    ['0x', 16],
  ] as const) {
    const digits = value.toString(radix);
    yield `${prefix}${digits}`;
    yield `+${prefix}${digits.toUpperCase()}`;
  }
  if (/^\d+$/.test(raw)) yield `.${raw}e+${raw.length}`;
}

function* numberEdits(text: string, yaml: boolean) {
  // Match whole JSON strings before numbers, and leave the limit names untouched.
  const tokens = /"(?:[^"\\]|\\.)*"|[A-Za-z_]\w*|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  for (const { 0: raw, index } of text.matchAll(tokens)) {
    if (!/^-?\d/.test(raw)) continue;
    const spellings = new Set(alternateNumbers(raw, yaml));
    // This is a JSON number lexeme, but its parsed value is not finite.
    if (!yaml) spellings.add('1e309');
    for (const spelling of spellings) {
      if (spelling === raw) continue;
      const changed = text.slice(0, index) + spelling + text.slice(index + raw.length);
      const family = spelling === '1e309' ? 'overflow number' : 'respell number';
      yield candidate(family, `${raw} as ${spelling} at ${index}`, changed);
    }
  }
}

type ShapeEdit = { family: string; detail: string; value: unknown };

function* shapeEdits(value: unknown, path = '$'): Generator<ShapeEdit> {
  if (value === null || typeof value !== 'object') return;
  const entries = Object.entries(value);
  function rebuild(fields: [string, unknown][]) {
    return Array.isArray(value) ? fields.map(([, item]) => item) : Object.fromEntries(fields);
  }
  for (const [index, [key, item]] of entries.entries()) {
    const detail = `${path}.${key}`;
    if (!Array.isArray(value)) {
      yield {
        family: 'remove key',
        detail,
        value: rebuild(entries.filter(([name]) => name !== key)),
      };
      for (const [position] of entries.entries()) {
        if (position === index) continue;
        const reordered = [...entries];
        reordered.splice(index, 1);
        reordered.splice(position, 0, [key, item]);
        yield { family: 'move key', detail: `${detail} to ${position}`, value: rebuild(reordered) };
      }
    }
    const replace = (next: unknown) =>
      rebuild(entries.map(([name, old]) => [name, name === key ? next : old]));
    const otherType = typeof item === 'boolean' ? 1 : false;
    yield { family: 'swap value type', detail, value: replace(otherType) };
    for (const edit of shapeEdits(item, detail)) {
      yield { ...edit, value: replace(edit.value) };
    }
  }
  if (!Array.isArray(value) && path !== '$.spending_caps_microusd') {
    yield { family: 'unknown key', detail: path, value: { ...value, unexpected_fixture_key: 1 } };
  }
}

function* jsonEdits(bytes: Buffer) {
  const text = bytes.toString();
  const value: unknown = JSON.parse(text);
  const indent = /\n([ \t]+)"/.exec(text)?.[1];
  const ending = /\s*$/.exec(text)?.[0] ?? '';
  const render = (next: unknown) => JSON.stringify(next, null, indent) + ending;
  expect(render(value)).toBe(text);

  const keys = (next: unknown): unknown => {
    if (Array.isArray(next)) return next.map(keys);
    if (next === null || typeof next !== 'object') return null;
    return Object.entries(next).map(([name, item]) => [name, keys(item)]);
  };
  const expectedKeys = JSON.stringify(keys(value));
  yield* byteEdits(bytes, (changed) => {
    try {
      const parsed: unknown = JSON.parse(changed.toString());
      return (
        JSON.stringify(keys(parsed)) === expectedKeys && Buffer.from(render(parsed)).equals(changed)
      );
    } catch {
      return false;
    }
  });
  yield* numberEdits(text, false);
  for (const edit of shapeEdits(value)) {
    yield candidate(edit.family, edit.detail, render(edit.value));
  }
}

function* limitsEdits(bytes: Buffer) {
  const text = bytes.toString();
  const rows = [...text.matchAll(/^([A-Z_]+): ([0-9]+)\n/gm)];
  expect(rows.length).toBe(2);
  yield* byteEdits(bytes, () => false);
  yield* numberEdits(text, true);
  yield candidate(
    'move key',
    'reverse the rows',
    rows
      .map(([line]) => line)
      .reverse()
      .join(''),
  );
  const [first, second] = rows;
  if (!first || !second) throw new Error('Expected two written limit rows');
  for (const [line, key, raw] of rows) {
    yield candidate('swap value type', key!, text.replace(line, `${key}: false\n`));
    const repeated = text.replace(line, line + `${key}: ${Number(raw) + 1}\n`);
    expect(() => parseLimitsYaml(repeated)).toThrow();
    yield candidate('repeat key with a different value', key!, repeated);
  }
  yield candidate('unknown key', 'append a row', text + 'UNKNOWN_FIXTURE_LIMIT: 1\n');
  yield candidate('comment', 'append a comment', text + '# outside the writer\n');
  yield candidate('comment only', 'empty mapping by comment', '# no overrides\n\n');
  yield candidate(
    'anchor and alias',
    'two rows share a scalar',
    text
      .replace(first[0], `${first[1]}: &shared ${first[2]}\n`)
      .replace(second[0], `${second[1]}: *shared\n`),
  );
}

async function checkHolder(holder: Holder, file: string) {
  const writerText = await drawText(holder, file);
  const failures = new Map<string, { first: string; count: number }>();
  function record(family: string, detail: string) {
    const existing = failures.get(family);
    if (existing) existing.count += 1;
    else failures.set(family, { first: detail, count: 1 });
  }
  async function check(
    family: string,
    detail: string,
    place: (path: string) => Promise<unknown>,
    start?: Candidate['start'],
  ) {
    await withTempDir('engine-holder-reader-', async (dir) => {
      await place(join(dir, file));
      const install = await allocateTestInstall(dir);
      const result = await startSecondStep(dir, { install, nowMs: () => 1 }).then(
        (engine) => ({ engine }),
        (error: unknown) => ({ error }),
      );
      if ('engine' in result) {
        try {
          const health = await endpoint(result.engine.url, routes.health);
          await health.text();
          if (!start) record(family, `${detail}: daemon served health (HTTP ${health.status})`);
          else if (!health.ok) record(family, `${detail}: health returned HTTP ${health.status}`);
        } finally {
          await result.engine.stop();
        }
      } else {
        const code = (result.error as { code?: unknown } | null)?.code;
        const namedDamage =
          code === `damaged_${holder}_holder` && String(result.error).includes(file);
        if (start === 'required' || !namedDamage) {
          record(family, `${detail}: ${String(result.error)} [${String(code)}]`);
        }
        const address = `http://${install.host}:${install.port}`;
        const health = await endpoint(address, routes.health).catch(() => undefined);
        if (health) {
          await health.text();
          record(family, `${detail}: refused startup still served HTTP ${health.status}`);
        }
      }
    });
  }
  await check('absent', file, async () => {}, 'required');
  await check('writer text', file, (path) => writeFile(path, writerText), 'required');
  await check('directory', file, (path) => mkdir(path));
  await check('symlink', 'dangling', (path) => symlink(path + '.missing', path));
  await check('symlink', 'to writer text', async (path) => {
    const target = path + '.target';
    await writeFile(target, writerText);
    await symlink(target, path);
  });
  const rootValues = ['', ' \n', 'null', 'true', 'false', '1', '"fixture"', '[]'];
  if (holder !== 'limits') rootValues.push('{}');
  else rootValues.push(new Date(0).toISOString().split('T')[0]!);
  const edits = holder === 'limits' ? limitsEdits(writerText) : jsonEdits(writerText);
  const text = writerText.toString().trimEnd();
  const cutoff = holder === 'limits' ? text.lastIndexOf(':') + 1 : text.length - 1;
  const variants = [
    ...rootValues.map((value) => candidate('wrong root', JSON.stringify(value), value)),
    candidate('cut short', 'truncate the last line', text.slice(0, cutoff)),
    ...edits,
  ];
  const checked = new Set<string>();
  for (const { family, detail, bytes, start } of variants) {
    const id = `${family}:${bytes.toString('hex')}`;
    if (bytes.equals(writerText) || checked.has(id)) continue;
    checked.add(id);
    await check(family, detail, (path) => writeFile(path, bytes), start);
  }
  expect([...failures]).toEqual([]);
}

// Each timeout covers a generated matrix of real daemon starts and loopback health probes.
test(
  'must-hold: policy holder matches its writer',
  () => checkHolder('policy', 'policy.json'),
  DEFAULT_LIMITS.SURFACE_WAIT_BUDGET_MS,
);
test(
  'must-hold: unlock holder matches its writer',
  () => checkHolder('unlock', 'unlock.json'),
  DEFAULT_LIMITS.SURFACE_WAIT_BUDGET_MS,
);
test(
  'must-hold: limits holder matches its writer',
  () => checkHolder('limits', 'limits.yaml'),
  DEFAULT_LIMITS.SURFACE_WAIT_BUDGET_MS,
);
