// Local loopback OAuth 2.1 consent server for @olympus/relay-bridge.
// Answers mcp.olympusplugin.ai's /connect/authorize bridge on 127.0.0.1:<port> (default 8010)
// so only a browser with direct loopback access to the owner's machine can mint an auth code.

import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { RelayOAuthStore } from './oauth.ts';
import type { CredentialSurface } from './protocol.ts';
import type { RelayTunnelClient } from './tunnel.ts';

export const DEFAULT_CONSENT_PORT = 8_010; // number-ok: matches connect-relay RELAY_ENGINE_PORT default
const PENDING_TTL_MS = 300_000; // number-ok: 5-minute consent form window
const MAX_PENDING_FORMS = 64; // number-ok: cap pending CSRF consent tokens
const MAX_FORM_BODY_BYTES = 8_192; // number-ok: consent POST body ceiling
const CSRF_BYTES = 24; // number-ok: 192-bit single-use CSRF token

const CHATGPT_CODEX_CLIENT_ID = 'https://chatgpt.com/oauth/codex/client.json';
const CHATGPT_CLIENT_RE =
  /^https:\/\/chatgpt\.com\/oauth\/(?:[A-Za-z0-9_-]{1,128}\/)?client\.json$/;
const CHATGPT_REDIRECT_RE = /^https:\/\/chatgpt\.com\/connector\/oauth\/([A-Za-z0-9_-]{1,128})$/;
const CHATGPT_STABLE_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const CLAUDE_CLIENT_ID = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const CLAUDE_REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const GROK_CLIENT_ID = 'https://grok.com/oauth/mcp-client.json';
const GROK_REDIRECTS = new Set([
  'https://grok.com/connectors-oauth-exchange-code/',
  'https://console.x.ai/connectors-oauth-exchange-code/',
]);
const CURSOR_CLIENT_ID = 'https://cursor.com/oauth/mcp-client.json';
const CURSOR_REDIRECTS = new Set([
  'https://www.cursor.com/agents/mcp/oauth/callback',
  'https://www.cursor.com/bot/mcp/oauth/callback',
  'https://grok.com/connectors-oauth-exchange-code/',
]);
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;

export interface ResolvedConsentClient {
  readonly appName: string;
  readonly surface: CredentialSurface;
}

function isLoopbackCallbackUri(redirectUri: string): boolean {
  try {
    const u = new URL(redirectUri);
    return (
      u.protocol === 'http:' &&
      (u.hostname === '127.0.0.1' || u.hostname === 'localhost') &&
      u.pathname === '/callback' &&
      !u.search &&
      !u.hash
    );
  } catch {
    return false;
  }
}

export function resolvePinnedConsentClient(
  clientId: string,
  redirectUri: string,
): ResolvedConsentClient | null {
  if (clientId === CHATGPT_CODEX_CLIENT_ID) {
    return isLoopbackCallbackUri(redirectUri)
      ? { appName: 'ChatGPT (desktop)', surface: 'chatgpt' }
      : null;
  }
  if (CHATGPT_CLIENT_RE.test(clientId)) {
    const callbackMatch = CHATGPT_REDIRECT_RE.exec(redirectUri);
    const ok =
      redirectUri === CHATGPT_STABLE_REDIRECT ||
      (callbackMatch !== null && callbackMatch[1] !== 'codex');
    return ok ? { appName: 'ChatGPT', surface: 'chatgpt' } : null;
  }
  if (clientId === CLAUDE_CLIENT_ID && redirectUri === CLAUDE_REDIRECT) {
    return { appName: 'Claude', surface: 'claude-app' };
  }
  if (clientId === GROK_CLIENT_ID && GROK_REDIRECTS.has(redirectUri)) {
    return { appName: 'Grok', surface: 'remote' };
  }
  if (clientId === CURSOR_CLIENT_ID && CURSOR_REDIRECTS.has(redirectUri)) {
    return { appName: 'Grok Bot or Cursor', surface: 'remote' };
  }
  return null;
}

interface PendingConsent {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly state: string | null;
  readonly surface: CredentialSurface;
  readonly expiresAt: number;
}

export interface RelayConsentServerOptions {
  readonly oauth: RelayOAuthStore;
  readonly relayUrl: string;
  readonly tunnel?: RelayTunnelClient;
  readonly port?: number;
  readonly host?: string;
  readonly nowMs?: () => number;
}

export interface RelayConsentServer {
  readonly port: number;
  readonly host: string;
  close(): Promise<void>;
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!,
  );
}

function renderHtml(
  status: number,
  body: string,
  res: ServerResponse,
  redirectOrigin?: string,
): void {
  const formAction = redirectOrigin ? `'self' ${redirectOrigin}` : "'self'";
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action ${formAction}`,
  });
  res.end(body);
}

function renderPage(title: string, inner: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · Olympus</title>
<style>
  :root { color-scheme: dark; --bg: #0f1115; --card: #171a21; --line: #282d38; --fg: #eef1f6; --muted: #9aa3b2; --accent: #3d7cf4; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: var(--bg); color: var(--fg); font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  main { width: 100%; max-width: 420px; background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 24px; box-sizing: border-box; }
  h1 { margin: 0 0 8px; font-size: 19px; font-weight: 600; }
  p { margin: 0 0 18px; color: var(--muted); }
  .actions { display: flex; gap: 10px; }
  button { flex: 1; padding: 10px 14px; border-radius: 9px; font: 600 14px/1.2 inherit; cursor: pointer; border: 1px solid var(--line); background: transparent; color: var(--fg); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
</style>
</head>
<body><main>${inner}</main></body>
</html>`;
}

async function readBoundedBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    bytes += buf.byteLength;
    if (bytes > MAX_FORM_BODY_BYTES) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function startRelayConsentServer(
  options: RelayConsentServerOptions,
): Promise<RelayConsentServer> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? DEFAULT_CONSENT_PORT;
  const nowMs = options.nowMs ?? Date.now;
  const relayOrigin = new URL(options.relayUrl).origin;
  const pending = new Map<string, PendingConsent>();

  const prunePending = (now: number): void => {
    for (const [k, v] of pending.entries()) {
      if (v.expiresAt <= now) pending.delete(k);
    }
    while (pending.size >= MAX_PENDING_FORMS) {
      const oldest = pending.keys().next().value;
      if (!oldest) break;
      pending.delete(oldest);
    }
  };

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', `http://${host}`);

      if (url.pathname === '/healthz' && req.method === 'GET') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        });
        res.end(
          JSON.stringify({
            status: 'ok',
            bridge: 'olympus-v2',
            ...(options.tunnel ? { tunnel: options.tunnel.status() } : {}),
          }),
        );
        return;
      }

      if (url.pathname === '/.well-known/oauth-authorization-server' && req.method === 'GET') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        });
        res.end(
          JSON.stringify({
            issuer: relayOrigin,
            authorization_endpoint: `${relayOrigin}/connect/authorize`,
            token_endpoint: `${relayOrigin}/connect/token`,
            revocation_endpoint: `${relayOrigin}/connect/revoke`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            code_challenge_methods_supported: ['S256'],
            token_endpoint_auth_methods_supported: ['none'],
          }),
        );
        return;
      }

      if (url.pathname === '/connect/authorize' && req.method === 'GET') {
        const qp = url.searchParams;
        const responseType = qp.get('response_type') ?? '';
        const clientId = qp.get('client_id') ?? '';
        const redirectUri = qp.get('redirect_uri') ?? '';
        const codeChallenge = qp.get('code_challenge') ?? '';
        const challengeMethod = qp.get('code_challenge_method') ?? '';
        const state = qp.get('state');

        const client = resolvePinnedConsentClient(clientId, redirectUri);
        if (
          !client ||
          responseType !== 'code' ||
          challengeMethod !== 'S256' ||
          !PKCE_CHALLENGE_RE.test(codeChallenge)
        ) {
          renderHtml(
            400,
            renderPage(
              'Invalid connection request',
              '<h1>Invalid connection request</h1><p>This app or return address is not recognized by Olympus.</p>',
            ),
            res,
          );
          return;
        }

        const now = nowMs();
        prunePending(now);
        const csrf = randomBytes(CSRF_BYTES).toString('base64url');
        pending.set(csrf, {
          clientId,
          redirectUri,
          codeChallenge,
          state,
          surface: client.surface,
          expiresAt: now + PENDING_TTL_MS,
        });

        renderHtml(
          200,
          renderPage(
            `Approve ${client.appName}`,
            `<h1>Connect ${escapeHtml(client.appName)} to Olympus?</h1>
<p>${escapeHtml(client.appName)} will be able to search and answer from your Olympus memory under your privacy rules. Secret items are never shared.</p>
<form method="post" action="/connect/authorize">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <div class="actions">
    <button type="submit" name="decision" value="deny">Cancel</button>
    <button type="submit" name="decision" value="approve" class="primary">Approve ${escapeHtml(client.appName)}</button>
  </div>
</form>`,
          ),
          res,
          new URL(redirectUri).origin,
        );
        return;
      }

      if (url.pathname === '/connect/authorize' && req.method === 'POST') {
        const raw = await readBoundedBody(req);
        if (raw === null) {
          renderHtml(
            413,
            renderPage('Request too large', '<h1>Request too large</h1><p>Please try again.</p>'),
            res,
          );
          return;
        }
        const form = new URLSearchParams(raw);
        const csrf = form.get('csrf') ?? '';
        const decision = form.get('decision') ?? '';
        const entry = pending.get(csrf);
        pending.delete(csrf);
        if (!entry || entry.expiresAt <= nowMs()) {
          renderHtml(
            400,
            renderPage(
              'Approval expired',
              '<h1>This approval page expired</h1><p>Go back to the app and start connecting again.</p>',
            ),
            res,
          );
          return;
        }

        const target = new URL(entry.redirectUri);
        if (decision === 'approve') {
          const code = options.oauth.issueAuthCode({
            clientId: entry.clientId,
            redirectUri: entry.redirectUri,
            codeChallenge: entry.codeChallenge,
            surface: entry.surface,
          });
          target.searchParams.set('code', code);
        } else {
          target.searchParams.set('error', 'access_denied');
        }
        if (entry.state) target.searchParams.set('state', entry.state);
        target.searchParams.set('iss', relayOrigin);

        res.writeHead(302, {
          location: target.toString(),
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
        });
        res.end();
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: 'not_found' }));
    })().catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      }
      res.end(JSON.stringify({ error: 'internal_error' }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : requestedPort;
  return {
    port,
    host,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
