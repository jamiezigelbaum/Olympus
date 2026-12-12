// Olympus connect-relay v2 wire protocol codec, Ed25519 install identity, PoW solver,
// and routable oly2.* token helpers (M5, Plan §4.1, R30, R38).

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const PROTOCOL_VERSION = 2;
export const CONNECT_PATH = '/v2/connect';
export const AUTH_LEGACY = 2;
export const AUTH_BOUND = 3;
export type AuthScheme = typeof AUTH_LEGACY | typeof AUTH_BOUND;
export const MAX_TEXT_FRAME_BYTES = 16_384; // number-ok: connect-relay v2 control frame ceiling
export const MAX_BODY_CHUNK_BYTES = 65_536; // number-ok: connect-relay v2 binary chunk ceiling
export const MAX_REGISTRATION_POW_BITS = 22; // number-ok: cap against hostile relay PoW spin
export const RELAY_FEATURE_SURFACES = 'surfaces';
export const MAX_SURFACE_ENTRIES = 32; // number-ok: connect-relay per-install surface map cap
export const AUTHENTICATED_RESPONSE_HEADER = 'x-olympus-authenticated';
export const SURFACE_RESPONSE_HEADER = 'x-olympus-surface';

export type CredentialSurface = 'chatgpt' | 'claude-app' | 'remote';
export type CredentialKind = 'access' | 'refresh' | 'code';

const SIGNATURE_DOMAIN = 'olympus-connect-relay/v2';
const POW_DOMAIN = 'olympus-connect-relay/v2/register-pow';
const SURFACE_FP_DOMAIN = 'olympus-relay/surface-fingerprint/v1\n';
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const INSTALL_ID_RE = /^[a-z2-7]{32}$/;
const TOKEN_PREFIX: Readonly<Record<CredentialKind, string>> = {
  access: 'oly2',
  refresh: 'oly2r',
  code: 'oly2c',
};
const FILE_MODE = 0o600; // number-ok: owner-only key file permissions
const DIR_MODE = 0o700; // number-ok: owner-only directory permissions

export interface RelayInstallIdentity {
  readonly installId: string;
  readonly publicKeySpki: string;
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
}

export interface SurfaceEntry {
  readonly endpoint: 'default' | 'directory';
  readonly fingerprint: string;
  readonly surface: CredentialSurface;
  readonly expiresAt: number;
}

export function normalizeSurface(value: unknown): CredentialSurface {
  return value === 'chatgpt' || value === 'claude-app' ? value : 'remote';
}

function base32(data: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function installIdForPublicKey(spkiDer: Uint8Array): string {
  return base32(createHash('sha256').update(spkiDer).digest().subarray(0, 20)); // number-ok: first 160 bits = 32 base32 chars
}

export function loadOrCreateInstallIdentity(dataDir: string): RelayInstallIdentity {
  const path = join(dataDir, 'relay-identity.json');
  if (existsSync(path)) {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as {
      private_key_pkcs8?: string;
      public_key_spki?: string;
    };
    if (typeof raw.private_key_pkcs8 === 'string' && typeof raw.public_key_spki === 'string') {
      const privateKey = createPrivateKey({
        key: Buffer.from(raw.private_key_pkcs8, 'base64url'),
        format: 'der',
        type: 'pkcs8',
      });
      const publicKey = createPublicKey({
        key: Buffer.from(raw.public_key_spki, 'base64url'),
        format: 'der',
        type: 'spki',
      });
      const spkiDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
      return {
        installId: installIdForPublicKey(spkiDer),
        publicKeySpki: spkiDer.toString('base64url'),
        privateKey,
        publicKey,
      };
    }
  }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const pkcs8Der = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer;
  const installId = installIdForPublicKey(spkiDer);
  const publicKeySpki = spkiDer.toString('base64url');
  mkdirSync(dirname(path), { recursive: true, mode: DIR_MODE });
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        version: 1,
        install_id: installId,
        public_key_spki: publicKeySpki,
        private_key_pkcs8: pkcs8Der.toString('base64url'),
      },
      null,
      2,
    )}\n`,
    { mode: FILE_MODE },
  );
  chmodSync(path, FILE_MODE);
  return { installId, publicKeySpki, privateKey, publicKey };
}

function signedPayload(
  kind: 'hello' | 'register',
  nonce: string,
  installId: string,
  relayHost: string,
  scheme: AuthScheme,
): Buffer {
  const fields =
    scheme === AUTH_LEGACY
      ? [SIGNATURE_DOMAIN, kind, nonce, installId]
      : [SIGNATURE_DOMAIN, kind, nonce, installId, relayHost.toLowerCase()];
  return Buffer.from(fields.join('\n'), 'utf8');
}

export function signInstallMessage(
  privateKey: KeyObject,
  kind: 'hello' | 'register',
  nonce: string,
  installId: string,
  relayHost: string,
  scheme: AuthScheme = AUTH_BOUND,
): string {
  return sign(null, signedPayload(kind, nonce, installId, relayHost, scheme), privateKey).toString(
    'base64url',
  );
}

export function verifyInstallMessage(
  publicKey: KeyObject,
  kind: 'hello' | 'register',
  nonce: string,
  installId: string,
  relayHost: string,
  sig: string,
  scheme: AuthScheme = AUTH_BOUND,
): boolean {
  try {
    return verify(
      null,
      signedPayload(kind, nonce, installId, relayHost, scheme),
      publicKey,
      Buffer.from(sig, 'base64url'),
    );
  } catch {
    return false;
  }
}

function leadingZeroBits(digest: Uint8Array): number {
  let bits = 0;
  for (const byte of digest) {
    if (byte === 0) {
      bits += 8; // number-ok: 8 zero bits per zero byte
      continue;
    }
    return bits + Math.clz32(byte) - 24; // number-ok: 32-bit clz offset for 8-bit byte
  }
  return bits;
}

export function verifyRegistrationPow(
  bits: number,
  nonce: string,
  installId: string,
  relayHost: string,
  pow: string,
): boolean {
  if (bits <= 0) return true;
  const digest = createHash('sha256')
    .update(`${POW_DOMAIN}\n${nonce}\n${installId}\n${relayHost.toLowerCase()}\n${pow}`)
    .digest();
  return leadingZeroBits(digest) >= bits;
}

export async function solveRegistrationPow(
  bits: number,
  nonce: string,
  installId: string,
  relayHost: string,
  signal?: AbortSignal,
): Promise<string> {
  if (!Number.isInteger(bits) || bits < 0 || bits > MAX_REGISTRATION_POW_BITS) {
    throw new Error(`Unsupported registration PoW bits: ${String(bits)}`);
  }
  for (let counter = 0; ; counter += 1) {
    if (counter > 0 && counter % 4_096 === 0) {
      // number-ok: yield event loop every 4096 hashes during PoW
      await new Promise((r) => setTimeout(r, 0));
      if (signal?.aborted) throw new Error('Registration PoW cancelled');
    }
    const candidate = String(counter);
    if (verifyRegistrationPow(bits, nonce, installId, relayHost, candidate)) return candidate;
  }
}

export function mintRoutableToken(kind: CredentialKind, installId: string): string {
  if (!INSTALL_ID_RE.test(installId)) throw new Error('Invalid installId for routable token');
  return `${TOKEN_PREFIX[kind]}.${installId}.${randomBytes(32).toString('base64url')}`; // number-ok: 32 random bytes = 43 base64url chars
}

export function tokenDigestHex(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function surfaceFingerprintFromDigestHex(digestHex: string): string {
  return createHash('sha256')
    .update(SURFACE_FP_DOMAIN, 'utf8')
    .update(Buffer.from(digestHex, 'hex'))
    .digest('base64url');
}

export function encodeBodyFrame(id: number, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(4 + payload.byteLength); // number-ok: 4-byte uint32 stream id prefix
  new DataView(frame.buffer).setUint32(0, id >>> 0, false);
  frame.set(payload, 4); // number-ok: payload starts after 4-byte stream id
  return frame;
}

export function decodeBodyFrame(
  frame: Uint8Array,
): { readonly id: number; readonly payload: Uint8Array } | undefined {
  if (frame.byteLength <= 4 || frame.byteLength > 4 + MAX_BODY_CHUNK_BYTES) return undefined; // number-ok: 4-byte header
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  return { id: view.getUint32(0, false), payload: frame.subarray(4) }; // number-ok: 4-byte header
}

export function* chunkBody(data: Uint8Array): Generator<Uint8Array> {
  for (let offset = 0; offset < data.byteLength; offset += MAX_BODY_CHUNK_BYTES) {
    yield data.subarray(offset, Math.min(data.byteLength, offset + MAX_BODY_CHUNK_BYTES));
  }
}
