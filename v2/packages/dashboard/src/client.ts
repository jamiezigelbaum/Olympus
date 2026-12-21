// Pure loopback /v1/* HTTP client for @olympus/dashboard.
// Attaches the server-side dashboard surface bearer token and forwards the browser's
// olympus_session cookie; never exposes the bearer token to browser scripts.

import type {
  ApiResult,
  ApprovalDecisionChannel,
  ApprovalRecord,
  BinaryExportResult,
  DashboardHandlerOptions,
  FolderTreeLevel,
  ListInput,
  ListResult,
  ManageOpPayload,
  ManageOutcomeData,
  ReadInput,
  ReadResult,
  RedeemOneTimeLinkResponse,
  SearchInput,
  SearchResult,
  StatusResponse,
  SurfaceTokenSummary,
  TurnFacts,
  UnlockChallengeResponse,
  UnlockSessionResponse,
  UnlockStatusResponse,
  VerbOutcome,
} from './types.ts';

const SESSION_COOKIE_NAME = 'olympus_session';
const DEFAULT_MAX_PROXY_BODY_BYTES = 131_072; // number-ok: 128 KiB JSON proxy cap

export { DEFAULT_MAX_PROXY_BODY_BYTES, SESSION_COOKIE_NAME };

export interface RequestAuthForward {
  readonly sessionCookie: string | null;
  readonly isHttps: boolean;
}

export function dashboardTurnFacts(): TurnFacts {
  return {
    session_id: 'dashboard:browser',
    session_kind: 'dashboard',
    sender_is_owner: true,
    supports_direct_send: false,
    approval_channel: 'approval_page',
  };
}

function readSetCookies(headers: Headers): readonly string[] {
  const anyHeaders = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === 'function') {
    return anyHeaders.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

export class DashboardApiClient {
  readonly #options: DashboardHandlerOptions;

  constructor(options: DashboardHandlerOptions) {
    this.#options = options;
  }

  async #callJson<T>(
    method: 'GET' | 'POST',
    path: string,
    auth: RequestAuthForward,
    body?: unknown,
  ): Promise<ApiResult<T>> {
    const token = await this.#options.getDashboardToken();
    const base = this.#options.getEngineUrl().replace(/\/+$/, '');
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    };
    if (auth.sessionCookie) {
      headers.Cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(auth.sessionCookie)}`;
    }
    if (auth.isHttps) {
      headers['X-Forwarded-Proto'] = 'https';
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const setCookie = readSetCookies(res.headers);
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      parsed = undefined;
    }
    if (res.ok) {
      return {
        ok: true,
        status: res.status,
        data: parsed as T,
        ...(setCookie.length > 0 ? { setCookie } : {}),
      };
    }
    const errRec =
      parsed && typeof parsed === 'object' && 'error' in parsed
        ? (
            parsed as {
              readonly error?: {
                readonly code?: string;
                readonly message?: string;
                readonly detail?: Readonly<Record<string, unknown>>;
              };
            }
          ).error
        : undefined;
    return {
      ok: false,
      status: res.status,
      errorCode: errRec?.code ?? 'internal_error',
      errorMessage: errRec?.message ?? `Engine request failed (${res.status})`,
      ...(errRec?.detail ? { errorDetail: errRec.detail } : {}),
      ...(setCookie.length > 0 ? { setCookie } : {}),
    };
  }

  unlockStatus(auth: RequestAuthForward): Promise<ApiResult<UnlockStatusResponse>> {
    return this.#callJson<UnlockStatusResponse>('GET', '/v1/unlock/status', auth);
  }

  unlockChallenge(
    auth: RequestAuthForward,
    input: {
      readonly purpose: 'register' | 'authenticate' | 'fresh_touch';
      readonly origin: string;
      readonly label?: string;
    },
  ): Promise<ApiResult<UnlockChallengeResponse>> {
    return this.#callJson<UnlockChallengeResponse>('POST', '/v1/unlock/challenge', auth, input);
  }

  unlockVerifyPasskey(
    auth: RequestAuthForward,
    input: {
      readonly challenge_id: string;
      readonly response_json: string;
      readonly label?: string;
    },
  ): Promise<ApiResult<UnlockSessionResponse>> {
    return this.#callJson<UnlockSessionResponse>('POST', '/v1/unlock/verify-passkey', auth, input);
  }

  unlockVerifyPhrase(
    auth: RequestAuthForward,
    input: { readonly purpose: 'setup' | 'authenticate' | 'fresh_touch'; readonly phrase: string },
  ): Promise<ApiResult<UnlockSessionResponse>> {
    return this.#callJson<UnlockSessionResponse>('POST', '/v1/unlock/verify-phrase', auth, input);
  }

  unlockRedeemLink(
    auth: RequestAuthForward,
    token: string,
  ): Promise<ApiResult<RedeemOneTimeLinkResponse>> {
    return this.#callJson<RedeemOneTimeLinkResponse>('POST', '/v1/unlock/redeem-link', auth, {
      token,
    });
  }

  unlockRevoke(
    auth: RequestAuthForward,
    all = false,
  ): Promise<ApiResult<{ readonly revoked: boolean }>> {
    return this.#callJson<{ readonly revoked: boolean }>('POST', '/v1/unlock/revoke', auth, {
      all,
    });
  }

  health(auth: RequestAuthForward): Promise<ApiResult<{ readonly engine_version: string }>> {
    return this.#callJson<{ readonly engine_version: string }>('GET', '/v1/health', auth);
  }

  listTokens(
    auth: RequestAuthForward,
  ): Promise<ApiResult<{ readonly tokens: readonly SurfaceTokenSummary[] }>> {
    return this.#callJson<{ readonly tokens: readonly SurfaceTokenSummary[] }>(
      'GET',
      '/v1/tokens',
      auth,
    );
  }

  issueToken(
    auth: RequestAuthForward,
    input: {
      readonly surface: 'mcp' | 'openclaw' | 'relay';
      readonly label: string;
      readonly is_secure_model_agent?: boolean;
    },
  ): Promise<ApiResult<{ readonly token: string; readonly record: SurfaceTokenSummary }>> {
    return this.#callJson<{ readonly token: string; readonly record: SurfaceTokenSummary }>(
      'POST',
      '/v1/tokens',
      auth,
      input,
    );
  }

  revokeToken(
    auth: RequestAuthForward,
    tokenId: string,
  ): Promise<ApiResult<{ readonly revoked: boolean; readonly token_id: string }>> {
    return this.#callJson<{ readonly revoked: boolean; readonly token_id: string }>(
      'POST',
      `/v1/tokens/${encodeURIComponent(tokenId)}/revoke`,
      auth,
      {},
    );
  }

  status(auth: RequestAuthForward): Promise<ApiResult<StatusResponse>> {
    return this.#callJson<StatusResponse>('GET', '/v1/status', auth);
  }

  manage(
    auth: RequestAuthForward,
    operation: ManageOpPayload,
  ): Promise<ApiResult<ManageOutcomeData>> {
    return this.#callJson<ManageOutcomeData>('POST', '/v1/manage', auth, {
      operation,
      turn: dashboardTurnFacts(),
    });
  }

  async folderTree(
    auth: RequestAuthForward,
    accountId: string,
    parentFolderId?: string | null,
    limit?: number,
  ): Promise<ApiResult<FolderTreeLevel>> {
    const res = await this.manage(auth, {
      action: 'setup',
      op: 'list_folder_tree',
      account_id: accountId,
      ...(parentFolderId ? { parent_folder_id: parentFolderId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        ...(res.errorCode ? { errorCode: res.errorCode } : {}),
        ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
        ...(res.errorDetail ? { errorDetail: res.errorDetail } : {}),
        ...(res.setCookie ? { setCookie: res.setCookie } : {}),
      };
    }
    const tree = (res.data?.detail as { readonly tree?: FolderTreeLevel } | undefined)?.tree;
    if (!tree) {
      return {
        ok: false,
        status: 502,
        errorCode: 'internal_error',
        errorMessage: 'Folder tree response was missing tree payload.',
      };
    }
    return {
      ok: true,
      status: res.status,
      data: tree,
      ...(res.setCookie ? { setCookie: res.setCookie } : {}),
    };
  }

  list(auth: RequestAuthForward, input: ListInput): Promise<ApiResult<VerbOutcome<ListResult>>> {
    return this.#callJson<VerbOutcome<ListResult>>('POST', '/v1/verbs/list', auth, {
      input,
      turn: dashboardTurnFacts(),
    });
  }

  read(auth: RequestAuthForward, input: ReadInput): Promise<ApiResult<VerbOutcome<ReadResult>>> {
    return this.#callJson<VerbOutcome<ReadResult>>('POST', '/v1/verbs/read', auth, {
      input,
      turn: dashboardTurnFacts(),
    });
  }

  search(
    auth: RequestAuthForward,
    input: SearchInput,
  ): Promise<ApiResult<VerbOutcome<SearchResult>>> {
    return this.#callJson<VerbOutcome<SearchResult>>('POST', '/v1/verbs/search', auth, {
      input,
      turn: dashboardTurnFacts(),
    });
  }

  listApprovals(
    auth: RequestAuthForward,
  ): Promise<ApiResult<{ readonly approvals: readonly ApprovalRecord[] }>> {
    return this.#callJson<{ readonly approvals: readonly ApprovalRecord[] }>(
      'GET',
      '/v1/approvals',
      auth,
    );
  }

  getApproval(
    auth: RequestAuthForward,
    approvalId: string,
  ): Promise<ApiResult<{ readonly approval: ApprovalRecord }>> {
    return this.#callJson<{ readonly approval: ApprovalRecord }>(
      'GET',
      `/v1/approvals/${encodeURIComponent(approvalId)}`,
      auth,
    );
  }

  decideApproval(
    auth: RequestAuthForward,
    approvalId: string,
    decision: 'approve' | 'deny',
    channel: ApprovalDecisionChannel = 'dashboard_touch',
  ): Promise<ApiResult<{ readonly approval: ApprovalRecord }>> {
    return this.#callJson<{ readonly approval: ApprovalRecord }>(
      'POST',
      `/v1/approvals/${encodeURIComponent(approvalId)}/decide`,
      auth,
      { decision, channel, turn: dashboardTurnFacts() },
    );
  }

  storeSignInSecret(
    auth: RequestAuthForward,
    input:
      | {
          readonly kind: 'oauth_app';
          readonly source: string;
          readonly client_id: string;
          readonly client_secret?: string;
        }
      | {
          readonly kind: 'api_key';
          readonly source: string;
          readonly api_key: string;
          readonly display_name?: string;
          readonly account_id?: string;
        }
      | {
          readonly kind: 'model_provider_key';
          readonly provider: string;
          readonly api_key: string;
        }
      | {
          readonly kind: 'model_preference';
          readonly local_first: boolean;
        },
  ): Promise<ApiResult<{ readonly ok: true }>> {
    return this.#callJson<{ readonly ok: true }>('POST', '/v1/sign-in/secret', auth, input);
  }

  async exportOriginal(
    auth: RequestAuthForward,
    itemId: string,
  ): Promise<ApiResult<BinaryExportResult>> {
    const token = await this.#options.getDashboardToken();
    const base = this.#options.getEngineUrl().replace(/\/+$/, '');
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    if (auth.sessionCookie) {
      headers.Cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(auth.sessionCookie)}`;
    }
    if (auth.isHttps) {
      headers['X-Forwarded-Proto'] = 'https';
    }
    const res = await fetch(`${base}/v1/items/${encodeURIComponent(itemId)}/original`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ turn: dashboardTurnFacts() }),
    });
    if (!res.ok) {
      let errCode = 'not_found';
      let errMsg = `Export failed (${res.status})`;
      try {
        const j = (await res.json()) as { error?: { code?: string; message?: string } };
        if (j?.error?.code) errCode = j.error.code;
        if (j?.error?.message) errMsg = j.error.message;
      } catch {
        // ignore parse failure
      }
      return { ok: false, status: res.status, errorCode: errCode, errorMessage: errMsg };
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const rawName = res.headers.get('x-olympus-filename');
    const filename = rawName ? decodeURIComponent(rawName) : `${itemId}.bin`;
    return {
      ok: true,
      status: 200,
      data: {
        bytes,
        contentType: res.headers.get('content-type') ?? 'application/octet-stream',
        filename,
        sha256: res.headers.get('x-olympus-sha256') ?? '',
        secure: res.headers.get('x-olympus-secure') === 'true',
      },
    };
  }
}
