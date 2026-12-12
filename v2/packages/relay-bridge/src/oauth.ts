// Local OAuth 2.1 + PKCE token issuer for remote MCP clients (ChatGPT, Claude app, Grok Bot).
// Stores only SHA-256 digests (never plaintext tokens) in relay-tokens.json (0600).

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  MAX_SURFACE_ENTRIES,
  mintRoutableToken,
  normalizeSurface,
  surfaceFingerprintFromDigestHex,
  tokenDigestHex,
  type CredentialSurface,
  type SurfaceEntry,
} from './protocol.ts';

const ACCESS_TOKEN_TTL_SEC = 3_600; // number-ok: 1-hour OAuth access token lifetime
const REFRESH_TOKEN_TTL_SEC = 7_776_000; // number-ok: 90-day OAuth refresh token lifetime
const AUTH_CODE_TTL_SEC = 300; // number-ok: 5-minute OAuth authorization code lifetime
const FILE_MODE = 0o600; // number-ok: owner-only token ledger permissions
const DIR_MODE = 0o700; // number-ok: owner-only directory permissions

interface AuthCodeRecord {
  readonly code_digest: string;
  readonly client_id: string;
  readonly redirect_uri: string;
  readonly code_challenge: string;
  readonly surface: CredentialSurface;
  readonly expires_at: number;
}

interface TokenRecord {
  readonly access_digest: string;
  readonly refresh_digest: string;
  readonly client_id: string;
  readonly surface: CredentialSurface;
  readonly access_expires_at: number;
  readonly refresh_expires_at: number;
}

interface PersistedOAuthState {
  readonly version: 1;
  readonly tokens: readonly TokenRecord[];
}

export interface VerifiedRemoteToken {
  readonly client_id: string;
  readonly surface: CredentialSurface;
  readonly access_expires_at: number;
}

export interface RelayOAuthStore {
  issueAuthCode(input: {
    readonly clientId: string;
    readonly redirectUri: string;
    readonly codeChallenge: string;
    readonly surface?: CredentialSurface;
  }): string;
  exchangeAuthCode(input: {
    readonly code: string;
    readonly clientId: string;
    readonly redirectUri: string;
    readonly codeVerifier: string;
  }): {
    readonly access_token: string;
    readonly refresh_token: string;
    readonly token_type: 'Bearer';
    readonly expires_in: number;
    readonly surface: CredentialSurface;
  } | null;
  refreshAccessToken(input: { readonly refreshToken: string; readonly clientId?: string }): {
    readonly access_token: string;
    readonly refresh_token: string;
    readonly token_type: 'Bearer';
    readonly expires_in: number;
    readonly surface: CredentialSurface;
  } | null;
  revokeToken(token: string): boolean;
  verifyAccessToken(token: string): VerifiedRemoteToken | null;
  listSurfaceEntries(): readonly SurfaceEntry[];
}

function pkceS256(verifier: string): string {
  return createHash('sha256').update(verifier, 'utf8').digest('base64url');
}

export function createRelayOAuthStore(options: {
  readonly dataDir: string;
  readonly installId: string;
  readonly nowMs?: () => number;
}): RelayOAuthStore {
  const nowSec = () => Math.floor((options.nowMs ?? Date.now)() / 1_000); // number-ok: ms to sec
  const filePath = join(options.dataDir, 'relay-tokens.json');
  const codes = new Map<string, AuthCodeRecord>();
  const tokens: TokenRecord[] = [];

  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedOAuthState>;
      if (Array.isArray(parsed.tokens)) {
        const now = nowSec();
        for (const rec of parsed.tokens) {
          if (rec && typeof rec.access_digest === 'string' && rec.refresh_expires_at > now) {
            tokens.push(rec);
          }
        }
      }
    } catch {
      // Ignore corrupt/empty store on boot; fresh tokens can be issued.
    }
  }

  const persist = (): void => {
    const now = nowSec();
    const live = tokens.filter((t) => t.refresh_expires_at > now);
    tokens.length = 0;
    tokens.push(...live);
    mkdirSync(dirname(filePath), { recursive: true, mode: DIR_MODE });
    writeFileSync(
      filePath,
      `${JSON.stringify({ version: 1, tokens } satisfies PersistedOAuthState, null, 2)}\n`,
      { mode: FILE_MODE },
    );
    chmodSync(filePath, FILE_MODE);
  };

  const mintPair = (clientId: string, surface: CredentialSurface) => {
    const now = nowSec();
    const accessToken = mintRoutableToken('access', options.installId);
    const refreshToken = mintRoutableToken('refresh', options.installId);
    tokens.push({
      access_digest: tokenDigestHex(accessToken),
      refresh_digest: tokenDigestHex(refreshToken),
      client_id: clientId,
      surface,
      access_expires_at: now + ACCESS_TOKEN_TTL_SEC,
      refresh_expires_at: now + REFRESH_TOKEN_TTL_SEC,
    });
    persist();
    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer' as const,
      expires_in: ACCESS_TOKEN_TTL_SEC,
      surface,
    };
  };

  return {
    issueAuthCode(input) {
      const code = mintRoutableToken('code', options.installId);
      const digest = tokenDigestHex(code);
      codes.set(digest, {
        code_digest: digest,
        client_id: input.clientId,
        redirect_uri: input.redirectUri,
        code_challenge: input.codeChallenge,
        surface: normalizeSurface(input.surface),
        expires_at: nowSec() + AUTH_CODE_TTL_SEC,
      });
      return code;
    },

    exchangeAuthCode(input) {
      const digest = tokenDigestHex(input.code);
      const rec = codes.get(digest);
      codes.delete(digest);
      if (!rec || rec.expires_at <= nowSec()) return null;
      if (rec.client_id !== input.clientId || rec.redirect_uri !== input.redirectUri) return null;
      if (!input.codeVerifier || pkceS256(input.codeVerifier) !== rec.code_challenge) return null;
      return mintPair(rec.client_id, rec.surface);
    },

    refreshAccessToken(input) {
      const digest = tokenDigestHex(input.refreshToken);
      const now = nowSec();
      const idx = tokens.findIndex((t) => t.refresh_digest === digest);
      if (idx < 0) return null;
      const prev = tokens[idx]!;
      tokens.splice(idx, 1);
      if (prev.refresh_expires_at <= now) {
        persist();
        return null;
      }
      if (input.clientId && input.clientId !== prev.client_id) {
        persist();
        return null;
      }
      return mintPair(prev.client_id, prev.surface);
    },

    revokeToken(token) {
      const digest = tokenDigestHex(token);
      const before = tokens.length;
      const remaining = tokens.filter(
        (t) => t.access_digest !== digest && t.refresh_digest !== digest,
      );
      if (remaining.length === before) return false;
      tokens.length = 0;
      tokens.push(...remaining);
      persist();
      return true;
    },

    verifyAccessToken(token) {
      const digest = tokenDigestHex(token);
      const now = nowSec();
      const hit = tokens.find((t) => t.access_digest === digest && t.access_expires_at > now);
      if (!hit) return null;
      return {
        client_id: hit.client_id,
        surface: hit.surface,
        access_expires_at: hit.access_expires_at,
      };
    },

    listSurfaceEntries() {
      const now = nowSec();
      return tokens
        .filter((t) => t.access_expires_at > now)
        .sort((a, b) => b.access_expires_at - a.access_expires_at)
        .slice(0, MAX_SURFACE_ENTRIES)
        .map((t) => ({
          endpoint: 'default' as const,
          fingerprint: surfaceFingerprintFromDigestHex(t.access_digest),
          surface: t.surface,
          expiresAt: t.access_expires_at,
        }));
    },
  };
}
