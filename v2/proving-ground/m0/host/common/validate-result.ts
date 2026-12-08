/**
 * Rule 2 strict result validator.
 *
 * Every test that inspects real user data or Sparta's stored sign-in metadata
 * writes one JSON file validated through this schema checker. It permits only
 * finite numbers, booleans, null, arrays, plain objects with declared keys,
 * and strings strictly belonging to a schema-defined allowlist and <= 40 chars.
 */

export const MAX_ALLOWED_STRING_LEN = 40;

export type FieldSchema =
  | { kind: 'number'; integer?: boolean }
  | { kind: 'boolean' }
  | { kind: 'null' }
  | { kind: 'enum'; values: readonly string[] }
  | { kind: 'nullable'; inner: FieldSchema }
  | { kind: 'array'; item: FieldSchema; maxItems?: number }
  | { kind: 'object'; properties: Record<string, FieldSchema>; required?: readonly string[] }
  | { kind: 'record'; keyEnum: readonly string[]; value: FieldSchema };

export interface ValidationIssue {
  path: string;
  reason: string;
}

export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
}

export function validateAgainstSchema(value: unknown, schema: FieldSchema, path = '$'): ValidationResult {
  const issues: ValidationIssue[] = [];
  checkValue(value, schema, path, issues);
  return { ok: issues.length === 0, issues };
}

export function assertValidResult(value: unknown, schema: FieldSchema): void {
  const res = validateAgainstSchema(value, schema);
  if (!res.ok) {
    const detail = res.issues.slice(0, 8).map((i) => `${i.path}: ${i.reason}`).join('; ');
    throw new Error(`Result validation failed (${res.issues.length} issue(s)): ${detail}`);
  }
}

function checkValue(value: unknown, schema: FieldSchema, path: string, issues: ValidationIssue[]): void {
  switch (schema.kind) {
    case 'null': {
      if (value !== null) issues.push({ path, reason: 'expected null' });
      return;
    }
    case 'boolean': {
      if (typeof value !== 'boolean') issues.push({ path, reason: 'expected boolean' });
      return;
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        issues.push({ path, reason: 'expected finite number' });
        return;
      }
      if (schema.integer && !Number.isInteger(value)) {
        issues.push({ path, reason: 'expected integer' });
      }
      return;
    }
    case 'enum': {
      if (typeof value !== 'string') {
        issues.push({ path, reason: 'expected allowlisted string' });
        return;
      }
      if (value.length > MAX_ALLOWED_STRING_LEN) {
        issues.push({ path, reason: `string exceeds ${MAX_ALLOWED_STRING_LEN} chars` });
        return;
      }
      if (!schema.values.includes(value)) {
        issues.push({ path, reason: 'string not in schema allowlist' });
      }
      return;
    }
    case 'nullable': {
      if (value === null) return;
      checkValue(value, schema.inner, path, issues);
      return;
    }
    case 'array': {
      if (!Array.isArray(value)) {
        issues.push({ path, reason: 'expected array' });
        return;
      }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        issues.push({ path, reason: `array exceeds maxItems (${schema.maxItems})` });
        return;
      }
      for (let i = 0; i < value.length; i += 1) {
        checkValue(value[i], schema.item, `${path}[${i}]`, issues);
      }
      return;
    }
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        issues.push({ path, reason: 'expected object' });
        return;
      }
      const record = value as Record<string, unknown>;
      const required = new Set(schema.required ?? Object.keys(schema.properties));
      for (const reqKey of required) {
        if (!(reqKey in record)) {
          issues.push({ path: `${path}.${reqKey}`, reason: 'missing required key' });
        }
      }
      for (const [k, v] of Object.entries(record)) {
        if (k.length > MAX_ALLOWED_STRING_LEN) {
          issues.push({ path: `${path}.${k.slice(0, 16)}...`, reason: `key exceeds ${MAX_ALLOWED_STRING_LEN} chars` });
          continue;
        }
        const propSchema = schema.properties[k];
        if (!propSchema) {
          issues.push({ path: `${path}.${k}`, reason: 'undeclared object key' });
          continue;
        }
        checkValue(v, propSchema, `${path}.${k}`, issues);
      }
      return;
    }
    case 'record': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        issues.push({ path, reason: 'expected record object' });
        return;
      }
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (k.length > MAX_ALLOWED_STRING_LEN || !schema.keyEnum.includes(k)) {
          issues.push({ path: `${path}[key]`, reason: 'record key not in schema allowlist' });
          continue;
        }
        checkValue(v, schema.value, `${path}.${k}`, issues);
      }
      return;
    }
  }
}
