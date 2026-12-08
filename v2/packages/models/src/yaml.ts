// Minimal strict YAML parser for models.yaml until js-yaml is added to package.json (contract request).

interface Line { readonly indent: number; readonly text: string; readonly lineNo: number; }

function scanOutsideQuotes(text: string, onChar: (ch: string, i: number) => boolean): number {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote !== null) {
      if (quote === '"' && ch === '\\') i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (onChar(ch, i)) return i;
  }
  return -1;
}

const stripComment = (raw: string): string => {
  const idx = scanOutsideQuotes(raw, (ch, i) => ch === '#' && (i === 0 || raw[i - 1] === ' ' || raw[i - 1] === '\t'));
  return (idx >= 0 ? raw.slice(0, idx) : raw).trimEnd();
};

const findKeyColon = (text: string): number =>
  scanOutsideQuotes(text, (ch, i) => ch === ':' && (i + 1 === text.length || text[i + 1] === ' '));

function splitFlow(inner: string): string[] {
  const parts: string[] = [];
  let start = 0, depth = 0;
  scanOutsideQuotes(inner, (ch, i) => {
    if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) { parts.push(inner.slice(start, i).trim()); start = i + 1; }
    return false;
  });
  const tail = inner.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseScalar(raw: string, lineNo: number): unknown {
  const s = raw.trim();
  if (!s || s === 'null' || s === '~') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) return JSON.parse(s) as string;
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1).replace(/''/g, "'");
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    return inner ? splitFlow(inner).map((p) => parseScalar(p, lineNo)) : [];
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const obj: Record<string, unknown> = {};
    const inner = s.slice(1, -1).trim();
    for (const part of inner ? splitFlow(inner) : []) {
      const c = findKeyColon(part);
      if (c < 0) throw new Error(`Invalid YAML flow mapping at line ${lineNo}: ${part}`);
      obj[String(parseScalar(part.slice(0, c), lineNo))] = parseScalar(part.slice(c + 1), lineNo);
    }
    return obj;
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) return Number(s);
  if (/^-?\d[\d_]*$/.test(s)) return Number(s.replace(/_/g, ''));
  return s;
}

function parseEntry(lines: readonly Line[], pos: { i: number }, baseIndent: number): [string, unknown] {
  const line = lines[pos.i]!;
  const colon = findKeyColon(line.text);
  if (colon <= 0) throw new Error(`Expected YAML mapping entry at line ${line.lineNo}: "${line.text}"`);
  const key = String(parseScalar(line.text.slice(0, colon), line.lineNo));
  const rest = line.text.slice(colon + 1).trim();
  pos.i += 1;
  if (rest) return [key, parseScalar(rest, line.lineNo)];
  const next = lines[pos.i];
  return !next || next.indent <= baseIndent ? [key, null] : [key, parseBlock(lines, pos, next.indent)];
}

function parseBlock(lines: readonly Line[], pos: { i: number }, minIndent: number): unknown {
  const first = lines[pos.i];
  if (!first || first.indent < minIndent) return null;
  const base = first.indent;
  if (first.text === '-' || first.text.startsWith('- ')) {
    const arr: unknown[] = [];
    while (pos.i < lines.length && lines[pos.i]!.indent === base && (lines[pos.i]!.text === '-' || lines[pos.i]!.text.startsWith('- '))) {
      const line = lines[pos.i++]!;
      const rest = line.text.slice(1).trim();
      if (!rest) { arr.push(parseBlock(lines, pos, base + 1)); continue; }
      const c = findKeyColon(rest);
      if (c > 0 && !rest.startsWith('{') && !rest.startsWith('[')) {
        const obj: Record<string, unknown> = {};
        const v = rest.slice(c + 1).trim();
        obj[String(parseScalar(rest.slice(0, c), line.lineNo))] = v ? parseScalar(v, line.lineNo) : parseBlock(lines, pos, base + 2);
        while (pos.i < lines.length && lines[pos.i]!.indent > base) { const [k, val] = parseEntry(lines, pos, lines[pos.i]!.indent); obj[k] = val; }
        arr.push(obj);
      } else arr.push(parseScalar(rest, line.lineNo));
    }
    return arr;
  }
  const obj: Record<string, unknown> = {};
  while (pos.i < lines.length && lines[pos.i]!.indent >= base) {
    if (lines[pos.i]!.indent > base) throw new Error(`Unexpected YAML indentation at line ${lines[pos.i]!.lineNo}`);
    const [k, v] = parseEntry(lines, pos, base);
    obj[k] = v;
  }
  return obj;
}

export function parseYaml(text: string): unknown {
  const lines: Line[] = [];
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const s = stripComment(raw);
    if (s.trim()) lines.push({ indent: s.length - s.trimStart().length, text: s.trimStart(), lineNo: i + 1 });
  }
  return lines.length === 0 ? null : parseBlock(lines, { i: 0 }, lines[0]!.indent);
}
