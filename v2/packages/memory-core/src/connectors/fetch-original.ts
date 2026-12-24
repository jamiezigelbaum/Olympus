// Source-agnostic original binary resolver for Gate-authorized item export.
// Handles local cached originals, connector.fetchOriginal(), and signed remote ItemOriginal URLs.

import { readFile, stat } from 'node:fs/promises';
import { accountOriginalPath } from '../account-files.ts';
import type {
  Connector,
  ConnectorFetchedOriginal,
  ConnectorOriginalTarget,
} from '../contracts/connector.ts';
import type { CredentialStore } from '../contracts/credential-store.ts';
import type { ItemOriginal, ScopedItem, Store } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import { createConnectorContext } from './context.ts';
import type { HelperTable } from './helpers.ts';
import { createConnectorHttpDetailed } from './http.ts';
import { resolveCredentialAccountId } from './oauth.ts';
import type { ConnectorRegistryView } from './registry.ts';
import type { SpendGuard } from './spend.ts';

export interface FetchOriginalDeps {
  readonly store: Store;
  readonly credentials: CredentialStore;
  readonly connectorRegistry: ConnectorRegistryView;
  readonly connectorsBySource: ReadonlyMap<string, Connector>;
  readonly limits: Limits;
  readonly dataDir?: string;
  readonly helpers?: HelperTable;
  readonly spendGuard?: SpendGuard;
  readonly nowMs?: () => number;
}

export interface FetchOriginalInput {
  readonly item: ScopedItem;
  readonly original: ItemOriginal | null;
  readonly parent_external_id: string | null;
  readonly signal?: AbortSignal;
}

function defaultFilename(item: ScopedItem, original: ItemOriginal | null): string {
  const raw = original?.filename?.trim() || item.title?.trim() || item.id;
  const cleaned = raw
    .replace(/[\\/\0\r\n]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return cleaned || item.id;
}

export type FetchOriginalResult =
  | { readonly kind: 'ok'; readonly fetched: ConnectorFetchedOriginal }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'transient' }
  | { readonly kind: 'auth_expired' };

export async function fetchOriginalForItemDetailed(
  deps: FetchOriginalDeps,
  input: FetchOriginalInput,
): Promise<FetchOriginalResult> {
  const { item, original, parent_external_id } = input;
  const maxBytes = deps.limits.EXTRACT_MAX_FILE_BYTES;

  // 1. Local original stored under <dataDir>/accounts/<account_id>/originals/<item_id>
  if (original?.kind === 'local' && deps.dataDir) {
    const filePath = accountOriginalPath(deps.dataDir, item.account_id, item.id);
    try {
      const info = await stat(filePath);
      if (info.isFile()) {
        if (info.size > maxBytes) return { kind: 'too_large' };
        const bytes = new Uint8Array(await readFile(filePath));
        return {
          kind: 'ok',
          fetched: {
            bytes,
            mime_type: original.mime_type || 'application/octet-stream',
            filename: defaultFilename(item, original),
          },
        };
      }
    } catch {
      // Fall through to connector/remote if local copy is absent.
    }
  }

  const account = await deps.store.getAccount(item.account_id);
  const descriptor = deps.connectorRegistry.find(item.source);
  const connector = deps.connectorsBySource.get(item.source);
  const signal = input.signal ?? new AbortController().signal;

  // 2. Connector-specific fetchOriginal (handles APIs needing custom headers/decoding/export)
  if (account && descriptor && connector?.fetchOriginal) {
    const baseCtx = createConnectorContext({
      store: deps.store,
      account,
      descriptor,
      credentialStore: deps.credentials,
      limits: deps.limits,
      signal,
      nowMs: deps.nowMs,
      spendGuard: deps.spendGuard,
      dataDir: deps.dataDir,
      helpers: deps.helpers,
    });
    let lastHttpFailure: { readonly outcome: string; readonly status: number | null } | null = null;
    const ctx = {
      ...baseCtx,
      http: async (req: Parameters<typeof baseCtx.http>[0]) => {
        const res = await baseCtx.http(req);
        if (res.outcome !== 'ok') {
          lastHttpFailure = { outcome: res.outcome, status: res.status };
        }
        return res;
      },
    };
    const target: ConnectorOriginalTarget = {
      external_id: item.external_id,
      parent_external_id,
      part: item.part,
      media_kind: item.media_kind,
      title: item.title,
      metadata_json: item.metadata_json,
      canonical_url: item.canonical_url,
    };
    const fetched = await connector.fetchOriginal(ctx, target);
    if (fetched) {
      if (fetched.bytes.byteLength > maxBytes) return { kind: 'too_large' };
      return {
        kind: 'ok',
        fetched: {
          bytes: fetched.bytes,
          mime_type: fetched.mime_type || 'application/octet-stream',
          filename: fetched.filename || defaultFilename(item, original),
        },
      };
    }
    const fail = lastHttpFailure as {
      readonly outcome: string;
      readonly status: number | null;
    } | null;
    if (fail) {
      if (fail.outcome === 'auth_expired') return { kind: 'auth_expired' };
      if (fail.outcome === 'rate_limited' || fail.outcome === 'transient') {
        return { kind: 'transient' };
      }
      if (fail.outcome === 'item_bad' && fail.status === 413) return { kind: 'too_large' };
    }
  }

  // 3. Generic signed remote GET from items.original
  if (original?.kind === 'remote' && descriptor) {
    if (original.size_bytes !== undefined && original.size_bytes > maxBytes) {
      return { kind: 'too_large' };
    }
    const http = createConnectorHttpDetailed({
      accountId: account ? resolveCredentialAccountId(account) : item.account_id,
      auth: descriptor.auth,
      httpSpec: descriptor.http,
      credentialStore: deps.credentials,
      limits: deps.limits,
      signal,
      nowMs: deps.nowMs ?? Date.now,
      maxBytes,
    });
    const { response } = await http({ method: 'GET', url: original.url });
    if (response.outcome === 'ok') {
      const bytes = response.bodyBytes ?? new Uint8Array(Buffer.from(response.bodyText, 'utf8'));
      if (bytes.byteLength > maxBytes) return { kind: 'too_large' };
      const headerMime = response.headers['content-type']?.split(';')[0]?.trim();
      return {
        kind: 'ok',
        fetched: {
          bytes,
          mime_type: original.mime_type || headerMime || 'application/octet-stream',
          filename: defaultFilename(item, original),
        },
      };
    }
    if (response.outcome === 'auth_expired') return { kind: 'auth_expired' };
    if (response.outcome === 'rate_limited' || response.outcome === 'transient') {
      return { kind: 'transient' };
    }
    if (response.outcome === 'item_bad' && response.status === 413) return { kind: 'too_large' };
  }

  return { kind: 'not_found' };
}

export async function fetchOriginalForItem(
  deps: FetchOriginalDeps,
  input: FetchOriginalInput,
): Promise<ConnectorFetchedOriginal | null> {
  const res = await fetchOriginalForItemDetailed(deps, input);
  return res.kind === 'ok' ? res.fetched : null;
}
