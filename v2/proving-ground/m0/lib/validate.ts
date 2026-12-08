/**
 * Result validator enforcing Rule 2 (numbers by construction).
 *
 * Rejects:
 *  - any string not in the schema's fixed allowlist enum
 *  - any string longer than 40 characters
 *  - any object key not declared in the schema (or key enum) or > 40 chars
 *  - any non-finite number (NaN / Infinity)
 *  - any type mismatch
 *
 * CLI usage:
 *   bun lib/validate.ts <test-id> <json-file>
 *   bun lib/validate.ts --self-test
 */
import { readFileSync } from 'node:fs';
import { MAX_STRING_LEN, TEST_IDS, TEST_SCHEMAS, type SchemaNode, type TestId } from './schemas.ts';

export interface ValidationFailure {
  path: string;
  reason: string;
}

export interface ValidationResult {
  ok: boolean;
  failures: ValidationFailure[];
}

function assertSchemaEnumsValid(node: SchemaNode, path: string): void {
  if (node.kind === 'enum') {
    for (const v of node.values) {
      if (v.length > MAX_STRING_LEN) {
        throw new Error(`Schema enum value at ${path} exceeds ${MAX_STRING_LEN} chars`);
      }
    }
  } else if (node.kind === 'array') {
    assertSchemaEnumsValid(node.item, `${path}[]`);
  } else if (node.kind === 'object') {
    for (const [k, child] of Object.entries(node.properties)) {
      if (k.length > MAX_STRING_LEN) {
        throw new Error(`Schema key ${k} at ${path} exceeds ${MAX_STRING_LEN} chars`);
      }
      assertSchemaEnumsValid(child, `${path}.${k}`);
    }
  } else if (node.kind === 'record') {
    for (const k of node.keyEnum) {
      if (k.length > MAX_STRING_LEN) {
        throw new Error(`Schema record key at ${path} exceeds ${MAX_STRING_LEN} chars`);
      }
    }
    assertSchemaEnumsValid(node.value, `${path}.*`);
  }
}

for (const id of TEST_IDS) {
  assertSchemaEnumsValid(TEST_SCHEMAS[id], id);
}

function walk(value: unknown, node: SchemaNode, path: string, failures: ValidationFailure[]): void {
  if (value === null) {
    if (node.kind === 'null' || ('nullable' in node && node.nullable)) return;
    failures.push({ path, reason: `unexpected null for ${node.kind}` });
    return;
  }

  switch (node.kind) {
    case 'null':
      failures.push({ path, reason: 'expected null' });
      return;

    case 'boolean':
      if (typeof value !== 'boolean') failures.push({ path, reason: `expected boolean, got ${typeof value}` });
      return;

    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        failures.push({ path, reason: 'expected finite number' });
      }
      return;

    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isSafeInteger(value)) {
        failures.push({ path, reason: 'expected safe integer' });
      }
      return;

    case 'enum':
      if (typeof value !== 'string') {
        failures.push({ path, reason: `expected enum string, got ${typeof value}` });
        return;
      }
      if (value.length > MAX_STRING_LEN) {
        failures.push({ path, reason: `string length ${value.length} exceeds ${MAX_STRING_LEN}` });
        return;
      }
      if (!node.values.includes(value)) {
        failures.push({ path, reason: 'string not in schema allowlist' });
      }
      return;

    case 'array':
      if (!Array.isArray(value)) {
        failures.push({ path, reason: `expected array, got ${typeof value}` });
        return;
      }
      if (node.maxItems !== undefined && value.length > node.maxItems) {
        failures.push({ path, reason: `array length ${value.length} exceeds max ${node.maxItems}` });
      }
      for (let i = 0; i < value.length; i++) {
        walk(value[i], node.item, `${path}[${i}]`, failures);
      }
      return;

    case 'object': {
      if (typeof value !== 'object' || Array.isArray(value)) {
        failures.push({ path, reason: 'expected plain object' });
        return;
      }
      const obj = value as Record<string, unknown>;
      const optionalSet = new Set(node.optional ?? []);
      const declaredKeys = new Set(Object.keys(node.properties));

      for (const key of Object.keys(obj)) {
        if (key.length > MAX_STRING_LEN) {
          failures.push({ path: `${path}.<key>`, reason: `object key length exceeds ${MAX_STRING_LEN}` });
        } else if (!declaredKeys.has(key)) {
          failures.push({ path: `${path}.<undeclared>`, reason: 'undeclared object key' });
        }
      }

      for (const [key, childSchema] of Object.entries(node.properties)) {
        if (!(key in obj)) {
          if (!optionalSet.has(key)) {
            failures.push({ path: `${path}.${key}`, reason: 'missing required key' });
          }
          continue;
        }
        walk(obj[key], childSchema, `${path}.${key}`, failures);
      }
      return;
    }

    case 'record': {
      if (typeof value !== 'object' || Array.isArray(value)) {
        failures.push({ path, reason: 'expected plain object for record' });
        return;
      }
      const obj = value as Record<string, unknown>;
      const allowedKeys = new Set(node.keyEnum);
      for (const [key, childVal] of Object.entries(obj)) {
        if (key.length > MAX_STRING_LEN) {
          failures.push({ path: `${path}.<key>`, reason: `record key length exceeds ${MAX_STRING_LEN}` });
          continue;
        }
        if (!allowedKeys.has(key)) {
          failures.push({ path: `${path}.<key>`, reason: 'record key not in schema allowlist' });
          continue;
        }
        walk(childVal, node.value, `${path}.${key}`, failures);
      }
      return;
    }
  }
}

export function validateResult(testId: TestId, payload: unknown): ValidationResult {
  const schema = TEST_SCHEMAS[testId];
  if (!schema) {
    return { ok: false, failures: [{ path: '$', reason: 'unknown test_id' }] };
  }
  const failures: ValidationFailure[] = [];
  walk(payload, schema, '$', failures);
  return { ok: failures.length === 0, failures };
}

function runSelfTest(): void {
  const validGenerate = {
    test_id: 'generate',
    status: 'ok',
    data_mode: 'synthetic',
    platform: 'darwin',
    arch: 'arm64',
    seed: 42,
    elapsed_ms: 12.5,
    errors: [],
    sources_created: 2,
    items_created: 10,
    chunks_created: 10,
    vectors_created: 10,
    photos_created: 5,
    fixture_files_created: 7,
    per_source_items: { 'gmail.email': 5, 'local.files': 5 },
  };
  const rOk = validateResult('generate', validGenerate);
  if (!rOk.ok) {
    console.error('self-test failed on valid payload:', rOk.failures);
    process.exit(1);
  }

  const badCases: Array<[string, unknown]> = [
    ['freeform string in status', { ...validGenerate, status: 'hello world user text' }],
    ['over-40-char string', { ...validGenerate, status: 'a'.repeat(41) }],
    ['undeclared key', { ...validGenerate, leaked_secret: 123 }],
    ['bad record key', { ...validGenerate, per_source_items: { 'private-user-chat-name': 1 } }],
    ['NaN number', { ...validGenerate, elapsed_ms: Number.NaN }],
    ['float in integer field', { ...validGenerate, items_created: 3.14 }],
  ];
  for (const [label, payload] of badCases) {
    const r = validateResult('generate', payload);
    if (r.ok) {
      console.error(`self-test FAILED: validator accepted ${label}`);
      process.exit(1);
    }
  }
  console.log(`validate self-test passed (${badCases.length} negative cases rejected, 1 positive accepted)`);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === '--self-test') {
    runSelfTest();
    process.exit(0);
  }
  const [testIdArg, jsonPath] = args;
  if (!testIdArg || !jsonPath || !(TEST_IDS as readonly string[]).includes(testIdArg)) {
    console.error('Usage: bun lib/validate.ts <test-id> <json-file> | --self-test');
    process.exit(2);
  }
  const raw = readFileSync(jsonPath, 'utf8');
  const parsed = JSON.parse(raw);
  const res = validateResult(testIdArg as TestId, parsed);
  if (!res.ok) {
    console.error(`VALIDATION FAILED (${testIdArg}): ${res.failures.length} error(s)`);
    for (const f of res.failures.slice(0, 20)) {
      console.error(`  ${f.path}: ${f.reason}`);
    }
    process.exit(1);
  }
  console.log(`VALID (${testIdArg}): ${jsonPath}`);
}
