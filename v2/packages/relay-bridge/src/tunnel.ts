// Persistent outbound WebSocket client to Olympus connect-relay (/v2/connect).
// Handles challenge/hello/register+PoW handshake, surfaces sync, and multiplexed HTTP streams.

import type { Limits } from '@olympus/memory-core';
import type { RelayHttpRequest, RelayHttpResponse } from './mcp-handler.ts';
import type { RelayOAuthStore } from './oauth.ts';
import {
  AUTH_BOUND,
  AUTH_LEGACY,
  CONNECT_PATH,
  PROTOCOL_VERSION,
  RELAY_FEATURE_SURFACES,
  chunkBody,
  decodeBodyFrame,
  encodeBodyFrame,
  signInstallMessage,
  solveRegistrationPow,
  type AuthScheme,
  type RelayInstallIdentity,
} from './protocol.ts';

export type RelayBridgeState = 'stopped' | 'connecting' | 'ready' | 'reconnecting';

export interface RelaySocketLike {
  readonly readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface RelayTunnelOptions {
  readonly relayUrl: string;
  readonly identity: RelayInstallIdentity;
  readonly oauth: RelayOAuthStore;
  readonly limits: Limits;
  readonly handleRequest: (
    req: RelayHttpRequest,
    signal: AbortSignal,
  ) => Promise<RelayHttpResponse>;
  readonly createSocket?: (url: string) => RelaySocketLike;
  readonly pingIntervalMs?: number;
  readonly onStateChange?: (state: RelayBridgeState, detail?: string | null) => void;
}

export interface RelayTunnelClient {
  start(): void;
  stop(): void;
  sendSurfaces(): void;
  status(): {
    readonly state: RelayBridgeState;
    readonly install_id: string;
    readonly relay_host: string;
    readonly active_streams: number;
    readonly last_error: string | null;
  };
}

interface InboundStream {
  readonly id: number;
  readonly method: string;
  readonly path: string;
  readonly headers: Array<[string, string]>;
  readonly chunks: Uint8Array[];
  bytes: number;
  readonly controller: AbortController;
}

const DEFAULT_PING_INTERVAL_MS = 30_000; // number-ok: keepalive well under connect-relay's 120s idleTimeout

export function createRelayTunnelClient(options: RelayTunnelOptions): RelayTunnelClient {
  const parsed = new URL(options.relayUrl);
  const relayHost = parsed.host.toLowerCase();
  const wsProto = parsed.protocol === 'http:' || parsed.protocol === 'ws:' ? 'ws:' : 'wss:';
  const connectUrl = `${wsProto}//${parsed.host}${CONNECT_PATH}`;
  const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;

  let state: RelayBridgeState = 'stopped';
  let socket: RelaySocketLike | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let retryAttempt = 0;
  let lastError: string | null = null;
  let supportsSurfaces = false;
  let needsRegister = false;
  let useLegacyAuth = false;
  const streams = new Map<number, InboundStream>();

  const setState = (next: RelayBridgeState, detail?: string | null): void => {
    if (state === next && detail === undefined) return;
    state = next;
    options.onStateChange?.(next, detail);
  };

  const stopPing = (): void => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  };

  const startPing = (ws: RelaySocketLike): void => {
    stopPing();
    if (pingIntervalMs <= 0) return;
    pingTimer = setInterval(() => {
      if (ws.readyState === 1) sendJson(ws, { type: 'ping' });
    }, pingIntervalMs);
  };

  const sendJson = (ws: RelaySocketLike, payload: Record<string, unknown>): void => {
    if (ws.readyState === 1) ws.send(JSON.stringify(payload));
  };

  const sendSurfacesOn = (ws: RelaySocketLike): void => {
    if (!supportsSurfaces || ws.readyState !== 1) return;
    sendJson(ws, { type: 'surfaces', v: 1, entries: options.oauth.listSurfaceEntries() });
  };

  const abortAllStreams = (): void => {
    for (const st of streams.values()) st.controller.abort();
    streams.clear();
  };

  const scheduleReconnect = (): void => {
    if (state === 'stopped') return;
    setState('reconnecting', lastError);
    const delay = Math.min(
      options.limits.WORK_RETRY_MAX_MS,
      options.limits.WORK_RETRY_BASE_MS * 2 ** Math.min(retryAttempt, 6), // number-ok: cap backoff exponent at 2^6
    );
    retryAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (state !== 'stopped') connectOnce();
    }, delay);
  };

  async function dispatchStream(ws: RelaySocketLike, st: InboundStream): Promise<void> {
    try {
      const body = st.chunks.length === 1 ? st.chunks[0]! : Buffer.concat(st.chunks);
      const resp = await options.handleRequest(
        { method: st.method, path: st.path, headers: st.headers, body },
        st.controller.signal,
      );
      if (st.controller.signal.aborted || ws.readyState !== 1) return;
      sendJson(ws, {
        type: 'response-head',
        id: st.id,
        status: resp.status,
        headers: resp.headers,
      });
      if (resp.body.byteLength > 0) {
        for (const piece of chunkBody(resp.body)) {
          if (st.controller.signal.aborted || ws.readyState !== 1) return;
          ws.send(encodeBodyFrame(st.id, piece));
        }
      }
      sendJson(ws, { type: 'end', id: st.id });
    } catch {
      if (!st.controller.signal.aborted && ws.readyState === 1) {
        sendJson(ws, { type: 'abort', id: st.id });
      }
    } finally {
      streams.delete(st.id);
    }
  }

  function connectOnce(): void {
    setState('connecting');
    supportsSurfaces = false;
    const ws = options.createSocket
      ? options.createSocket(connectUrl)
      : (new WebSocket(connectUrl) as unknown as RelaySocketLike);
    socket = ws;
    const handshakeAbort = new AbortController();

    ws.addEventListener('message', (rawEv) => {
      const data = (rawEv as { data?: unknown }).data;
      if (typeof data === 'string') {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(data) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = msg.type;
        if (type === 'challenge') {
          const nonce = typeof msg.nonce === 'string' ? msg.nonce : '';
          const powBits = typeof msg.pow === 'number' ? msg.pow : 0;
          const scheme: AuthScheme =
            !useLegacyAuth && (msg.auth === AUTH_BOUND || msg.auth === undefined)
              ? AUTH_BOUND
              : AUTH_LEGACY;
          const kind = needsRegister ? 'register' : 'hello';
          const sig = signInstallMessage(
            options.identity.privateKey,
            kind,
            nonce,
            options.identity.installId,
            relayHost,
            scheme,
          );
          const authField = scheme === AUTH_BOUND ? { auth: AUTH_BOUND } : {};
          if (kind === 'hello') {
            sendJson(ws, {
              type: 'hello',
              v: PROTOCOL_VERSION,
              installId: options.identity.installId,
              sig,
              ...authField,
            });
          } else {
            void (async () => {
              try {
                const pow =
                  scheme === AUTH_BOUND && powBits > 0
                    ? await solveRegistrationPow(
                        powBits,
                        nonce,
                        options.identity.installId,
                        relayHost,
                        handshakeAbort.signal,
                      )
                    : undefined;
                sendJson(ws, {
                  type: 'register',
                  v: PROTOCOL_VERSION,
                  installId: options.identity.installId,
                  publicKey: options.identity.publicKeySpki,
                  sig,
                  ...(pow !== undefined ? { pow } : {}),
                  ...authField,
                });
              } catch (err) {
                lastError = err instanceof Error ? err.message : String(err);
                ws.close();
              }
            })();
          }
          return;
        }
        if (type === 'ready') {
          retryAttempt = 0;
          lastError = null;
          needsRegister = false;
          const features = Array.isArray(msg.features) ? msg.features : [];
          supportsSurfaces = features.includes(RELAY_FEATURE_SURFACES);
          setState('ready');
          sendSurfacesOn(ws);
          startPing(ws);
          return;
        }
        if (type === 'error') {
          const code = typeof msg.code === 'string' ? msg.code : 'unknown';
          lastError = typeof msg.message === 'string' ? `${code}: ${msg.message}` : code;
          if (code === 'unregistered') needsRegister = true;
          if (code === 'bad_signature' && !useLegacyAuth) useLegacyAuth = true;
          return;
        }
        if (type === 'ping') {
          sendJson(ws, { type: 'pong' });
          return;
        }
        if (type === 'request') {
          const id = typeof msg.id === 'number' ? msg.id : 0;
          const method = typeof msg.method === 'string' ? msg.method : 'GET';
          const path = typeof msg.path === 'string' ? msg.path : '/';
          const headers = Array.isArray(msg.headers)
            ? (msg.headers as Array<[string, string]>)
            : [];
          if (id > 0) {
            streams.set(id, {
              id,
              method,
              path,
              headers,
              chunks: [],
              bytes: 0,
              controller: new AbortController(),
            });
          }
          return;
        }
        if (type === 'end') {
          const id = typeof msg.id === 'number' ? msg.id : 0;
          const st = streams.get(id);
          if (st) void dispatchStream(ws, st);
          return;
        }
        if (type === 'cancel') {
          const id = typeof msg.id === 'number' ? msg.id : 0;
          const st = streams.get(id);
          if (st) {
            st.controller.abort();
            streams.delete(id);
          }
        }
        return;
      }

      const bytes =
        data instanceof Uint8Array
          ? data
          : data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : null;
      if (!bytes) return;
      const frame = decodeBodyFrame(bytes);
      if (!frame) return;
      const st = streams.get(frame.id);
      if (!st) return;
      st.bytes += frame.payload.byteLength;
      if (st.bytes > options.limits.API_REQUEST_MAX_BYTES) {
        st.controller.abort();
        streams.delete(frame.id);
        sendJson(ws, { type: 'abort', id: frame.id });
        return;
      }
      st.chunks.push(frame.payload);
    });

    ws.addEventListener('close', () => {
      stopPing();
      handshakeAbort.abort();
      abortAllStreams();
      if (socket === ws) socket = null;
      scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      lastError = 'Relay WebSocket connection error';
    });
  }

  return {
    start() {
      if (state !== 'stopped') return;
      connectOnce();
    },
    stop() {
      setState('stopped');
      stopPing();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      abortAllStreams();
      if (socket) {
        const ws = socket;
        socket = null;
        ws.close(1000, 'shutdown');
      }
    },
    sendSurfaces() {
      if (socket) sendSurfacesOn(socket);
    },
    status() {
      return {
        state,
        install_id: options.identity.installId,
        relay_host: relayHost,
        active_streams: streams.size,
        last_error: lastError,
      };
    },
  };
}
