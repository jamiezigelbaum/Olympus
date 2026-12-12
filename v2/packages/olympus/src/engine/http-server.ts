// Runtime HTTP server seam (Rule 10): the sole file using node:http server primitives.
// Handles body byte caps with a typed bad_request before closing the connection (Named fix 4).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const SESSION_COOKIE_NAME = 'olympus_session';
export const SIGN_IN_COOKIE_NAME = 'olympus_sign_in';

export class BodyTooLargeError extends Error {
  constructor() {
    super('Request body exceeds maximum allowed size');
    this.name = 'BodyTooLargeError';
  }
}

export interface HttpRequestContext {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly cookies: Readonly<Record<string, string>>;
  readJsonBody(maxBytes: number): Promise<unknown>;
}

export interface HttpResponseSpec {
  readonly status: number;
  readonly body?: unknown;
  readonly html?: string;
  readonly binary?: { readonly bytes: Uint8Array; readonly contentType: string };
  readonly headers?: Readonly<Record<string, string | readonly string[]>>;
  readonly closeConnection?: boolean;
}

export type HttpRequestHandler = (req: HttpRequestContext) => Promise<HttpResponseSpec>;

export interface LoopbackHttpServer {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

export function parseCookieHeader(header: string | undefined): {
  readonly cookies: Record<string, string>;
  readonly invalid: boolean;
} {
  const cookies: Record<string, string> = {};
  if (!header) return { cookies, invalid: false };
  for (const rawPart of header.split(';')) {
    const part = rawPart.trim();
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq <= 0) return { cookies, invalid: true };
    const key = part.slice(0, eq).trim();
    const rawVal = part.slice(eq + 1).trim();
    if (!key) return { cookies, invalid: true };
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      return { cookies, invalid: true };
    }
  }
  return { cookies, invalid: false };
}

export function formatSessionCookie(value: string, maxAgeSeconds: number, secure = false): string {
  return [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}

export function formatSignInCookie(value: string, expiresAtMs: number, secure = false): string {
  return [
    `${SIGN_IN_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/v1/sign-in/',
    `Expires=${new Date(expiresAtMs).toUTCString()}`,
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}

function readRawBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const rawLength = req.headers['content-length'];
  if (rawLength !== undefined) {
    const declared = Number(rawLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.pause();
      return Promise.reject(new BodyTooLargeError());
    }
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const onData = (chunk: Buffer): void => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
        req.pause();
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

export async function startLoopbackHttpServer(
  host: string,
  port: number,
  handler: HttpRequestHandler,
): Promise<LoopbackHttpServer> {
  let closing = false;
  const inFlight = new Set<Promise<void>>();
  let closePromise: Promise<void> | null = null;

  const sendResponse = (
    req: IncomingMessage,
    res: ServerResponse,
    spec: HttpResponseSpec,
  ): Promise<void> => {
    if (res.writableEnded || res.destroyed) return Promise.resolve();
    res.statusCode = spec.status;
    let payload: string | Buffer = '';
    if (spec.binary !== undefined) {
      res.setHeader('Content-Type', spec.binary.contentType);
      payload = Buffer.from(
        spec.binary.bytes.buffer,
        spec.binary.bytes.byteOffset,
        spec.binary.bytes.byteLength,
      );
      res.setHeader('Content-Length', String(payload.byteLength));
    } else if (spec.html !== undefined) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      payload = spec.html;
    } else if (spec.body !== undefined) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      payload = JSON.stringify(spec.body);
    }
    if (spec.headers) {
      for (const [key, val] of Object.entries(spec.headers)) {
        res.setHeader(key, Array.isArray(val) ? [...val] : val);
      }
    }
    const closeAfter = Boolean(spec.closeConnection || closing);
    if (closeAfter) res.setHeader('Connection', 'close');
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        res.off('close', done);
        res.off('error', done);
        resolve();
      };
      res.once('close', done);
      res.once('error', done);
      res.end(payload, () => {
        if (closeAfter) req.socket?.end();
        done();
      });
    });
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (closing) {
      void sendResponse(req, res, {
        status: 503,
        body: { ok: false, error: { code: 'unavailable', message: 'Engine is shutting down' } },
        closeConnection: true,
      });
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${host}`);
    } catch {
      void sendResponse(req, res, {
        status: 400,
        body: { ok: false, error: { code: 'bad_request', message: 'Malformed request URL' } },
      });
      return;
    }
    const headers: Record<string, string | undefined> = {};
    for (const [key, val] of Object.entries(req.headers)) {
      headers[key.toLowerCase()] = Array.isArray(val) ? val.join(', ') : val;
    }
    const parsedCookies = parseCookieHeader(headers.cookie);
    if (parsedCookies.invalid) {
      void sendResponse(req, res, {
        status: 400,
        body: { ok: false, error: { code: 'bad_request', message: 'Malformed Cookie header' } },
      });
      return;
    }
    const ctx: HttpRequestContext = {
      method: (req.method ?? 'GET').toUpperCase(),
      path: url.pathname,
      query: url.searchParams,
      headers,
      cookies: parsedCookies.cookies,
      async readJsonBody(maxBytes) {
        const raw = await readRawBody(req, maxBytes);
        return raw.trim() ? JSON.parse(raw) : {};
      },
    };
    const task = handler(ctx)
      .then((spec) => sendResponse(req, res, spec))
      .catch(async () => {
        console.error('[olympus-engine] unhandled HTTP error');
        if (!res.headersSent) {
          try {
            await sendResponse(req, res, {
              status: 500,
              body: {
                ok: false,
                error: { code: 'internal_error', message: 'Internal server error' },
              },
            });
          } catch {
            console.error('[olympus-engine] failed to send error response');
          }
        }
      });
    inFlight.add(task);
    void task.finally(() => {
      inFlight.delete(task);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    host,
    port: addr.port,
    url: `http://${host}:${addr.port}`,
    close: () => {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        const errors: unknown[] = [];
        const closed = new Promise<void>((resolve) => {
          try {
            server.close((err) => {
              if (err) errors.push(err);
              resolve();
            });
          } catch (err) {
            errors.push(err);
            resolve();
          }
        });
        try {
          server.closeIdleConnections?.();
        } catch (err) {
          errors.push(err);
        }
        while (inFlight.size > 0) {
          await Promise.allSettled([...inFlight]);
        }
        try {
          server.closeAllConnections?.();
        } catch (err) {
          errors.push(err);
        }
        await closed;
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) {
          throw new AggregateError(errors, `HTTP server close failed with ${errors.length} errors`);
        }
      })();
      return closePromise;
    },
  };
}
