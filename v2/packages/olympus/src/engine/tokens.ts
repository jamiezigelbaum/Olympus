// Per-surface, per-push-source, and per-secure-agent bearer tokens via CredentialStore
// (Plan 11.8, freeze review C.3, Wall 1, Wall 2).

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  ApprovalDecisionChannel,
  CredentialStore,
  SurfaceKind,
  SurfaceTokenRecord,
} from '@olympus/memory-core';

const TOKEN_KEY_PREFIX = 'surface_token:';
const TOKEN_ENTROPY_BYTES = 32; // number-ok: 256-bit bearer token entropy
const VALID_SURFACES = new Set<SurfaceKind>(['openclaw', 'mcp', 'relay', 'dashboard', 'cli']);
const VALID_CHANNELS = new Set<ApprovalDecisionChannel>([
  'openclaw',
  'dashboard_touch',
  'mcp_elicitation',
]);

export type TokenGrant =
  | { readonly kind: 'surface' }
  | { readonly kind: 'ingest'; readonly source: string };

export interface StoredTokenEntry {
  readonly token_hash: string;
  readonly record: SurfaceTokenRecord;
  readonly grant: TokenGrant;
}

export interface IssueTokenInput {
  readonly surface: SurfaceKind;
  readonly label: string;
  readonly grant?: TokenGrant;
  readonly is_secure_model_agent?: boolean;
  readonly may_vouch_owner_turn?: boolean;
  readonly approval_channels?: readonly ApprovalDecisionChannel[];
}

export interface IssuedSurfaceToken {
  readonly token: string;
  readonly record: SurfaceTokenRecord;
  readonly grant: TokenGrant;
}

export interface AuthenticatedToken {
  readonly record: SurfaceTokenRecord;
  readonly grant: TokenGrant;
}

export interface TokenManager {
  issue(input: IssueTokenInput): Promise<IssuedSurfaceToken>;
  authenticate(bearerToken: string): Promise<AuthenticatedToken | null>;
  revoke(tokenIdOrAgentName: string): Promise<boolean>;
  list(): Promise<readonly SurfaceTokenRecord[]>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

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

function parseGrant(raw: unknown): TokenGrant | null {
  if (!isRecord(raw)) return null;
  if (raw.kind === 'surface') return Object.freeze({ kind: 'surface' });
  if (raw.kind === 'ingest') {
    if (typeof raw.source !== 'string' || !raw.source.trim()) return null;
    return Object.freeze({ kind: 'ingest', source: raw.source });
  }
  return null;
}

function parseTokenRecord(raw: unknown): SurfaceTokenRecord | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id.trim()) return null;
  if (typeof raw.surface !== 'string' || !VALID_SURFACES.has(raw.surface as SurfaceKind)) {
    return null;
  }
  if (typeof raw.label !== 'string' || !raw.label.trim()) return null;
  if (typeof raw.is_secure_model_agent !== 'boolean') return null;
  if (typeof raw.may_vouch_owner_turn !== 'boolean') return null;
  if (!Array.isArray(raw.approval_channels)) return null;
  const channels: ApprovalDecisionChannel[] = [];
  for (const ch of raw.approval_channels) {
    if (typeof ch !== 'string' || !VALID_CHANNELS.has(ch as ApprovalDecisionChannel)) return null;
    channels.push(ch as ApprovalDecisionChannel);
  }
  if (typeof raw.created_at !== 'number' || !Number.isFinite(raw.created_at)) return null;
  if (
    raw.revoked_at !== null &&
    (typeof raw.revoked_at !== 'number' || !Number.isFinite(raw.revoked_at))
  ) {
    return null;
  }
  return Object.freeze({
    id: raw.id,
    surface: raw.surface as SurfaceKind,
    label: raw.label,
    is_secure_model_agent: raw.is_secure_model_agent,
    may_vouch_owner_turn: raw.may_vouch_owner_turn,
    approval_channels: Object.freeze(channels),
    created_at: raw.created_at,
    revoked_at: raw.revoked_at,
  });
}

function parseStoredEntry(raw: unknown): StoredTokenEntry | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.token_hash !== 'string' ||
    !raw.token_hash ||
    raw.token_hash.length % 2 !== 0 ||
    !/^[0-9a-f]+$/i.test(raw.token_hash)
  ) {
    return null;
  }
  const record = parseTokenRecord(raw.record);
  const grant = parseGrant(raw.grant);
  if (!record || !grant) return null;
  return { token_hash: raw.token_hash, record, grant };
}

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
        const entry = parseStoredEntry(JSON.parse(rec.secret));
        if (entry) out.push(entry);
      } catch {
        // Skip corrupt record so damaged entries never authenticate.
      }
    }
    return out;
  };

  return {
    issue: (input) =>
      serialize(async () => {
        const rawGrant: TokenGrant = input.grant ?? { kind: 'surface' };
        let grant: TokenGrant;
        if (rawGrant.kind === 'ingest') {
          const source = rawGrant.source.trim();
          if (!source) throw new Error('Ingest token requires a non-empty source');
          if (input.is_secure_model_agent) {
            throw new Error('Ingest tokens cannot be secure agents');
          }
          grant = Object.freeze({ kind: 'ingest', source });
        } else if (rawGrant.kind === 'surface') {
          grant = Object.freeze({ kind: 'surface' });
        } else {
          throw new Error('Invalid token grant');
        }
        const label = input.label.trim();
        if (!label) throw new Error('Token label must be non-empty');
        const id = `tok_${randomUUID()}`;
        const rawToken = `oly_${randomBytes(TOKEN_ENTROPY_BYTES).toString('base64url')}`;
        const mayVouch =
          grant.kind === 'ingest'
            ? false
            : (input.may_vouch_owner_turn ??
              (input.surface === 'openclaw' ||
                input.surface === 'dashboard' ||
                input.surface === 'mcp'));
        const channels =
          grant.kind === 'ingest'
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
        const stored: StoredTokenEntry = { token_hash: sha256Hex(rawToken), record, grant };
        await credentials.set(`${TOKEN_KEY_PREFIX}${id}`, JSON.stringify(stored));
        return { token: rawToken, record, grant };
      }),

    async authenticate(bearerToken) {
      if (!bearerToken.trim()) return null;
      const incoming = sha256Hex(bearerToken);
      let matched: StoredTokenEntry | null = null;
      for (const entry of await loadEntries()) {
        if (safeHexEq(incoming, entry.token_hash)) matched = entry;
      }
      if (!matched || matched.record.revoked_at !== null) return null;
      return { record: matched.record, grant: matched.grant };
    },

    revoke: (tokenIdOrAgentName) =>
      serialize(async () => {
        const directKey = `${TOKEN_KEY_PREFIX}${tokenIdOrAgentName}`;
        const existing = await credentials.get(directKey);
        let key = directKey;
        let parsed: StoredTokenEntry | null = null;
        if (existing) {
          try {
            parsed = parseStoredEntry(JSON.parse(existing.secret));
          } catch {
            parsed = null;
          }
        }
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
    grant: { kind: 'surface' },
    is_secure_model_agent: false,
    may_vouch_owner_turn: false,
    approval_channels: [],
  });
}
