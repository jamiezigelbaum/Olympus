/**
 * Privacy-by-construction sanitizer for Test 3 (Host Probe).
 *
 * Guide invariant: "Ids are recorded hashed, text is not recorded."
 * Every hook and tool event passes through `sanitizeValue()` before hitting disk.
 */

import { createHash } from 'node:crypto';

export const PROBE_CASE_TAGS = [
  'dm',
  'heartbeat',
  'cron',
  'group',
  'subagent',
  'approval_typed',
  'approval_button',
  'approval_self',
  'unspecified',
] as const;

export type ProbeCaseTag = (typeof PROBE_CASE_TAGS)[number];

const STRUCTURAL_SESSION_SEGMENTS = new Set([
  'agent',
  'main',
  'cron',
  'subagent',
  'acp',
  'hook',
  'hooks',
  'group',
  'channel',
  'dm',
  'direct',
  'heartbeat',
  'telegram',
  'whatsapp',
  'signal',
  'discord',
  'slack',
  'topic',
  'thread',
  'global',
  'unknown',
  'default',
  'user',
  'system',
  'plugin',
  'exec',
]);

const TEXT_KEYS = new Set([
  'text',
  'body',
  'prompt',
  'content',
  'message',
  'messages',
  'summary',
  'description',
  'title',
  'raw',
  'reply',
  'transcript',
  'input',
  'output',
  'systemprompt',
  'userprompt',
  'attachments',
  'caption',
  'excerpt',
  'snippet',
  'note',
  'reason',
  'error',
]);

const ID_KEYS = new Set([
  'id',
  'agentid',
  'sessionid',
  'accountid',
  'agentaccountid',
  'senderid',
  'requestersenderid',
  'userid',
  'chatid',
  'groupid',
  'channelid',
  'threadid',
  'topicid',
  'to',
  'from',
  'deviceid',
  'toolcallid',
  'runid',
  'turnid',
  'jobid',
  'cronjobid',
  'scheduleid',
  'approvalid',
  'approverid',
  'resolvedby',
  'parentsessionid',
  'parentsessionkey',
  'roleids',
  'roleid',
  'messageid',
  'requestid',
  'clientid',
]);

const SAFE_ENUM_KEYS = new Set([
  'trigger',
  'channel',
  'messagechannel',
  'kind',
  'sessionkind',
  'chatkind',
  'toolname',
  'name',
  'case_tag',
  'decision',
  'resolution',
  'outcome',
  'status',
  'mode',
  'source',
  'origin',
  'type',
  'event',
  'hook',
  'action',
  'provider',
]);

const SAFE_ENUM_VALUES = new Set([
  'user',
  'cron',
  'heartbeat',
  'memory',
  'hook',
  'hooks',
  'subagent',
  'acp',
  'system',
  'manual',
  'schedule',
  'scheduled',
  'timer',
  'telegram',
  'whatsapp',
  'signal',
  'discord',
  'slack',
  'mcp',
  'cli',
  'dm',
  'direct',
  'group',
  'channel',
  'topic',
  'thread',
  'main',
  'm0_host_probe',
  'olympus_m0_host_probe',
  'allow-once',
  'allow-always',
  'allow',
  'approved',
  'deny',
  'denied',
  'blocked',
  'timeout',
  'expired',
  'cancelled',
  'canceled',
  'error',
  'ok',
  'pending',
  'plugin',
  'exec',
  'button',
  'command',
  'typed',
  'agent',
  'owner',
  ...PROBE_CASE_TAGS,
]);

export function hashId(value: string, salt: string): string {
  const digest = createHash('sha256').update(`${salt}:${value}`, 'utf8').digest('hex').slice(0, 12);
  return `h:${digest}`;
}

/**
 * Preserves OpenClaw's structural session-key keywords (`agent`, `cron`, `main`,
 * `subagent`, `group`, etc.) while replacing every dynamic identifier segment
 * with a deterministic salted hash. This reveals whether scheduled jobs carry a
 * stable hashed ID without exposing any raw ID.
 */
export function sanitizeSessionKey(rawKey: string, salt: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed) return '';
  return trimmed
    .split(':')
    .map((segment) => {
      const lower = segment.toLowerCase();
      if (STRUCTURAL_SESSION_SEGMENTS.has(lower)) return lower;
      return hashId(segment, salt);
    })
    .join(':');
}

export function sanitizeValue(
  value: unknown,
  salt: string,
  keyName = '',
  depth = 0,
): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'function') return '[function]';

  const keyLower = keyName.toLowerCase();

  if (keyLower === 'sessionkey' || keyLower === 'parentsessionkey') {
    if (typeof value === 'string') return sanitizeSessionKey(value, salt);
  }

  if (TEXT_KEYS.has(keyLower)) {
    if (typeof value === 'string') return { redacted: 'text', length: value.length };
    if (Array.isArray(value)) return { redacted: 'text_array', count: value.length };
    return { redacted: 'text_object' };
  }

  if (typeof value === 'string') {
    if (ID_KEYS.has(keyLower)) return hashId(value, salt);
    if (SAFE_ENUM_KEYS.has(keyLower)) {
      const lower = value.trim().toLowerCase();
      if (SAFE_ENUM_VALUES.has(lower)) return lower;
      // Preserve short ASCII token shape only if clearly a simple enum token; else hash.
      if (/^[a-z0-9._-]{1,24}$/.test(lower) && !/\d{5,}/.test(lower)) {
        return `enum:${lower}`;
      }
      return hashId(value, salt);
    }
    return { redacted: 'string', hash: hashId(value, salt), length: value.length };
  }

  if (depth >= 6) return '[max_depth]';

  if (Array.isArray(value)) {
    if (ID_KEYS.has(keyLower)) {
      return value.slice(0, 32).map((item) =>
        typeof item === 'string' || typeof item === 'number'
          ? hashId(String(item), salt)
          : sanitizeValue(item, salt, '', depth + 1),
      );
    }
    return value.slice(0, 32).map((item) => sanitizeValue(item, salt, '', depth + 1));
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === 'function') {
        out[k] = '[function]';
        continue;
      }
      out[k] = sanitizeValue(v, salt, k, depth + 1);
    }
    return out;
  }

  return null;
}
