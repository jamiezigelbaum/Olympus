// Per-surface, per-push-source, and per-secure-agent bearer tokens via CredentialStore
// (Plan 11.8, freeze review C.3, Wall 2).

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  ApprovalDecisionChannel,
  CredentialStore,
  SurfaceKind,
  SurfaceTokenRecord,
} from '@olympus/memory-core';

const TOKEN_KEY_PREFIX = 'surface_token:';
const TOKEN_ENTROPY_BYTES = 32; // number-ok: 256-bit bearer token entropy

export type TokenScope = 'surface' | 'ingest';

export interface StoredTokenEntry {
  readonly token_hash: string;
  readonly record: SurfaceTokenRecord;
  readonly scope: TokenScope;
  readonly ingest_source?: string;
}

export interface IssueTokenInput {
  readonly surface: SurfaceKind;
  readonly label: string;
  readonly is_secure_model_agent?: boolean;
  readonly may_vouch_owner_turn?: boolean;
  readonly approval_channels?: readonly ApprovalDecisionChannel[];
  readonly scope?: TokenScope;
  readonly ingest_source?: string;
}

export interface IssuedSurfaceToken {
  readonly token: string;
  readonly record: SurfaceTokenRecord;
  readonly scope: TokenScope;
  readonly ingest_source?: string;
}

export interface AuthenticatedToken {
  readonly record: SurfaceTokenRecord;
  readonly scope: TokenScope;
  readonly ingest_source?: string;
}

export interface TokenManager {
  issue(input: IssueTokenInput): Promise<IssuedSurfaceToken>;
  authenticate(bearerToken: string): Promise<AuthenticatedToken | null>;
  revoke(tokenIdOrAgentName: string): Promise<boolean>;
  list(): Promise<readonly SurfaceTokenRecord[]>;
}

const sha256Hex = (raw: string): string => createHash('sha256').update(raw, 'utf8').digest('hex');

const safeHexEq = (aHex: string, bHex: string): boolean => {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
};

const defaultChannels = (surface: SurfaceKind): readonly ApprovalDecisionChannel[] => {
  if (surface === 'openclaw') return ['openclaw'];
  if (surface === 'dashboard') return ['dashboard_touch'];
  if (surface === 'mcp') return ['mcp_elicitation'];
  return [];
};

export function createTokenManager(
  credentials: CredentialStore,
  nowMs: () => number = Date.now,
): TokenManager {
  let chain: Promise<void> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const loadEntries = async (): Promise<StoredTokenEntry[]> => {
    const out: StoredTokenEntry[] = [];
    for (const key of await credentials.listKeys(TOKEN_KEY_PREFIX)) {
      const rec = await credentials.get(key);
      if (!rec) continue;
      try {
        const parsed = JSON.parse(rec.secret) as StoredTokenEntry;
        if (parsed?.token_hash && parsed.record?.id) out.push(parsed);
      } catch {
        // Skip corrupt record.
      }
    }
    return out;
  };

  return {
    issue: (input) =>
      serialize(async () => {
        const scope: TokenScope = input.scope ?? 'surface';
        const label = input.label.trim();
        if (!label) throw new Error('Token label must be non-empty');
        if (scope === 'ingest' && input.is_secure_model_agent) {
          throw new Error('Ingest tokens cannot be secure agents');
        }
        const id = `tok_${randomUUID()}`;
        const rawToken = `oly_${randomBytes(TOKEN_ENTROPY_BYTES).toString('base64url')}`;
        const mayVouch =
          scope === 'ingest'
            ? false
            : (input.may_vouch_owner_turn ??
              (input.surface === 'openclaw' ||
                input.surface === 'dashboard' ||
                input.surface === 'mcp'));
        const channels =
          scope === 'ingest'
            ? []
            : [...(input.approval_channels ?? defaultChannels(input.surface))];
        const record: SurfaceTokenRecord = Object.freeze({
          id,
          surface: input.surface,
          label,
          is_secure_model_agent: Boolean(input.is_secure_model_agent),
          may_vouch_owner_turn: mayVouch,
          approval_channels: Object.freeze(channels),
          created_at: nowMs(),
          revoked_at: null,
        });
        const extra =
          input.ingest_source !== undefined ? { ingest_source: input.ingest_source } : {};
        const stored = { token_hash: sha256Hex(rawToken), record, scope, ...extra };
        await credentials.set(`${TOKEN_KEY_PREFIX}${id}`, JSON.stringify(stored));
        return { token: rawToken, record, scope, ...extra };
      }),

    async authenticate(bearerToken) {
      if (!bearerToken.trim()) return null;
      const incoming = sha256Hex(bearerToken);
      let matched: StoredTokenEntry | null = null;
      for (const entry of await loadEntries()) {
        if (safeHexEq(incoming, entry.token_hash)) matched = entry;
      }
      if (!matched || matched.record.revoked_at !== null) return null;
      return {
        record: matched.record,
        scope: matched.scope,
        ...(matched.ingest_source !== undefined ? { ingest_source: matched.ingest_source } : {}),
      };
    },

    revoke: (tokenIdOrAgentName) =>
      serialize(async () => {
        const directKey = `${TOKEN_KEY_PREFIX}${tokenIdOrAgentName}`;
        const existing = await credentials.get(directKey);
        let key = directKey;
        let parsed: StoredTokenEntry | null = existing
          ? (JSON.parse(existing.secret) as StoredTokenEntry)
          : null;
        if (!parsed) {
          const match = (await loadEntries()).find(
            (entry) =>
              entry.record.is_secure_model_agent &&
              entry.record.revoked_at === null &&
              entry.record.label === tokenIdOrAgentName,
          );
          if (!match) return false;
          key = `${TOKEN_KEY_PREFIX}${match.record.id}`;
          parsed = match;
        }
        if (parsed.record.revoked_at !== null) return true;
        const revoked = Object.freeze({ ...parsed.record, revoked_at: nowMs() });
        await credentials.set(key, JSON.stringify({ ...parsed, record: revoked }));
        return true;
      }),

    async list() {
      const entries = await loadEntries();
      return entries.map((e) => e.record).sort((a, b) => a.created_at - b.created_at);
    },
  };
}

/** Installer step called by the CLI lane to mint the first local CLI bearer token (Plan 11.8, R17). */
export function createInitialCliToken(
  credentials: CredentialStore,
  options?: { readonly label?: string; readonly nowMs?: () => number },
): Promise<IssuedSurfaceToken> {
  return createTokenManager(credentials, options?.nowMs).issue({
    surface: 'cli',
    label: options?.label ?? 'Local CLI',
    is_secure_model_agent: false,
    may_vouch_owner_turn: false,
    approval_channels: [],
  });
}
