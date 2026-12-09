// Per-surface, per-push-source, and per-secure-agent bearer tokens via CredentialStore
// (Plan 11.8, freeze review C.3, Wall 1, Wall 2).

import { randomBytes, randomUUID } from 'node:crypto';
import { Validator } from '@cfworker/json-schema';
import type {
  ApprovalDecisionChannel,
  CredentialStore,
  SurfaceKind,
  SurfaceTokenRecord,
} from '@olympus/memory-core';
import {
  createSerialQueue,
  HEX_STR,
  NON_EMPTY_STR,
  safeHexEq,
  sha256Hex,
  strictObj,
} from './policy.ts';

const TOKEN_KEY_PREFIX = 'surface_token:';
const TOKEN_ENTROPY_BYTES = 32; // number-ok: 256-bit bearer token entropy
const TOKEN_ENTRY_VALIDATOR = new Validator(
  strictObj({
    token_hash: HEX_STR,
    record: strictObj({
      id: NON_EMPTY_STR,
      surface: { type: 'string', enum: ['openclaw', 'mcp', 'relay', 'dashboard', 'cli'] },
      label: NON_EMPTY_STR,
      is_secure_model_agent: { type: 'boolean' },
      may_vouch_owner_turn: { type: 'boolean' },
      approval_channels: {
        type: 'array',
        items: { type: 'string', enum: ['openclaw', 'dashboard_touch', 'mcp_elicitation'] },
      },
      created_at: { type: 'number' },
      revoked_at: { type: ['number', 'null'] },
    }),
    grant: {
      oneOf: [
        strictObj({ kind: { const: 'surface' } }),
        strictObj({ kind: { const: 'ingest' }, source: NON_EMPTY_STR }),
      ],
    },
  }),
  '7',
  true,
);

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
  revoke(tokenId: string): Promise<boolean>;
  list(): Promise<readonly SurfaceTokenRecord[]>;
}

const defaultChannels = (surface: SurfaceKind): readonly ApprovalDecisionChannel[] => {
  if (surface === 'openclaw') return ['openclaw'];
  if (surface === 'dashboard') return ['dashboard_touch'];
  if (surface === 'mcp') return ['mcp_elicitation'];
  return [];
};

function parseStoredEntry(raw: unknown): StoredTokenEntry | null {
  if (!TOKEN_ENTRY_VALIDATOR.validate(raw).valid) return null;
  const entry = raw as StoredTokenEntry;
  const record: SurfaceTokenRecord = Object.freeze({
    ...entry.record,
    approval_channels: Object.freeze([...entry.record.approval_channels]),
  });
  return { token_hash: entry.token_hash, record, grant: Object.freeze({ ...entry.grant }) };
}

export function createTokenManager(
  credentials: CredentialStore,
  nowMs: () => number = Date.now,
): TokenManager {
  const serialize = createSerialQueue();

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
          if (input.is_secure_model_agent) throw new Error('Ingest tokens cannot be secure agents');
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
        const isIngest = grant.kind === 'ingest';
        const defaultVouch =
          input.surface === 'openclaw' || input.surface === 'dashboard' || input.surface === 'mcp';
        const record: SurfaceTokenRecord = Object.freeze({
          id,
          surface: input.surface,
          label,
          is_secure_model_agent: Boolean(input.is_secure_model_agent),
          may_vouch_owner_turn: isIngest ? false : (input.may_vouch_owner_turn ?? defaultVouch),
          approval_channels: Object.freeze(
            isIngest ? [] : [...(input.approval_channels ?? defaultChannels(input.surface))],
          ),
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

    revoke: (tokenId) =>
      serialize(async () => {
        if (!tokenId.trim()) return false;
        const key = `${TOKEN_KEY_PREFIX}${tokenId}`;
        const existing = await credentials.get(key);
        if (!existing) return false;
        let parsed: StoredTokenEntry | null = null;
        try {
          parsed = parseStoredEntry(JSON.parse(existing.secret));
        } catch {
          parsed = null;
        }
        if (!parsed || parsed.record.id !== tokenId) return false;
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
  });
}
