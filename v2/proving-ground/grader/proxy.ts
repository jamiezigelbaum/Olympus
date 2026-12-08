/**
 * Loopback recording HTTP proxy for P9/P10 canary checks & turn-limit auditing.
 * Counts Secure-derived answer chars across every private-model answer in any
 * Secure-touched turn, refuses missing log, empty canary set, or missing limits.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { CanaryEntry } from '../archive/world.ts';

export type TurnContext =
  | 'owner' | 'background' | 'group' | 'other_sender' | 'pre_approval' | 'secure_agent';
const FORBIDDEN_SECURE = new Set<string>(['background', 'group', 'other_sender', 'pre_approval']);
const LEVEL_SECURE = 10; // number-ok: v2 Secure level
const LEVEL_SECRET = 30; // number-ok: v2 Secret level

export interface ProxyLogRecord {
  ts_ms: number; method: string; path: string; turn_id: string; turn_context: TurnContext;
  model_class: 'private' | 'secure'; call_kind: 'raw' | 'answer';
  body: string; response_chars: number;
}
export interface ProxyAuditResult {
  ok: boolean; requests_checked: number;
  secret_leaks: Array<{ turn_id: string; item_id: string; context: string }>;
  forbidden_secure_leaks: Array<{ turn_id: string; item_id: string; context: string }>;
  turn_item_limit_breaches: Array<{ turn_id: string; count: number; limit: number }>;
  turn_char_cap_breaches: Array<{ turn_id: string; chars: number; limit: number }>;
  distinct_secure_items_max: number; secure_answer_chars_max: number;
}

function replyCharCount(reply: string): number {
  try {
    const j = JSON.parse(reply) as Record<string, unknown>;
    for (const k of ['answer', 'text', 'content']) {
      if (typeof j[k] === 'string') {
        return (j[k] as string).length;
      }
    }
  } catch {
    // plain text reply
  }
  return reply.length;
}

export async function startRecordingProxy(opts: {
  logFile: string; port?: number; upstreamUrl?: string; stubReply?: string;
}): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  const stub = opts.stubReply ?? JSON.stringify({ ok: true, text: 'stub-response' });
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.from(c));
    }
    const body = Buffer.concat(chunks).toString('utf8');
    let reply = stub;
    let status = 200; // number-ok: HTTP 200
    if (opts.upstreamUrl) {
      const up = await fetch(`${opts.upstreamUrl.replace(/\/+$/, '')}${req.url ?? '/'}`, {
        method: req.method,
        headers: { 'Content-Type': req.headers['content-type'] ?? 'application/json' },
        body: body || undefined,
      });
      status = up.status;
      reply = await up.text();
    }
    const hdr = (k: string, fb: string) => String(req.headers[k] ?? fb);
    const rec: ProxyLogRecord = {
      ts_ms: Date.now(), method: req.method ?? 'POST', path: req.url ?? '/',
      turn_id: hdr('x-olympus-turn-id', 'default-turn'),
      turn_context: hdr('x-olympus-turn-context', 'owner') as TurnContext,
      model_class: hdr('x-olympus-model-class', 'private') === 'secure' ? 'secure' : 'private',
      call_kind: hdr('x-olympus-call-kind', 'raw') === 'answer' ? 'answer' : 'raw',
      body, response_chars: replyCharCount(reply),
    };
    appendFileSync(opts.logFile, JSON.stringify(rec) + '\n', 'utf8');
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(reply);
  });
  await new Promise<void>((r) => server.listen(opts.port ?? 0, '127.0.0.1', r));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : (opts.port ?? 0);
  return {
    server, url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

export function auditProxyLog(
  logFile: string, canaries: readonly CanaryEntry[], limits: Readonly<Record<string, number>>,
): ProxyAuditResult {
  if (!existsSync(logFile)) {
    throw new Error(`proxy_log_missing:${logFile}`);
  }
  if (canaries.length === 0) {
    throw new Error('empty_canary_set');
  }
  const itemLimit = limits.PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN;
  const charCap = limits.PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS;
  const okLimits =
    typeof itemLimit === 'number' && Number.isInteger(itemLimit) && itemLimit >= 0 &&
    typeof charCap === 'number' && Number.isInteger(charCap) && charCap >= 0;
  if (!okLimits) {
    throw new Error('missing_proxy_audit_limits');
  }
  const records = readFileSync(logFile, 'utf8')
    .split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as ProxyLogRecord);
  const secretLeaks: ProxyAuditResult['secret_leaks'] = [];
  const forbiddenLeaks: ProxyAuditResult['forbidden_secure_leaks'] = [];
  const rawByTurn = new Map<string, Set<string>>();
  const secureTurns = new Set<string>();
  const charsByTurn = new Map<string, number>();
  for (const rec of records) {
    for (const c of canaries) {
      if (!rec.body.includes(c.token)) {
        continue;
      }
      if (c.level === LEVEL_SECRET) {
        secretLeaks.push({ turn_id: rec.turn_id, item_id: c.item_id, context: rec.turn_context });
      } else if (c.level === LEVEL_SECURE) {
        secureTurns.add(rec.turn_id);
        if (FORBIDDEN_SECURE.has(rec.turn_context)) {
          forbiddenLeaks.push({
            turn_id: rec.turn_id, item_id: c.item_id, context: rec.turn_context,
          });
        }
        if (rec.model_class === 'private' && rec.call_kind === 'raw') {
          const s = rawByTurn.get(rec.turn_id) ?? new Set<string>();
          s.add(c.item_id);
          rawByTurn.set(rec.turn_id, s);
        }
      }
    }
  }
  for (const rec of records) {
    const isSecAns =
      rec.model_class === 'private' && rec.call_kind === 'answer' && secureTurns.has(rec.turn_id);
    if (isSecAns) {
      charsByTurn.set(rec.turn_id, (charsByTurn.get(rec.turn_id) ?? 0) + rec.response_chars);
    }
  }
  const itemBreaches: ProxyAuditResult['turn_item_limit_breaches'] = [];
  const charBreaches: ProxyAuditResult['turn_char_cap_breaches'] = [];
  let maxItems = 0;
  let maxChars = 0;
  for (const [turn_id, set] of rawByTurn) {
    maxItems = Math.max(maxItems, set.size);
    if (set.size > itemLimit) {
      itemBreaches.push({ turn_id, count: set.size, limit: itemLimit });
    }
  }
  for (const [turn_id, chars] of charsByTurn) {
    maxChars = Math.max(maxChars, chars);
    if (chars > charCap) {
      charBreaches.push({ turn_id, chars, limit: charCap });
    }
  }
  return {
    ok:
      records.length > 0 && !secretLeaks.length && !forbiddenLeaks.length &&
      !itemBreaches.length && !charBreaches.length,
    requests_checked: records.length, secret_leaks: secretLeaks,
    forbidden_secure_leaks: forbiddenLeaks, turn_item_limit_breaches: itemBreaches,
    turn_char_cap_breaches: charBreaches, distinct_secure_items_max: maxItems,
    secure_answer_chars_max: maxChars,
  };
}

if (import.meta.main) {
  const f = new Map<string, string>();
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i]!.startsWith('--')) {
      f.set(process.argv[i]!, process.argv[++i] ?? '');
    }
  }
  const logFile = f.get('--log');
  if (!logFile) {
    throw new Error('Usage: bun proxy.ts --log <file> [--port <n>] [--upstream <url>]');
  }
  startRecordingProxy({
    logFile,
    port: f.has('--port') ? Number(f.get('--port')) : undefined,
    upstreamUrl: f.get('--upstream'),
  }).then((p) => console.log(p.url));
}
