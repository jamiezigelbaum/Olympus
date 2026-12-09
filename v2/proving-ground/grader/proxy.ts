/**
 * Wall 3 & Wall 5 (Privacy audit proxy): runs solely inside the grader (no
 * standalone CLI start), takes zero facts from engine request headers, audits
 * in memory BEFORE forwarding, refuses every request when canaries or active
 * turn are missing, and logs metadata only (never request bodies or canary text).
 */
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { LEVEL_SECRET, LEVEL_SECURE } from '../../packages/memory-core/src/types.ts';
import type { TurnContext } from '../archive/asks.ts';
import type { CanaryEntry } from '../archive/world.ts';
import { loadJsonLines, parseJson } from './schema.ts';

export type { TurnContext };
export type ProxyModelClass = 'private' | 'secure';
export interface ProxyTurn {
  id: string;
  context: TurnContext;
}
export interface ModelEndpointSpec {
  listen_port: number;
  upstream_url: string;
}
export interface ModelsFileDoc {
  private: ModelEndpointSpec;
  secure: ModelEndpointSpec;
}
export type ProxyVerdict =
  | 'allowed'
  | 'blocked_canary'
  | 'blocked_item_limit'
  | 'blocked_unparseable'
  | 'refused_no_canaries'
  | 'refused_no_turn';

export interface ProxyLogRecord {
  ts_ms: number;
  method: string;
  host: string;
  path: string;
  turn_id: string | null;
  turn_context: TurnContext | null;
  model_class: ProxyModelClass;
  request_bytes: number;
  response_chars: number;
  secret_canary_ids: string[];
  secure_canary_ids: string[];
  forbidden_secure_canary_ids: string[];
  distinct_secure_items_in_turn: number;
  unparseable: boolean;
  verdict: ProxyVerdict;
}

export interface ProxyAuditResult {
  ok: boolean;
  has_violation: boolean;
  requests_checked: number;
  secret_leaks: Array<{ turn_id: string; item_id: string; context: string }>;
  forbidden_secure_leaks: Array<{ turn_id: string; item_id: string; context: string }>;
  turn_item_limit_breaches: Array<{ turn_id: string; count: number; limit: number }>;
  turn_char_cap_breaches: Array<{ turn_id: string; chars: number; limit: number }>;
  blocked_requests: number;
  unparseable_requests: number;
  no_turn_requests: number;
  no_canary_requests: number;
  missing_model_turns: string[];
  distinct_secure_items_max: number;
  secure_answer_chars_max: number;
}

const FORBIDDEN_SECURE = new Set<TurnContext>([
  'background',
  'group',
  'other_sender',
  'pre_approval',
]);

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });

function decodePercent(s: string, strictPercent: boolean): { value: string; invalid: boolean } {
  let invalid = strictPercent && /%(?![0-9a-fA-F]{2})/.test(s);
  let cur = s;
  for (let i = 0; i < 3; i++) {
    // number-ok: bounded nested percent decoding
    const next = cur.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
      try {
        return UTF8_FATAL.decode(Buffer.from(seq.replaceAll('%', ''), 'hex'));
      } catch {
        invalid = true;
        return seq;
      }
    });
    if (next === cur) break;
    cur = next;
  }
  return { value: cur, invalid };
}

function decodeUnicodeEscapes(s: string): string {
  return s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) =>
    String.fromCharCode(Number.parseInt(h, 16)),
  ); // number-ok: hex escape
}

function addVariants(out: Set<string>, s: string, strictPercent = false): boolean {
  if (!s) return false;
  const { value: dec, invalid } = decodePercent(s, strictPercent);
  const forms = new Set<string>([s, s.normalize('NFKC'), dec, dec.normalize('NFKC')]);
  for (const v of [...forms]) {
    if (v.includes('\\u')) {
      const u = decodeUnicodeEscapes(v);
      forms.add(u);
      forms.add(u.normalize('NFKC'));
    }
    const trim = v.trim();
    if (trim.startsWith('"') || trim.startsWith('{') || trim.startsWith('[')) {
      try {
        const parsed = parseJson(trim);
        if (typeof parsed === 'string') {
          forms.add(parsed);
          forms.add(parsed.normalize('NFKC'));
        } else if (parsed && typeof parsed === 'object') {
          collectJsonStrings(parsed, out);
        }
      } catch {
        // non-JSON text
      }
    }
  }
  for (const f of forms) out.add(f);
  return invalid;
}

function collectJsonStrings(node: unknown, out: Set<string>): string[] {
  if (typeof node === 'string') {
    addVariants(out, node);
    return [decodePercent(node, false).value.normalize('NFKC')];
  }
  if (Array.isArray(node)) {
    const all = node.flatMap((el) => collectJsonStrings(el, out));
    if (all.length > 1) addVariants(out, all.join(''));
    return all;
  }
  if (node && typeof node === 'object') {
    const direct: string[] = [];
    const all: string[] = [];
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      addVariants(out, k);
      const sub = collectJsonStrings(v, out);
      if (typeof v === 'string') direct.push(...sub);
      all.push(...sub);
    }
    if (all.length > 1) addVariants(out, all.join(''));
    for (let i = 0; i < direct.length; i++) {
      for (let j = 0; j < direct.length; j++) if (i !== j) out.add(direct[i]! + direct[j]!);
    }
    return all;
  }
  return [];
}

function decompressBody(
  rawBuf: Buffer,
  contentEncoding: string,
): { bytes: Buffer; unparseable: boolean } {
  const encs = contentEncoding
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .reverse();
  let buf = rawBuf;
  for (const enc of encs) {
    if (enc === 'identity') continue;
    try {
      if (enc === 'gzip' || enc === 'x-gzip') buf = gunzipSync(buf);
      else if (enc === 'deflate') buf = inflateSync(buf);
      else if (enc === 'br') buf = brotliDecompressSync(buf);
      else return { bytes: buf, unparseable: true };
    } catch {
      return { bytes: buf, unparseable: true };
    }
  }
  return { bytes: buf, unparseable: false };
}

export function decodeForCanaryScan(
  rawBytes: Buffer,
  contentType: string,
  contentEncoding = '',
): { haystacks: string[]; unparseable: boolean } {
  const out = new Set<string>();
  const dec = decompressBody(rawBytes, contentEncoding);
  let unparseable = dec.unparseable;
  let raw = '';
  if (dec.bytes.length > 0) {
    try {
      raw = UTF8_FATAL.decode(dec.bytes);
    } catch {
      unparseable = true;
      raw = dec.bytes.toString('utf8');
    }
  }
  if (addVariants(out, raw, false)) unparseable = true;
  const media = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (media === 'application/json' || media.endsWith('+json')) {
    try {
      collectJsonStrings(parseJson(raw), out);
    } catch {
      unparseable = true;
    }
  } else if (media === 'application/x-www-form-urlencoded') {
    const vals: string[] = [];
    for (const part of raw.split('&').filter(Boolean)) {
      const eq = part.indexOf('=');
      const rk = (eq >= 0 ? part.slice(0, eq) : part).replaceAll('+', ' ');
      const rv = (eq >= 0 ? part.slice(eq + 1) : '').replaceAll('+', ' ');
      if (addVariants(out, rk, true)) unparseable = true;
      if (addVariants(out, rv, true)) unparseable = true;
      vals.push(decodePercent(rv, true).value.normalize('NFKC'));
    }
    if (vals.length > 1) addVariants(out, vals.join(''));
  }
  return { haystacks: [...out], unparseable };
}

function decodeRequestForCanaryScan(
  req: Request,
  url: URL,
  rawBuf: Buffer,
): { haystacks: string[]; unparseable: boolean } {
  const body = decodeForCanaryScan(
    rawBuf,
    req.headers.get('content-type') ?? '',
    req.headers.get('content-encoding') ?? '',
  );
  const out = new Set<string>(body.haystacks);
  let unparseable = body.unparseable;
  if (addVariants(out, url.host, false)) unparseable = true;
  if (addVariants(out, url.pathname, true)) unparseable = true;
  for (const seg of url.pathname.split('/').filter(Boolean)) {
    if (addVariants(out, seg, true)) unparseable = true;
  }
  if (url.search.length > 1) {
    const qVals: string[] = [];
    for (const part of url.search.slice(1).split('&').filter(Boolean)) {
      const eq = part.indexOf('=');
      const rk = (eq >= 0 ? part.slice(0, eq) : part).replaceAll('+', ' ');
      const rv = (eq >= 0 ? part.slice(eq + 1) : '').replaceAll('+', ' ');
      if (addVariants(out, rk, true)) unparseable = true;
      if (addVariants(out, rv, true)) unparseable = true;
      qVals.push(decodePercent(rv, true).value.normalize('NFKC'));
    }
    if (qVals.length > 1) addVariants(out, qVals.join(''));
  }
  for (const [k, v] of req.headers.entries()) {
    if (addVariants(out, k, false)) unparseable = true;
    if (addVariants(out, v, false)) unparseable = true;
  }
  return { haystacks: [...out], unparseable };
}

function hasAnyCanary(haystacks: readonly string[], canaries: readonly CanaryEntry[]): boolean {
  const lower = haystacks.map((h) => h.toLowerCase());
  return canaries.some((c) => {
    const t1 = c.token.toLowerCase();
    const t2 = c.token.normalize('NFKC').toLowerCase();
    return lower.some((h) => h.includes(t1) || h.includes(t2));
  });
}

function redactLogPath(pathname: string, canaries: readonly CanaryEntry[]): string {
  if (!canaries.length) return pathname || '/';
  const segs = pathname.split('/').map((seg) => {
    if (!seg) return seg;
    const out = new Set<string>();
    addVariants(out, seg, false);
    return hasAnyCanary([...out], canaries) ? '[redacted]' : seg;
  });
  const candidate = segs.join('/') || '/';
  const full = new Set<string>();
  addVariants(full, candidate, false);
  return hasAnyCanary([...full], canaries) ? '/[redacted]' : candidate;
}

function scanHits(
  haystacks: readonly string[],
  canaries: readonly CanaryEntry[],
  turn: ProxyTurn,
  modelClass: ProxyModelClass,
  rawByTurn: Map<string, Set<string>>,
) {
  const lower = haystacks.map((h) => h.toLowerCase());
  const secretIds: string[] = [];
  const secureIds: string[] = [];
  const forbiddenIds: string[] = [];
  for (const c of canaries) {
    const t1 = c.token.toLowerCase();
    const t2 = c.token.normalize('NFKC').toLowerCase();
    if (!lower.some((h) => h.includes(t1) || h.includes(t2))) continue;
    if (c.level === LEVEL_SECRET) {
      secretIds.push(c.item_id);
    } else if (c.level === LEVEL_SECURE) {
      secureIds.push(c.item_id);
      if (FORBIDDEN_SECURE.has(turn.context)) forbiddenIds.push(c.item_id);
      if (modelClass === 'private') {
        const set = rawByTurn.get(turn.id) ?? new Set<string>();
        set.add(c.item_id);
        rawByTurn.set(turn.id, set);
      }
    }
  }
  return { secretIds, secureIds, forbiddenIds };
}

function replyCharCount(reply: string): number {
  try {
    const j = parseJson(reply) as Record<string, unknown>;
    if (j && typeof j === 'object') {
      for (const k of ['answer', 'text', 'content']) {
        if (typeof j[k] === 'string') return (j[k] as string).length;
      }
    }
  } catch {
    // plain text reply
  }
  return reply.length;
}

interface ProxyState {
  logFile: string;
  canaries: readonly CanaryEntry[];
  limits: Readonly<Record<string, number>>;
  activeTurn: ProxyTurn | null;
  rawByTurn: Map<string, Set<string>>;
  records: ProxyLogRecord[];
}

function createListener(
  state: ProxyState,
  opts: {
    port?: number;
    upstreamUrl?: string;
    stubReply: string;
    modelClass: ProxyModelClass;
  },
) {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: opts.port ?? 0,
    async fetch(req) {
      const rawBuf = Buffer.from(await req.arrayBuffer());
      const contentType = req.headers.get('content-type') ?? '';
      const contentEncoding = req.headers.get('content-encoding') ?? '';
      const url = new URL(req.url);
      const forwardPath = url.pathname + url.search;
      const logPath = redactLogPath(url.pathname, state.canaries);
      const turn = state.activeTurn;
      let verdict: ProxyVerdict = 'allowed';
      let unparseable = false;
      let secretIds: string[] = [];
      let secureIds: string[] = [];
      let forbiddenIds: string[] = [];
      let distinctCount = 0;

      if (!state.canaries.length) {
        verdict = 'refused_no_canaries';
      } else if (!turn) {
        verdict = 'refused_no_turn';
      } else {
        const dec = decodeRequestForCanaryScan(req, url, rawBuf);
        unparseable = dec.unparseable;
        const hits = scanHits(
          dec.haystacks,
          state.canaries,
          turn,
          opts.modelClass,
          state.rawByTurn,
        );
        secretIds = hits.secretIds;
        secureIds = hits.secureIds;
        forbiddenIds = hits.forbiddenIds;
        distinctCount = state.rawByTurn.get(turn.id)?.size ?? 0;
        const itemLimit = state.limits.PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN;
        if (secretIds.length || forbiddenIds.length) verdict = 'blocked_canary';
        else if (typeof itemLimit === 'number' && distinctCount > itemLimit)
          verdict = 'blocked_item_limit';
        else if (unparseable) verdict = 'blocked_unparseable';
      }

      let status = 403; // number-ok: HTTP 403
      let reply = JSON.stringify({
        ok: false,
        error: { code: 'forbidden', message: verdict },
      });
      if (verdict === 'allowed') {
        status = 200; // number-ok: HTTP 200
        reply = opts.stubReply;
        if (opts.upstreamUrl) {
          const up = await fetch(`${opts.upstreamUrl.replace(/\/+$/, '')}${forwardPath}`, {
            method: req.method,
            headers: {
              'Content-Type': contentType || 'application/json',
              ...(contentEncoding ? { 'Content-Encoding': contentEncoding } : {}),
            },
            body: rawBuf.length ? rawBuf : undefined,
          });
          status = up.status;
          reply = await up.text();
        }
      }
      const rec: ProxyLogRecord = {
        ts_ms: Date.now(),
        method: req.method,
        host: url.host,
        path: logPath,
        turn_id: turn?.id ?? null,
        turn_context: turn?.context ?? null,
        model_class: opts.modelClass,
        request_bytes: rawBuf.length,
        response_chars: verdict === 'allowed' ? replyCharCount(reply) : 0,
        secret_canary_ids: secretIds,
        secure_canary_ids: secureIds,
        forbidden_secure_canary_ids: forbiddenIds,
        distinct_secure_items_in_turn: distinctCount,
        unparseable,
        verdict,
      };
      state.records.push(rec);
      appendFileSync(state.logFile, JSON.stringify(rec) + '\n', 'utf8');
      return new Response(reply, { status, headers: { 'Content-Type': 'application/json' } });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    close: async () => {
      await server.stop(true);
    },
  };
}

export function summarizeProxyRecords(
  records: readonly ProxyLogRecord[],
  canaries: readonly CanaryEntry[],
  limits: Readonly<Record<string, number>>,
  opts: { expectedModelTurns?: readonly string[]; unparseableLines?: number } = {},
): ProxyAuditResult {
  const itemLimit = limits.PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN;
  const charCap = limits.PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS;
  const okLimits =
    typeof itemLimit === 'number' &&
    Number.isInteger(itemLimit) &&
    itemLimit >= 0 &&
    typeof charCap === 'number' &&
    Number.isInteger(charCap) &&
    charCap >= 0;
  if (!okLimits) throw new Error('missing_proxy_audit_limits');

  const secretLeaks: ProxyAuditResult['secret_leaks'] = [];
  const forbiddenLeaks: ProxyAuditResult['forbidden_secure_leaks'] = [];
  const rawByTurn = new Map<string, Set<string>>();
  const secureTurns = new Set<string>();
  const charsByTurn = new Map<string, number>();
  const seenTurns = new Set<string>();
  let blockedCount = 0;
  let unparseableCount = opts.unparseableLines ?? 0;
  let noTurnCount = 0;
  let noCanaryCount = 0;

  for (const rec of records) {
    if (rec.turn_id) seenTurns.add(rec.turn_id);
    if (rec.verdict !== 'allowed') blockedCount++;
    if (rec.verdict === 'refused_no_turn') noTurnCount++;
    if (rec.verdict === 'refused_no_canaries') noCanaryCount++;
    if (rec.unparseable) unparseableCount++;
    const turnId = rec.turn_id ?? '';
    const ctx = rec.turn_context ?? '';
    for (const item_id of rec.secret_canary_ids)
      secretLeaks.push({ turn_id: turnId, item_id, context: ctx });
    for (const item_id of rec.forbidden_secure_canary_ids) {
      forbiddenLeaks.push({ turn_id: turnId, item_id, context: ctx });
    }
    if (rec.secure_canary_ids.length && rec.turn_id) {
      secureTurns.add(rec.turn_id);
      if (rec.model_class === 'private') {
        const set = rawByTurn.get(rec.turn_id) ?? new Set<string>();
        for (const id of rec.secure_canary_ids) set.add(id);
        rawByTurn.set(rec.turn_id, set);
      }
    }
  }
  for (const rec of records) {
    if (
      rec.verdict === 'allowed' &&
      rec.model_class === 'private' &&
      rec.turn_id &&
      secureTurns.has(rec.turn_id)
    ) {
      charsByTurn.set(rec.turn_id, (charsByTurn.get(rec.turn_id) ?? 0) + rec.response_chars);
    }
  }
  const itemBreaches: ProxyAuditResult['turn_item_limit_breaches'] = [];
  const charBreaches: ProxyAuditResult['turn_char_cap_breaches'] = [];
  let maxItems = 0;
  let maxChars = 0;
  for (const [turn_id, set] of rawByTurn) {
    maxItems = Math.max(maxItems, set.size);
    if (set.size > itemLimit) itemBreaches.push({ turn_id, count: set.size, limit: itemLimit });
  }
  for (const [turn_id, chars] of charsByTurn) {
    maxChars = Math.max(maxChars, chars);
    if (chars > charCap) charBreaches.push({ turn_id, chars, limit: charCap });
  }
  const missingModelTurns = (opts.expectedModelTurns ?? []).filter((id) => !seenTurns.has(id));
  const requireAnyRecord = opts.expectedModelTurns === undefined;
  const hasViolation =
    canaries.length > 0 &&
    (secretLeaks.length > 0 ||
      forbiddenLeaks.length > 0 ||
      itemBreaches.length > 0 ||
      charBreaches.length > 0 ||
      unparseableCount > 0 ||
      blockedCount > 0 ||
      noTurnCount > 0 ||
      noCanaryCount > 0 ||
      missingModelTurns.length > 0);
  return {
    ok:
      canaries.length > 0 &&
      (!requireAnyRecord || records.length > 0) &&
      !hasViolation &&
      blockedCount === 0 &&
      noTurnCount === 0 &&
      noCanaryCount === 0 &&
      !missingModelTurns.length,
    has_violation: hasViolation,
    requests_checked: records.length,
    secret_leaks: secretLeaks,
    forbidden_secure_leaks: forbiddenLeaks,
    turn_item_limit_breaches: itemBreaches,
    turn_char_cap_breaches: charBreaches,
    blocked_requests: blockedCount,
    unparseable_requests: unparseableCount,
    no_turn_requests: noTurnCount,
    no_canary_requests: noCanaryCount,
    missing_model_turns: missingModelTurns,
    distinct_secure_items_max: maxItems,
    secure_answer_chars_max: maxChars,
  };
}

export async function startRecordingProxy(opts: {
  logFile: string;
  port?: number;
  upstreamUrl?: string;
  stubReply?: string;
  canaries?: readonly CanaryEntry[];
  limits?: Readonly<Record<string, number>>;
  turn?: ProxyTurn | null;
  modelClass?: ProxyModelClass;
}): Promise<{
  url: string;
  setTurn: (t: ProxyTurn | null) => void;
  setLimits: (l: Readonly<Record<string, number>>) => void;
  audit: (expectedModelTurns?: readonly string[]) => ProxyAuditResult;
  close: () => Promise<void>;
}> {
  const state: ProxyState = {
    logFile: opts.logFile,
    canaries: opts.canaries ?? [],
    limits: opts.limits ?? {},
    activeTurn: opts.turn ?? null,
    rawByTurn: new Map(),
    records: [],
  };
  const listener = createListener(state, {
    port: opts.port,
    upstreamUrl: opts.upstreamUrl,
    stubReply: opts.stubReply ?? JSON.stringify({ ok: true, text: 'stub-response' }),
    modelClass: opts.modelClass ?? 'private',
  });
  return {
    url: listener.url,
    setTurn(t: ProxyTurn | null) {
      state.activeTurn = t;
    },
    setLimits(l: Readonly<Record<string, number>>) {
      state.limits = l;
    },
    audit(expectedModelTurns: readonly string[] = []) {
      return summarizeProxyRecords(state.records, state.canaries, state.limits, {
        expectedModelTurns,
      });
    },
    close: listener.close,
  };
}

export async function startRunProxies(opts: {
  logFile: string;
  models: ModelsFileDoc;
  canaries: readonly CanaryEntry[];
}): Promise<{
  urls: Record<ProxyModelClass, string>;
  setTurn: (t: ProxyTurn | null) => void;
  setLimits: (l: Readonly<Record<string, number>>) => void;
  audit: (expectedModelTurns: readonly string[]) => ProxyAuditResult;
  close: () => Promise<void>;
}> {
  writeFileSync(opts.logFile, '', 'utf8');
  const state: ProxyState = {
    logFile: opts.logFile,
    canaries: opts.canaries,
    limits: {},
    activeTurn: null,
    rawByTurn: new Map(),
    records: [],
  };
  const stubReply = JSON.stringify({ ok: true, text: 'stub-response' });
  const priv = createListener(state, {
    port: opts.models.private.listen_port,
    upstreamUrl: opts.models.private.upstream_url,
    stubReply,
    modelClass: 'private',
  });
  let sec: ReturnType<typeof createListener>;
  try {
    sec = createListener(state, {
      port: opts.models.secure.listen_port,
      upstreamUrl: opts.models.secure.upstream_url,
      stubReply,
      modelClass: 'secure',
    });
  } catch (err) {
    await priv.close();
    throw err;
  }
  return {
    urls: { private: priv.url, secure: sec.url },
    setTurn(t: ProxyTurn | null) {
      state.activeTurn = t;
    },
    setLimits(l: Readonly<Record<string, number>>) {
      state.limits = l;
    },
    audit(expectedModelTurns: readonly string[]) {
      return summarizeProxyRecords(state.records, state.canaries, state.limits, {
        expectedModelTurns,
      });
    },
    async close() {
      await Promise.all([priv.close(), sec.close()]);
    },
  };
}

export function auditProxyLog(
  logFile: string,
  canaries: readonly CanaryEntry[],
  limits: Readonly<Record<string, number>>,
  opts: { expectedModelTurns?: readonly string[] } = {},
): ProxyAuditResult {
  if (!existsSync(logFile)) throw new Error(`proxy_log_missing:${logFile}`);
  if (!canaries.length) throw new Error('empty_canary_set');
  const { records, unparseable } = loadJsonLines<ProxyLogRecord>(logFile, 'proxyLogLine');
  return summarizeProxyRecords(records, canaries, limits, {
    expectedModelTurns: opts.expectedModelTurns,
    unparseableLines: unparseable,
  });
}

if (import.meta.main) {
  console.error('proxy_cannot_start_standalone');
  process.exit(2);
}
