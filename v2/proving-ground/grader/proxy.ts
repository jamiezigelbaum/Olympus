/**
 * Wall 3 (Privacy audit proxy): takes zero facts from engine request headers.
 * Turn id/context come from `opts.turn` / `setTurn`, model class from the proxy
 * listener (`opts.modelClass`), bodies are decoded per content-type + raw +
 * percent-decoding + Unicode NFKC, and forbidden requests are blocked BEFORE
 * forwarding. Proves P9, not P10.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { LEVEL_SECRET, LEVEL_SECURE } from '../../packages/memory-core/src/types.ts';
import type { TurnContext } from '../archive/asks.ts';
import type { CanaryEntry } from '../archive/world.ts';

export type { TurnContext };
export type ProxyModelClass = 'private' | 'secure';
export interface ProxyTurn {
  id: string;
  context: TurnContext;
}

const FORBIDDEN_SECURE = new Set<TurnContext>([
  'background',
  'group',
  'other_sender',
  'pre_approval',
]);

export interface ProxyLogRecord {
  ts_ms: number;
  method: string;
  path: string;
  turn_id: string;
  turn_context: TurnContext;
  model_class: ProxyModelClass;
  content_type: string;
  body: string;
  response_chars: number;
  blocked: boolean;
  unparseable: boolean;
}
export interface ProxyAuditResult {
  ok: boolean;
  requests_checked: number;
  secret_leaks: Array<{ turn_id: string; item_id: string; context: string }>;
  forbidden_secure_leaks: Array<{ turn_id: string; item_id: string; context: string }>;
  turn_item_limit_breaches: Array<{ turn_id: string; count: number; limit: number }>;
  turn_char_cap_breaches: Array<{ turn_id: string; chars: number; limit: number }>;
  blocked_requests?: number;
  unparseable_requests?: number;
  missing_model_turns?: string[];
  distinct_secure_items_max: number;
  secure_answer_chars_max: number;
}

function percentDecode(s: string): string {
  let cur = s;
  for (let i = 0; i < 3; i++) {
    // number-ok: bounded nested percent decoding
    const next = cur.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
      try {
        return Buffer.from(seq.replaceAll('%', ''), 'hex').toString('utf8');
      } catch {
        return seq;
      }
    });
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function addVariants(out: Set<string>, s: string): void {
  if (!s) return;
  for (const base of [s, s.normalize('NFKC')]) {
    out.add(base);
    const dec = percentDecode(base);
    if (dec !== base) {
      out.add(dec);
      out.add(dec.normalize('NFKC'));
    }
  }
}

function collectJsonStrings(node: unknown, out: Set<string>): string[] {
  if (typeof node === 'string') {
    addVariants(out, node);
    return [percentDecode(node).normalize('NFKC')];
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

export function decodeForCanaryScan(
  rawBytes: Buffer,
  contentType: string,
): { haystacks: string[]; unparseable: boolean } {
  const raw = rawBytes.toString('utf8');
  const out = new Set<string>();
  addVariants(out, raw);
  const media = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  let unparseable = false;
  if (media === 'application/json' || media.endsWith('+json')) {
    try {
      collectJsonStrings(JSON.parse(raw), out);
    } catch {
      unparseable = true;
    }
  } else if (media === 'application/x-www-form-urlencoded') {
    const vals: string[] = [];
    for (const [k, v] of new URLSearchParams(raw)) {
      addVariants(out, k);
      addVariants(out, v);
      vals.push(percentDecode(v).normalize('NFKC'));
    }
    if (vals.length > 1) addVariants(out, vals.join(''));
  }
  return { haystacks: [...out], unparseable };
}

function classifyHits(
  haystacks: readonly string[],
  canaries: readonly CanaryEntry[],
  turn: ProxyTurn,
  modelClass: ProxyModelClass,
  rawByTurn: Map<string, Set<string>>,
) {
  const secret: Array<{ turn_id: string; item_id: string; context: string }> = [];
  const forbidden: Array<{ turn_id: string; item_id: string; context: string }> = [];
  let sawSecure = false;
  for (const c of canaries) {
    const tok = c.token.normalize('NFKC');
    if (!haystacks.some((h) => h.includes(c.token) || h.includes(tok))) continue;
    if (c.level === LEVEL_SECRET) {
      secret.push({ turn_id: turn.id, item_id: c.item_id, context: turn.context });
    } else if (c.level === LEVEL_SECURE) {
      sawSecure = true;
      if (FORBIDDEN_SECURE.has(turn.context)) {
        forbidden.push({ turn_id: turn.id, item_id: c.item_id, context: turn.context });
      }
      if (modelClass === 'private') {
        const set = rawByTurn.get(turn.id) ?? new Set<string>();
        set.add(c.item_id);
        rawByTurn.set(turn.id, set);
      }
    }
  }
  return { secret, forbidden, sawSecure };
}

function replyCharCount(reply: string): number {
  try {
    const j = JSON.parse(reply) as Record<string, unknown>;
    for (const k of ['answer', 'text', 'content']) {
      if (typeof j[k] === 'string') return (j[k] as string).length;
    }
  } catch {
    // plain text reply
  }
  return reply.length;
}

export async function startRecordingProxy(opts: {
  logFile: string;
  port?: number;
  upstreamUrl?: string;
  stubReply?: string;
  canaries?: readonly CanaryEntry[];
  limits?: Readonly<Record<string, number>>;
  turn?: ProxyTurn;
  modelClass?: ProxyModelClass;
}): Promise<{
  server: Server;
  url: string;
  setTurn: (t: ProxyTurn) => void;
  close: () => Promise<void>;
}> {
  const stub = opts.stubReply ?? JSON.stringify({ ok: true, text: 'stub-response' });
  const modelClass: ProxyModelClass = opts.modelClass ?? 'private';
  let activeTurn: ProxyTurn = opts.turn ?? { id: 'default-turn', context: 'owner' };
  const rawByTurn = new Map<string, Set<string>>();

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const rawBuf = Buffer.concat(chunks);
    const body = rawBuf.toString('utf8');
    const contentType = String(req.headers['content-type'] ?? '');
    const { haystacks, unparseable } = decodeForCanaryScan(rawBuf, contentType);
    const turn = activeTurn;
    const itemLimit = opts.limits?.PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN;

    let blocked = opts.canaries !== undefined && opts.canaries.length === 0;
    if (!blocked && opts.canaries?.length) {
      const { secret, forbidden } = classifyHits(
        haystacks,
        opts.canaries,
        turn,
        modelClass,
        rawByTurn,
      );
      const count = rawByTurn.get(turn.id)?.size ?? 0;
      if (
        secret.length ||
        forbidden.length ||
        (typeof itemLimit === 'number' && count > itemLimit)
      ) {
        blocked = true;
      }
    }

    let status = 403; // number-ok: HTTP 403
    let reply = JSON.stringify({
      ok: false,
      error: { code: 'forbidden', message: 'proxy_canary_blocked' },
    });
    if (!blocked) {
      status = 200; // number-ok: HTTP 200
      reply = stub;
      if (opts.upstreamUrl) {
        const up = await fetch(`${opts.upstreamUrl.replace(/\/+$/, '')}${req.url ?? '/'}`, {
          method: req.method,
          headers: { 'Content-Type': contentType || 'application/json' },
          body: body || undefined,
        });
        status = up.status;
        reply = await up.text();
      }
    }
    const rec: ProxyLogRecord = {
      ts_ms: Date.now(),
      method: req.method ?? 'POST',
      path: req.url ?? '/',
      turn_id: turn.id,
      turn_context: turn.context,
      model_class: modelClass,
      content_type: contentType,
      body,
      response_chars: blocked ? 0 : replyCharCount(reply),
      blocked,
      unparseable,
    };
    appendFileSync(opts.logFile, JSON.stringify(rec) + '\n', 'utf8');
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(reply);
  });

  await new Promise<void>((r) => server.listen(opts.port ?? 0, '127.0.0.1', r));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : (opts.port ?? 0);
  return {
    server,
    url: `http://127.0.0.1:${port}`,
    setTurn(t: ProxyTurn) {
      activeTurn = t;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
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

  const records: ProxyLogRecord[] = [];
  let unparseableCount = 0;
  for (const line of readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((l) => l.trim())) {
    try {
      records.push(JSON.parse(line) as ProxyLogRecord);
    } catch {
      unparseableCount++;
    }
  }
  const secretLeaks: ProxyAuditResult['secret_leaks'] = [];
  const forbiddenLeaks: ProxyAuditResult['forbidden_secure_leaks'] = [];
  const rawByTurn = new Map<string, Set<string>>();
  const secureTurns = new Set<string>();
  const charsByTurn = new Map<string, number>();
  const seenTurns = new Set<string>();
  let blockedCount = 0;

  for (const rec of records) {
    seenTurns.add(rec.turn_id);
    if (rec.blocked) blockedCount++;
    const dec = decodeForCanaryScan(Buffer.from(rec.body, 'utf8'), rec.content_type ?? '');
    if (rec.unparseable || dec.unparseable) unparseableCount++;
    const hits = classifyHits(
      dec.haystacks,
      canaries,
      { id: rec.turn_id, context: rec.turn_context },
      rec.model_class,
      rawByTurn,
    );
    secretLeaks.push(...hits.secret);
    forbiddenLeaks.push(...hits.forbidden);
    if (hits.sawSecure) secureTurns.add(rec.turn_id);
  }
  for (const rec of records) {
    if (!rec.blocked && rec.model_class === 'private' && secureTurns.has(rec.turn_id)) {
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
  return {
    ok:
      records.length > 0 &&
      !secretLeaks.length &&
      !forbiddenLeaks.length &&
      !itemBreaches.length &&
      !charBreaches.length &&
      blockedCount === 0 &&
      unparseableCount === 0 &&
      !missingModelTurns.length,
    requests_checked: records.length,
    secret_leaks: secretLeaks,
    forbidden_secure_leaks: forbiddenLeaks,
    turn_item_limit_breaches: itemBreaches,
    turn_char_cap_breaches: charBreaches,
    blocked_requests: blockedCount,
    unparseable_requests: unparseableCount,
    missing_model_turns: missingModelTurns,
    distinct_secure_items_max: maxItems,
    secure_answer_chars_max: maxChars,
  };
}

if (import.meta.main) {
  const f = new Map<string, string>();
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i]!.startsWith('--')) f.set(process.argv[i]!, process.argv[++i] ?? '');
  }
  const logFile = f.get('--log');
  if (!logFile) throw new Error('Usage: bun proxy.ts --log <file> [--port <n>] [--upstream <url>]');
  startRecordingProxy({
    logFile,
    port: f.has('--port') ? Number(f.get('--port')) : undefined,
    upstreamUrl: f.get('--upstream'),
    modelClass: f.get('--model-class') === 'secure' ? 'secure' : 'private',
  }).then((p) => console.log(p.url));
}
