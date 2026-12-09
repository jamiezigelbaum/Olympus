// must-hold: damaged holders stop startup — startEngineDaemon with files written by the test.
// must-hold: engine logs codes and places — composed Bun daemon, loopback HTTP and SIGTERM.
// must-hold: every ordered stop step may fail — stop() on a composed Bun daemon.

import { execFile } from 'node:child_process';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import ts from 'typescript';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { ENGINE_V1_ROUTES as routes } from '../src/engine/api-types.ts';
import { startSecondStep } from './engine-second-step-fixture.ts';
import { endpoint } from './engine-wall-fixture.ts';

const fixture = fileURLToPath(new URL('./engine-thirteenth-step-child.ts', import.meta.url));

const holders = {
  'unlock.json': { version: 1, passkeys: [], phrase: null, sessions: [], links: [] },
  'policy.json': {
    version: 1,
    policy_prompt: '',
    secure_send_mode: 'ask_me_first',
    owner_direct_send_target: null,
    spending_caps_microusd: {},
    approved_limit_raises: {},
    updated_at: 1,
  },
  'limits.yaml': { DB_BUSY_TIMEOUT_MS: DEFAULT_LIMITS.DB_BUSY_TIMEOUT_MS },
};

test('must-hold: damaged holders stop startup', async () => {
  const findings: string[] = [];
  for (const [file, valid] of Object.entries(holders)) {
    const cases = {
      absent: undefined,
      valid:
        file === 'limits.yaml'
          ? `DB_BUSY_TIMEOUT_MS: ${DEFAULT_LIMITS.DB_BUSY_TIMEOUT_MS}\n`
          : JSON.stringify(valid),
      null: 'null',
      empty: '',
      whitespace: ' \n',
      false: 'false',
      number: '1',
      string: '"fixture"',
      array: '[]',
      'cut-off': JSON.stringify(valid).slice(0, -1),
      'unknown key': JSON.stringify({ ...valid, unexpected: true }),
    };
    for (const [name, content] of Object.entries(cases)) {
      await withTempDir('engine-holder-shape-', async (dir) => {
        const path = join(dir, file);
        if (content !== undefined) await writeFile(path, content);
        const result = await startSecondStep(dir).then(
          (engine) => ({ engine }),
          (error: unknown) => ({ error }),
        );
        const label = `${file} / ${name}`;
        if ('engine' in result) {
          try {
            if (name === 'absent' || name === 'valid') {
              const health = await endpoint(result.engine.url, routes.health);
              if (!health.ok) findings.push(`${label}: daemon did not serve health`);
              await health.text();
            } else {
              findings.push(`${label}: daemon started`);
            }
          } finally {
            await result.engine.stop();
          }
        } else if (name === 'absent' || name === 'valid') {
          findings.push(`${label}: daemon refused valid startup: ${String(result.error)}`);
        } else {
          const code = (result.error as { code?: unknown } | null)?.code;
          const holder = file.slice(0, file.indexOf('.'));
          if (typeof code !== 'string' || !code.toLowerCase().includes(holder)) {
            findings.push(`${label}: refusal lacks a code naming the holder`);
          }
        }
      });
    }
  }
  expect(findings).toEqual([]);
});

async function runFixture(mode: string, fault = '') {
  return withTempDir('engine-thirteenth-step-', async (dir) => {
    return promisify(execFile)(process.execPath, [fixture, dir, mode, fault], {
      timeout: DEFAULT_LIMITS.DB_BUSY_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
  });
}

function findInventory(node: ts.Node, name: string): ts.VariableDeclaration | undefined {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
    return node;
  }
  return node.forEachChild((child) => findInventory(child, name));
}

// Read the named inventory declarations as data. The test only runs the daemon's public door.
// A stop row can be its id or a descriptor with an id and run function.
async function inventory(name: 'ENGINE_LOG_CODES' | 'ENGINE_STOP_STEPS') {
  const dir = new URL('../src/engine/', import.meta.url);
  for (const file of await readdir(dir)) {
    if (!file.endsWith('.ts')) continue;
    const source = await readFile(new URL(file, dir), 'utf8');
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
    const declaration = findInventory(ast, name);
    if (!declaration?.initializer) continue;
    let list = declaration.initializer;
    while (ts.isAsExpression(list) || ts.isSatisfiesExpression(list)) {
      list = list.expression;
    }
    if (!ts.isArrayLiteralExpression(list)) {
      throw new Error(`${name} must be a closed list in ${file}`);
    }
    const entries = list.elements.map((entry) => {
      if (ts.isStringLiteral(entry)) return entry.text;
      if (name === 'ENGINE_STOP_STEPS' && ts.isObjectLiteralExpression(entry)) {
        const id = entry.properties.find((property) => property.name?.getText(ast) === 'id');
        if (id && ts.isPropertyAssignment(id) && ts.isStringLiteral(id.initializer)) {
          return id.initializer.text;
        }
      }
      throw new Error(`${name} has a row without a literal id in ${file}`);
    });
    expect(entries.length).toBeGreaterThan(0);
    expect(new Set(entries).size).toBe(entries.length);
    return entries;
  }
  return undefined;
}

test('must-hold: engine logs codes and places', async () => {
  const cases = [
    'startup',
    'background start',
    'route',
    'session renewal',
    'HTTP send',
    'HTTP fallback',
    'approval reconcile',
    'restart request',
    'restart shutdown',
    'signal shutdown',
  ];
  const codes = await inventory('ENGINE_LOG_CODES');
  const logged = new Set<string>();
  const findings: string[] = [];
  for (const name of cases) {
    const { stdout, stderr } = await runFixture(name);
    const lines = stdout.split('\n');
    expect(lines).toContain(`fixture fault reached: ${name}`);
    const output = [...lines.filter((line) => !line.startsWith('fixture fault reached: ')), stderr]
      .join('\n')
      .replaceAll('\\n', '\n');
    for (const canary of ['MauveThistle', 'AmberStarling', 'IndigoClover', 'SilverWren']) {
      if (output.includes(canary)) findings.push(`${name}: leaked ${canary}`);
    }
    if (!/\bFixtureFault\b/.test(output) || !/^\s*at\s+/m.test(output)) {
      findings.push(`${name}: missing exception class or stack frames`);
    }
    if (codes) {
      const words: string[] = output.match(/[A-Za-z][A-Za-z0-9_-]*/g) ?? [];
      const used = codes.filter((code) => words.includes(code));
      if (used.length === 0) findings.push(`${name}: no closed log code emitted`);
      for (const code of used) logged.add(code);
    }
  }
  if (!codes) findings.push('ENGINE_LOG_CODES inventory is absent');
  for (const code of codes ?? []) {
    if (!logged.has(code)) findings.push(`no daemon fault exercised log code ${code}`);
  }
  expect(findings).toEqual([]);
});

test('must-hold: every ordered stop step may fail', async () => {
  const clean = await runFixture('stop');
  const steps = await inventory('ENGINE_STOP_STEPS');
  const findings: string[] = [];
  if (!steps) findings.push('ENGINE_STOP_STEPS ordered inventory is absent');
  const observed = JSON.parse(clean.stdout) as { observed: string[]; faults: string[] };
  expect(observed.observed).toContain('closeAllConnections');
  expect(observed.faults).toEqual([]);
  const order = steps ?? observed.observed;
  expect(observed.observed).toEqual(order);
  for (const step of order) {
    const { stdout } = await runFixture('stop', step);
    const result = JSON.parse(stdout) as typeof observed;
    expect(result.observed).toEqual(order);
    expect(result.faults).toEqual([step]);
  }
  expect(findings).toEqual([]);
});
