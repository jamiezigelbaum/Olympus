// Runtime HTTP server seam (Rule 10): the sole file using node:http server primitives.
// Handles body byte caps with a typed bad_request before closing the connection (Named fix 4).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ENGINE_DEFAULT_HOST } from '../install-defaults.ts';

export const SESSION_COOKIE_NAME = 'olympus_session';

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
  readonly body: unknown;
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
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    ...(secure ? ['Secure'] : []),
  ];
  return parts.join('; ');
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
  port: number,
  handler: HttpRequestHandler,
): Promise<LoopbackHttpServer> {
  const sendJson = (req: IncomingMessage, res: ServerResponse, spec: HttpResponseSpec): void => {
    if (res.writableEnded) return;
    res.statusCode = spec.status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (spec.headers) {
      for (const [key, val] of Object.entries(spec.headers)) {
        res.setHeader(key, Array.isArray(val) ? [...val] : val);
      }
    }
    if (spec.closeConnection) {
      res.setHeader('Connection', 'close');
      res.end(JSON.stringify(spec.body), () => {
        req.socket?.end();
      });
      return;
    }
    res.end(JSON.stringify(spec.body));
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${ENGINE_DEFAULT_HOST}`);
    } catch {
      sendJson(req, res, {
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
      sendJson(req, res, {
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
    void handler(ctx)
      .then((spec) => sendJson(req, res, spec))
      .catch((err) => {
        console.error('[olympus-engine] unhandled HTTP error:', err);
        if (!res.headersSent) {
          sendJson(req, res, {
            status: 500,
            body: {
              ok: false,
              error: { code: 'internal_error', message: 'Internal server error' },
            },
          });
        }
      });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, ENGINE_DEFAULT_HOST, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    host: ENGINE_DEFAULT_HOST,
    port: addr.port,
    url: `http://${ENGINE_DEFAULT_HOST}:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections?.();
      }),
  };
}
