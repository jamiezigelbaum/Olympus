// Runtime HTTP server seam (Rule 10): the sole file using node:http server primitives.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const SESSION_COOKIE_NAME = 'olympus_session';
const LOOPBACK_HOST = '127.0.0.1';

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
}

export type HttpRequestHandler = (req: HttpRequestContext) => Promise<HttpResponseSpec>;

export interface LoopbackHttpServer {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

export function parseCookieHeader(
  header: string | undefined,
): { readonly cookies: Record<string, string>; readonly invalid: boolean } {
  const cookies: Record<string, string> = {};
  if (!header) return { cookies, invalid: false };
  for (const rawPart of header.split(';')) {
    const part = rawPart.trim();
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq <= 0) return { cookies, invalid: true };
    const k = part.slice(0, eq).trim();
    const rawVal = part.slice(eq + 1).trim();
    if (!k) return { cookies, invalid: true };
    try {
      cookies[k] = decodeURIComponent(rawVal);
    } catch {
      return { cookies, invalid: true };
    }
  }
  return { cookies, invalid: false };
}

export function formatSessionCookie(
  value: string,
  maxAgeSeconds: number,
  secure = false,
): string {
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
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function startLoopbackHttpServer(
  port: number,
  handler: HttpRequestHandler,
): Promise<LoopbackHttpServer> {
  const sendJson = (res: ServerResponse, spec: HttpResponseSpec): void => {
    res.statusCode = spec.status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (spec.headers) {
      for (const [k, v] of Object.entries(spec.headers)) {
        res.setHeader(k, Array.isArray(v) ? [...v] : v);
      }
    }
    res.end(JSON.stringify(spec.body));
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${LOOPBACK_HOST}`);
    } catch {
      sendJson(res, {
        status: 400,
        body: { ok: false, error: { code: 'bad_request', message: 'Malformed request URL' } },
      });
      return;
    }
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
    }
    const parsedCookies = parseCookieHeader(headers.cookie);
    if (parsedCookies.invalid) {
      sendJson(res, {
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
      .then((spec) => sendJson(res, spec))
      .catch(() => {
        if (!res.headersSent) {
          sendJson(res, {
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
    server.listen(port, LOOPBACK_HOST, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    host: LOOPBACK_HOST,
    port: addr.port,
    url: `http://${LOOPBACK_HOST}:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((e) => (e ? reject(e) : resolve()));
        server.closeAllConnections?.();
      }),
  };
}
