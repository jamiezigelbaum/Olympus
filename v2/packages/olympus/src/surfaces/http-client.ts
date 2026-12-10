// Shared loopback /v1 HTTP helpers and unified surface errors (CLI, MCP, OpenClaw).

import { EngineApiError } from '../contracts.ts';
import type { ApiErrorCode } from '../engine/api-types.ts';
import { ENGINE_DEFAULT_HOST, ENGINE_DEFAULT_PORT } from '../install-defaults.ts';

export { EngineApiError };

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const REFUSED_RESERVED_PORT = 28090; // number-ok: reserved v1 tunnel port refused on L5a

export const ENGINE_DOWN_MESSAGE =
  'Olympus engine is not running or unreachable. ' +
  'Start it with `olympus setup` or check `olympus status`.';

export class EngineUnavailableError extends Error {
  readonly code: ApiErrorCode = 'engine_unavailable';
  constructor(cause?: unknown, message = ENGINE_DOWN_MESSAGE) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'EngineUnavailableError';
  }
}

export function assertNotReservedPort(port: number, setting: string): void {
  if (port === REFUSED_RESERVED_PORT) {
    throw new Error(
      `Refused ${setting}: port ${REFUSED_RESERVED_PORT} is reserved and cannot be used for the Olympus 2.0 engine.`,
    );
  }
}

/** Validates and normalises an engine base URL to a strict loopback HTTP origin. */
export function assertLoopbackBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new EngineApiError({
      code: 'forbidden',
      status: 400,
      message: 'Olympus engine baseUrl must be a loopback HTTP URL.',
    });
  }
  const rootPathOnly = parsed.pathname === '/' || parsed.pathname === '';
  if (
    parsed.protocol !== 'http:' ||
    !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    !rootPathOnly
  ) {
    throw new EngineApiError({
      code: 'forbidden',
      status: 400,
      message: 'Olympus engine baseUrl must be a loopback HTTP origin.',
    });
  }
  if (parsed.port.length > 0) {
    assertNotReservedPort(Number(parsed.port), 'baseUrl port');
  }
  return parsed.origin;
}

export function resolveLoopbackBaseUrl(explicit?: string): string {
  if (explicit !== undefined) return assertLoopbackBaseUrl(explicit.trim());
  return assertLoopbackBaseUrl(`http://${ENGINE_DEFAULT_HOST}:${ENGINE_DEFAULT_PORT}`);
}
