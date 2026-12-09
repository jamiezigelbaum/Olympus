// Runtime HTTP server seam (Rule 10): the sole file using node:http server primitives.
// Handles body byte caps with a typed bad_request before closing the connection (Named fix 4).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { logEngineEvent, summarizeUnexpectedError } from './log.ts';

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
  readonly headers?: Readonly<Record<string, string | readonly string[]>>;
  readonly closeConnection?: boolean;
}

export type HttpRequestHandler = (req: HttpRequestContext) => Promise<HttpResponseSpec>;

export interface LoopbackHttpServer {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  beginServerClose(): void;
  closeIdleConnections(): void;
  closeAllConnections(): Promise<void>;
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
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      if (err) reject(err);
      else resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onData = (chunk: Buffer): void => {
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        finish(new BodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => finish();
    const onError = (err: Error): void => finish(err);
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
  let closed: Promise<void> = Promise.resolve();
  let closeCallbackErr: unknown = null;
  let hasCloseCallbackErr = false;

  const sendResponse = (
    req: IncomingMessage,
    res: ServerResponse,
    spec: HttpResponseSpec,
  ): Promise<void> => {
    if (res.writableEnded || res.destroyed) return Promise.resolve();
    res.statusCode = spec.status;
    let payload = '';
    if (spec.html !== undefined) {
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

  const errBody = (code: string, message: string) => ({ ok: false, error: { code, message } });

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (closing) {
      void sendResponse(req, res, {
        status: 503,
        body: errBody('unavailable', 'Engine is shutting down'),
        closeConnection: true,
      });
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${host}`);
    } catch {
      void sendResponse(req, res, { status: 400, body: errBody('bad_request', 'Malformed URL') });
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
        body: errBody('bad_request', 'Malformed Cookie header'),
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
      .catch(async (err) => {
        logEngineEvent({ code: 'http_send_failed', fault: summarizeUnexpectedError(err) });
        if (!res.headersSent) {
          try {
            await sendResponse(req, res, {
              status: 500,
              body: errBody('internal_error', 'Internal server error'),
            });
          } catch (fallbackErr) {
            logEngineEvent({
              code: 'http_fallback_send_failed',
              fault: summarizeUnexpectedError(fallbackErr),
            });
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

  const finishClose = async (errs: unknown[]): Promise<void> => {
    await closed;
    if (hasCloseCallbackErr) errs.push(closeCallbackErr);
    if (errs.length === 1) throw errs[0];
    if (errs.length > 1) {
      throw new AggregateError(errs, `HTTP server close failed with ${errs.length} errors`);
    }
  };
  const runCloseAll = (): Promise<void> => {
    const errs: unknown[] = [];
    try {
      server.closeAllConnections?.();
    } catch (err) {
      errs.push(err);
    }
    return finishClose(errs);
  };
  const drainInFlight = async (): Promise<void> => {
    while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
  };

  const addr = server.address() as AddressInfo;
  return {
    host,
    port: addr.port,
    url: `http://${host}:${addr.port}`,
    beginServerClose: () => {
      closing = true;
      const done = Promise.withResolvers<void>();
      closed = done.promise;
      try {
        server.close((err) => {
          if (err) {
            closeCallbackErr = err;
            hasCloseCallbackErr = true;
          }
          done.resolve();
        });
      } catch (err) {
        done.resolve();
        throw err;
      }
    },
    closeIdleConnections: () => {
      server.closeIdleConnections?.();
    },
    closeAllConnections: () =>
      inFlight.size === 0 ? runCloseAll() : drainInFlight().then(runCloseAll),
  };
}
