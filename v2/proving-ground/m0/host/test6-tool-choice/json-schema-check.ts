/**
 * Minimal JSON Schema check for M0 test 6 tool arguments. Covers exactly the keywords the
 * test 6 tool tables use: type (string, number, integer, boolean, array, object, null),
 * enum, required, properties, additionalProperties: false, items, oneOf, minimum, maximum.
 * Returns short codes `<path>:<reason>` (path = property names joined by dots, capped).
 */

type Schema = Record<string, unknown>;

const MAX_CODE_LEN = 40;

function typeOk(type: string, v: unknown): boolean {
  switch (type) {
    case 'string': return typeof v === 'string';
    case 'number': return typeof v === 'number' && Number.isFinite(v);
    case 'integer': return typeof v === 'number' && Number.isInteger(v);
    case 'boolean': return typeof v === 'boolean';
    case 'null': return v === null;
    case 'array': return Array.isArray(v);
    case 'object': return v !== null && typeof v === 'object' && !Array.isArray(v);
    default: return true;
  }
}

function code(path: string, reason: string): string {
  const safePath = (path || '$').replace(/[^A-Za-z0-9_.]/g, '_');
  const room = MAX_CODE_LEN - reason.length - 1;
  return `${safePath.slice(0, Math.max(1, room))}:${reason}`;
}

function check(v: unknown, s: Schema, path: string, out: string[]): void {
  if (Array.isArray(s.oneOf)) {
    const matches = (s.oneOf as Schema[]).filter((alt) => {
      const sub: string[] = [];
      check(v, alt, path, sub);
      return sub.length === 0;
    }).length;
    if (matches !== 1) out.push(code(path, matches === 0 ? 'oneOf' : 'oneOf_many'));
    return;
  }
  if (typeof s.type === 'string' && !typeOk(s.type, v)) {
    out.push(code(path, 'type'));
    return;
  }
  if (Array.isArray(s.enum) && !s.enum.some((e) => e === v)) out.push(code(path, 'enum'));
  if (typeof v === 'number') {
    if (typeof s.minimum === 'number' && v < s.minimum) out.push(code(path, 'minimum'));
    if (typeof s.maximum === 'number' && v > s.maximum) out.push(code(path, 'maximum'));
  }
  if (Array.isArray(v) && s.items && typeof s.items === 'object') {
    v.forEach((item) => check(item, s.items as Schema, `${path}[]`, out));
  }
  if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
    const rec = v as Record<string, unknown>;
    const props = (s.properties ?? {}) as Record<string, Schema>;
    for (const req of (s.required as string[] | undefined) ?? []) {
      if (!(req in rec)) out.push(code(path ? `${path}.${req}` : req, 'required'));
    }
    for (const [k, val] of Object.entries(rec)) {
      const sub = path ? `${path}.${k}` : k;
      if (k in props) check(val, props[k]!, sub, out);
      else if (s.additionalProperties === false) out.push(code(sub, 'additional'));
    }
  }
}

/** Empty array = valid. */
export function schemaErrors(args: unknown, schema: Record<string, unknown>): string[] {
  const out: string[] = [];
  check(args, schema, '', out);
  return out;
}
