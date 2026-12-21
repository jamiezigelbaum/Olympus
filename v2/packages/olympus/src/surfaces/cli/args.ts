// CLI argument, filter, and span parsing for `olympus` (Plan 5.1, Amendment 4, freeze review L).
import type { ItemFilter, MediaKind, ReadSpan } from '@olympus/memory-core';

export interface ParsedArgs {
  readonly command: string;
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, readonly string[]>;
  readonly bools: ReadonlyMap<string, boolean>;
}

const VALUE_FLAGS = new Set([
  'data-dir',
  'port',
  'source',
  'account-id',
  'conversation',
  'conversation-id',
  'conversation-query',
  'folder',
  'folder-id',
  'max-items',
  'person',
  'author',
  'parent-item-id',
  'media-kind',
  'date-field',
  'after',
  'before',
  'kind',
  'group-by',
  'sort',
  'limit',
  'cursor',
  'call-id',
  'session-id',
  'item-id',
  'last-n',
  'order',
  'span',
  'out',
  'passphrase',
  'ssh-host',
  'local-port',
  'url',
  'token',
  'state-dir',
  'watch',
  'interval',
  'label',
  'surface',
  'id',
  'dashboard-url',
  'backend',
  'user',
  'group',
]);

const BOOL_FLAGS = new Set([
  'json',
  'help',
  'fix',
  'ingestion',
  'include-participants',
  'dry-run',
  'junk-only',
  'skipped-folders-only',
  'from-me',
  'top-level-only',
  'has-attachment',
  'deep-read',
  'include-media',
  'include-credentials',
  'remove-accounts',
  'check',
  'now',
  'install',
  'uninstall',
  'status',
  'open-settings',
  'clear',
  'secure-agent',
  'system',
  'daemon',
]);

const STRING_FILTERS: readonly [string, keyof ItemFilter][] = [
  ['account-id', 'account_id'],
  ['conversation-id', 'conversation_id'],
  ['conversation-query', 'conversation_query'],
  ['folder', 'folder'],
  ['person', 'person'],
  ['author', 'author'],
  ['parent-item-id', 'parent_item_id'],
  ['date-field', 'date_field'],
];

export function parseArgv(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const bools = new Map<string, boolean>();
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (!tok.startsWith('--')) {
      positionals.push(tok);
      continue;
    }
    const body = tok.slice(2);
    const eq = body.indexOf('=');
    const key = eq >= 0 ? body.slice(0, eq) : body;
    if (eq >= 0) {
      if (!VALUE_FLAGS.has(key)) {
        throw new Error(`Unknown option: --${key}`);
      }
      flags.set(key, [...(flags.get(key) ?? []), body.slice(eq + 1)]);
    } else if (key.startsWith('no-')) {
      const base = key.slice('no-'.length);
      if (!BOOL_FLAGS.has(base)) {
        throw new Error(`Unknown option: --${key}`);
      }
      bools.set(base, false);
    } else if (VALUE_FLAGS.has(key)) {
      const next = argv[++i];
      if (next === undefined) {
        throw new Error(`Missing value for --${key}`);
      }
      flags.set(key, [...(flags.get(key) ?? []), next]);
    } else if (BOOL_FLAGS.has(key)) {
      bools.set(key, true);
    } else {
      throw new Error(`Unknown option: --${key}`);
    }
  }
  return {
    command: positionals[0] ?? '',
    positionals: positionals.slice(1),
    flags,
    bools,
  };
}

export const flagStr = (p: ParsedArgs, k: string): string | undefined => p.flags.get(k)?.at(-1);
export const flagList = (p: ParsedArgs, k: string): readonly string[] | undefined => p.flags.get(k);

export function flagInt(p: ParsedArgs, k: string): number | undefined {
  const v = flagStr(p, k);
  if (v === undefined) {
    return undefined;
  }
  const n = Number(v);
  if (!Number.isInteger(n)) {
    throw new Error(`--${k} must be an integer`);
  }
  return n;
}

function flagTimestamp(p: ParsedArgs, k: string): number | undefined {
  const v = flagStr(p, k);
  if (v === undefined) {
    return undefined;
  }
  const n = /^-?\d+$/.test(v) ? Number(v) : Date.parse(v);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid timestamp for --${k}: ${v}`);
  }
  return n;
}

export function parseItemFilter(p: ParsedArgs): ItemFilter {
  const f: Record<string, unknown> = {};
  const sources = flagList(p, 'source');
  const mediaKinds = flagList(p, 'media-kind') as readonly MediaKind[] | undefined;
  if (sources && sources.length > 0) {
    f.source = sources.length === 1 ? sources[0]! : [...sources];
  }
  for (const [flag, key] of STRING_FILTERS) {
    const v = flagStr(p, flag);
    if (v) {
      f[key] = v;
    }
  }
  if (p.bools.has('from-me')) {
    f.from_me = p.bools.get('from-me');
  }
  if (p.bools.has('top-level-only')) {
    f.top_level_only = p.bools.get('top-level-only');
  }
  if (p.bools.has('has-attachment')) {
    f.has_attachment = p.bools.get('has-attachment');
  }
  if (mediaKinds && mediaKinds.length > 0) {
    f.media_kind = mediaKinds.length === 1 ? mediaKinds[0]! : [...mediaKinds];
  }
  const after = flagTimestamp(p, 'after');
  const before = flagTimestamp(p, 'before');
  if (after !== undefined) {
    f.after = after;
  }
  if (before !== undefined) {
    f.before = before;
  }
  return f as ItemFilter;
}

export function parseSpan(raw: string): ReadSpan {
  const [item_id, s, e, widen, extra] = raw.split(':');
  const start_char = Number(s);
  const end_char = Number(e);
  if (
    !item_id ||
    !s ||
    !e ||
    extra !== undefined ||
    !Number.isInteger(start_char) ||
    !Number.isInteger(end_char)
  ) {
    throw new Error('--span must be item_id:start_char:end_char[:none|section]');
  }
  return {
    item_id,
    start_char,
    end_char,
    ...(widen ? { widen: widen as ReadSpan['widen'] } : {}),
  };
}
