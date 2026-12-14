import { createHmac, randomBytes } from 'node:crypto';

export const OAUTH_RELAY_STATE_VERSION = 1;

export interface OAuthRelayStatePayload {
  v: number;
  origin: string;
  source: string;
  nonce: string;
  iat: number;
}

export function createOAuthRelayNonce(): string {
  return randomBytes(32).toString('base64url');
}

export function signOAuthRelayState(
  payload: Omit<OAuthRelayStatePayload, 'v'> & { v?: number },
  key: string,
): string {
  const body: OAuthRelayStatePayload = {
    v: payload.v ?? OAUTH_RELAY_STATE_VERSION,
    origin: payload.origin,
    source: payload.source,
    nonce: payload.nonce,
    iat: payload.iat,
  };
  const segment = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
  const sig = createHmac('sha256', Buffer.from(key, 'base64url')).update(segment, 'ascii').digest('base64url');
  return `${segment}.${sig}`;
}
