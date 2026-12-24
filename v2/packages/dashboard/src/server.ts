// Unified HTTP handler for @olympus/dashboard (Plan 10, 11.11, R18, R29, R39).
// Pure client of /v1/* via DashboardApiClient; never touches SQLite or holds raw data stores.

import {
  DashboardApiClient,
  DEFAULT_MAX_PROXY_BODY_BYTES,
  SESSION_COOKIE_NAME,
  type RequestAuthForward,
} from './client.ts';
import { DASHBOARD_APP_JS } from './client-script.ts';
import { DASHBOARD_SECURITY_HEADERS, renderLayout } from './html.ts';
import { renderAdvancedScreen } from './screens/advanced.ts';
import { renderApprovalScreen, renderExactTextScreen } from './screens/auxiliary.ts';
import { renderHomeScreen } from './screens/home.ts';
import {
  renderPrivacyAuditTab,
  renderPrivacyItemsTab,
  renderPrivacyPeopleTab,
  renderPrivacyRulesTab,
  type PrivacyItemRow,
  type PrivacySubTab,
  type RuleFilterKind,
} from './screens/privacy.ts';
import { renderSettingsScreen } from './screens/settings.ts';
import { renderSourcePickerScreen, renderSourcesScreen } from './screens/sources.ts';
import { renderUnlockScreen, sanitizeNextPath } from './screens/unlock.ts';
import type {
  ApiResult,
  DashboardHandlerOptions,
  DashboardHttpHandler,
  DashboardRequestContext,
  DashboardResponseSpec,
  DashboardTab,
  OwnerRule,
  PersonListEntry,
  RuleTargetInfo,
  UnlockStatusResponse,
} from './types.ts';

const AUDIT_PAGE_LIMIT = 100; // number-ok: bounded audit display list
const PICKER_PAGE_LIMIT = 100; // number-ok: bounded picker page size
const ITEMS_PAGE_LIMIT = 50; // number-ok: bounded privacy item browser page
const ITEM_RULES_PAGE_LIMIT = 50; // number-ok: bounded per-item privacy rule page size
const SOURCE_LIST_CACHE_TTL_MS = 60_000; // number-ok: 60s cache for source filter dropdown names
const BROAD_RULE_KINDS = [
  'source',
  'account',
  'conversation',
  'folder',
  'label',
  'tag',
  'notebook',
  'person',
] as const;

function htmlResponse(
  html: string,
  status = 200,
  extraHeaders?: Readonly<Record<string, string | readonly string[]>>,
): DashboardResponseSpec {
  return {
    status,
    html,
    headers: { ...DASHBOARD_SECURITY_HEADERS, ...extraHeaders },
  };
}

function redirectResponse(location: string, setCookie?: readonly string[]): DashboardResponseSpec {
  return {
    status: 302,
    headers: {
      ...DASHBOARD_SECURITY_HEADERS,
      Location: location,
      ...(setCookie && setCookie.length > 0 ? { 'Set-Cookie': setCookie } : {}),
    },
  };
}

function jsonProxyResponse<T>(res: ApiResult<T>): DashboardResponseSpec {
  const headers: Record<string, string | readonly string[]> = {
    'Cache-Control': 'no-store',
    ...(res.setCookie && res.setCookie.length > 0 ? { 'Set-Cookie': res.setCookie } : {}),
  };
  if (res.ok) {
    return { status: res.status, body: res.data ?? { ok: true }, headers };
  }
  return {
    status: res.status,
    body: {
      ok: false,
      error: {
        code: res.errorCode ?? 'internal_error',
        message: res.errorMessage ?? 'Request failed',
        ...(res.errorDetail ? { detail: res.errorDetail } : {}),
      },
    },
    headers,
  };
}

function requestHostname(req: DashboardRequestContext): string | undefined {
  const raw = req.headers.host?.trim();
  if (!raw) return undefined;
  try {
    return new URL(`http://${raw}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function authFrom(req: DashboardRequestContext): RequestAuthForward {
  return {
    sessionCookie: req.cookies[SESSION_COOKIE_NAME] ?? null,
    isHttps: req.headers['x-forwarded-proto'] === 'https',
  };
}

function hasCsrfHeader(req: DashboardRequestContext): boolean {
  return req.headers['x-olympus-dashboard'] === '1';
}

function parseOptionalInt(raw: string | null): number | undefined {
  if (raw === null || !/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function createDashboardHandler(options: DashboardHandlerOptions): DashboardHttpHandler {
  const client = new DashboardApiClient(options);
  const nowMs = options.nowMs ?? Date.now;
  let cachedSourceNames: { readonly at: number; readonly names: readonly string[] } | null = null;

  async function getCachedSourceNames(auth: RequestAuthForward): Promise<readonly string[]> {
    const now = nowMs();
    if (cachedSourceNames && now - cachedSourceNames.at < SOURCE_LIST_CACHE_TTL_MS) {
      return cachedSourceNames.names;
    }
    const st = await client.status(auth);
    const names = [...new Set((st.data?.sources ?? []).map((s) => s.source))].sort();
    if (st.ok && names.length > 0) {
      cachedSourceNames = { at: now, names };
    }
    return names;
  }

  async function requireUnlock(
    req: DashboardRequestContext,
    auth: RequestAuthForward,
  ): Promise<
    | {
        readonly unlocked: true;
        readonly status: UnlockStatusResponse;
        readonly setCookie?: readonly string[];
      }
    | { readonly unlocked: false; readonly response: DashboardResponseSpec }
  > {
    const res = await client.unlockStatus(auth);
    if (!res.ok || !res.data) {
      return {
        unlocked: false,
        response: htmlResponse(
          renderLayout({
            title: 'Unavailable',
            unlocked: false,
            bodyHtml: `<h1 class="ptitle">Olympus engine unavailable</h1><p class="pintro">Could not reach the local Olympus engine.</p>`,
          }),
          503,
        ),
      };
    }
    if (!res.data.unlocked) {
      const nextPath = sanitizeNextPath(
        req.path + (req.query.toString() ? `?${req.query.toString()}` : ''),
      );
      return {
        unlocked: false,
        response: htmlResponse(
          renderLayout({
            title: res.data.claimed ? 'Unlock' : 'Setup',
            unlocked: false,
            bodyHtml: renderUnlockScreen({
              unlock: res.data,
              nextPath,
              currentHost: requestHostname(req),
            }),
          }),
          200,
          res.setCookie && res.setCookie.length > 0 ? { 'Set-Cookie': res.setCookie } : undefined,
        ),
      };
    }
    return { unlocked: true, status: res.data, setCookie: res.setCookie };
  }

  async function fetchOwnerRulesPage(
    auth: RequestAuthForward,
    opts: {
      readonly targetKind?: OwnerRule['target_kind'];
      readonly excludeSourceOrigin?: string;
      readonly limit?: number;
      readonly cursor?: string;
    } = {},
  ): Promise<{
    readonly rules: readonly OwnerRule[];
    readonly targetInfo: Readonly<Record<string, RuleTargetInfo>>;
    readonly nextCursor: string | null;
  }> {
    const res = await client.manage(auth, {
      action: 'privacy',
      op: 'list_rules',
      limit: opts.limit ?? PICKER_PAGE_LIMIT,
      ...(opts.targetKind ? { target_kind: opts.targetKind } : {}),
      ...(opts.excludeSourceOrigin ? { exclude_source_origin: opts.excludeSourceOrigin } : {}),
      ...(opts.cursor ? { cursor: opts.cursor } : {}),
    });
    if (!res.ok || !res.data) return { rules: [], targetInfo: {}, nextCursor: null };
    const detail = res.data.detail as
      | { readonly target_info?: Readonly<Record<string, RuleTargetInfo>> }
      | undefined;
    return {
      rules: res.data.rules ?? [],
      targetInfo: detail?.target_info ?? {},
      nextCursor: typeof res.data.next_cursor === 'string' ? res.data.next_cursor : null,
    };
  }

  async function fetchOwnerRules(auth: RequestAuthForward): Promise<readonly OwnerRule[]> {
    const page = await fetchOwnerRulesPage(auth, { limit: PICKER_PAGE_LIMIT });
    return page.rules;
  }

  function renderAuthedPage(
    title: string,
    activeTab: DashboardTab | undefined,
    unlock: UnlockStatusResponse,
    bodyHtml: string,
    setCookie?: readonly string[],
    statusCode = 200,
  ): DashboardResponseSpec {
    return htmlResponse(
      renderLayout({
        title,
        activeTab,
        unlocked: unlock.unlocked,
        freshTouch: unlock.fresh_touch,
        bodyHtml,
      }),
      statusCode,
      setCookie && setCookie.length > 0 ? { 'Set-Cookie': setCookie } : undefined,
    );
  }

  return async (req: DashboardRequestContext): Promise<DashboardResponseSpec | null> => {
    // Only handle non-/v1/* paths; return null for unknown API routes.
    if (req.path.startsWith('/v1/')) return null;

    // Static browser script (strict CSP script-src 'self')
    if (req.method === 'GET' && req.path === '/dashboard/app.js') {
      return {
        status: 200,
        binary: {
          bytes: new TextEncoder().encode(DASHBOARD_APP_JS),
          contentType: 'application/javascript; charset=utf-8',
        },
        headers: {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      };
    }

    const auth = authFrom(req);

    // Browser JSON / binary proxy endpoints (CSRF header required)
    if (req.path.startsWith('/dashboard/api/')) {
      if (req.method !== 'POST')
        return {
          status: 405,
          body: { ok: false, error: { code: 'bad_request', message: 'POST required' } },
        };
      if (!hasCsrfHeader(req)) {
        return {
          status: 403,
          body: {
            ok: false,
            error: { code: 'forbidden', message: 'Missing dashboard CSRF header' },
          },
        };
      }

      if (req.path === '/dashboard/api/unlock/challenge') {
        const body = (await req.readJsonBody(DEFAULT_MAX_PROXY_BODY_BYTES)) as {
          purpose: 'register' | 'authenticate' | 'fresh_touch';
          origin: string;
          label?: string;
        };
        return jsonProxyResponse(await client.unlockChallenge(auth, body));
      }
      if (req.path === '/dashboard/api/unlock/verify-passkey') {
        const body = (await req.readJsonBody(DEFAULT_MAX_PROXY_BODY_BYTES)) as {
          challenge_id: string;
          response_json: string;
          label?: string;
        };
        return jsonProxyResponse(await client.unlockVerifyPasskey(auth, body));
      }
      if (req.path === '/dashboard/api/unlock/verify-phrase') {
        const body = (await req.readJsonBody(DEFAULT_MAX_PROXY_BODY_BYTES)) as {
          purpose: 'setup' | 'authenticate' | 'fresh_touch';
          phrase: string;
        };
        return jsonProxyResponse(await client.unlockVerifyPhrase(auth, body));
      }
      if (req.path === '/dashboard/api/unlock/revoke') {
        const body = (await req.readJsonBody(DEFAULT_MAX_PROXY_BODY_BYTES)) as { all?: boolean };
        return jsonProxyResponse(await client.unlockRevoke(auth, body?.all === true));
      }
      if (req.path === '/dashboard/api/manage') {
        const body = (await req.readJsonBody(DEFAULT_MAX_PROXY_BODY_BYTES)) as {
          operation?: Readonly<Record<string, unknown>>;
        };
        if (!body?.operation || typeof body.operation !== 'object') {
          return {
            status: 400,
            body: { ok: false, error: { code: 'bad_request', message: 'Missing operation' } },
          };
        }
        return jsonProxyResponse(await client.manage(auth, body.operation));
      }
      if (req.path === '/dashboard/api/sign-in/secret') {
        const body = (await req.readJsonBody(DEFAULT_MAX_PROXY_BODY_BYTES)) as
          | {
              kind: 'oauth_app';
              source: string;
              client_id: string;
              client_secret?: string;
            }
          | {
              kind: 'api_key';
              source: string;
              api_key: string;
              display_name?: string;
              account_id?: string;
            }
          | {
              kind: 'model_provider_key';
              provider: string;
              api_key: string;
            }
          | {
              kind: 'model_preference';
              local_first: boolean;
            };
        return jsonProxyResponse(await client.storeSignInSecret(auth, body));
      }

      if (req.path === '/dashboard/api/tokens/issue') {
        const body = (await req.readJsonBody(DEFAULT_MAX_PROXY_BODY_BYTES)) as {
          surface?: 'mcp' | 'openclaw' | 'relay';
          label?: string;
          is_secure_model_agent?: boolean;
        };
        const surface =
          body?.surface === 'mcp' || body?.surface === 'openclaw' || body?.surface === 'relay'
            ? body.surface
            : null;
        const label = typeof body?.label === 'string' ? body.label.trim() : '';
        if (!surface || !label) {
          return {
            status: 400,
            body: {
              ok: false,
              error: { code: 'bad_request', message: 'Valid surface and label are required' },
            },
          };
        }
        return jsonProxyResponse(
          await client.issueToken(auth, {
            surface,
            label,
            ...(body?.is_secure_model_agent === true ? { is_secure_model_agent: true } : {}),
          }),
        );
      }

      const tokenRevokeMatch = /^\/dashboard\/api\/tokens\/([^/]+)\/revoke$/.exec(req.path);
      if (tokenRevokeMatch) {
        const tokenId = decodeSegment(tokenRevokeMatch[1]!);
        if (!tokenId) {
          return {
            status: 400,
            body: { ok: false, error: { code: 'bad_request', message: 'Invalid token_id' } },
          };
        }
        return jsonProxyResponse(await client.revokeToken(auth, tokenId));
      }

      const approvalMatch = /^\/dashboard\/api\/approvals\/([^/]+)\/decide$/.exec(req.path);
      if (approvalMatch) {
        const approvalId = decodeSegment(approvalMatch[1]!);
        if (!approvalId)
          return {
            status: 400,
            body: { ok: false, error: { code: 'bad_request', message: 'Invalid approval_id' } },
          };
        const body = (await req.readJsonBody(DEFAULT_MAX_PROXY_BODY_BYTES)) as {
          decision?: 'approve' | 'deny';
        };
        const decision =
          body?.decision === 'approve' || body?.decision === 'deny' ? body.decision : null;
        if (!decision) {
          return {
            status: 400,
            body: {
              ok: false,
              error: { code: 'bad_request', message: 'decision must be approve or deny' },
            },
          };
        }
        return jsonProxyResponse(
          await client.decideApproval(auth, approvalId, decision, 'dashboard_touch'),
        );
      }

      const origMatch = /^\/dashboard\/api\/items\/([^/]+)\/original$/.exec(req.path);
      if (origMatch) {
        const itemId = decodeSegment(origMatch[1]!);
        if (!itemId)
          return {
            status: 400,
            body: { ok: false, error: { code: 'bad_request', message: 'Invalid item_id' } },
          };
        const exported = await client.exportOriginal(auth, itemId);
        if (!exported.ok || !exported.data) return jsonProxyResponse(exported);
        const asciiName = exported.data.filename
          .replace(/[^\x20-\x7e]/g, '_')
          .replace(/["\\]/g, '_');
        return {
          status: 200,
          binary: { bytes: exported.data.bytes, contentType: exported.data.contentType },
          headers: {
            'Cache-Control': 'no-store',
            'Content-Disposition': `attachment; filename="${asciiName || itemId}"`,
            'X-Olympus-Filename': encodeURIComponent(exported.data.filename),
            'X-Olympus-Sha256': exported.data.sha256,
          },
        };
      }

      return null;
    }

    if (req.method !== 'GET') return null;

    // Explicit unlock / setup / fresh-touch page
    if (req.path === '/unlock') {
      const st = await client.unlockStatus(auth);
      if (!st.ok || !st.data) {
        return htmlResponse(
          renderLayout({
            title: 'Unavailable',
            unlocked: false,
            bodyHtml: '<h1 class="ptitle">Engine unavailable</h1>',
          }),
          503,
        );
      }
      const nextPath = sanitizeNextPath(req.query.get('next'));
      const freshTouchMode = req.query.get('fresh') === '1';
      return htmlResponse(
        renderLayout({
          title: st.data.claimed ? (freshTouchMode ? 'Confirm touch' : 'Unlock') : 'Setup',
          unlocked: st.data.unlocked,
          freshTouch: st.data.fresh_touch,
          bodyHtml: renderUnlockScreen({
            unlock: st.data,
            nextPath,
            freshTouchMode,
            currentHost: requestHostname(req),
          }),
        }),
        200,
        st.setCookie && st.setCookie.length > 0 ? { 'Set-Cookie': st.setCookie } : undefined,
      );
    }

    // One-time dashboard link handling (`/?link=<token>`) — never unlocks a locked browser (Plan 11.11)
    if (req.path === '/' && req.query.get('link')) {
      const token = req.query.get('link')!;
      const redeemed = await client.unlockRedeemLink(auth, token);
      if (redeemed.ok && redeemed.data?.valid) {
        const target = sanitizeNextPath(redeemed.data.target_path);
        if (redeemed.data.unlocked) {
          const dest = redeemed.data.fresh_touch_required
            ? `/unlock?fresh=1&next=${encodeURIComponent(target)}`
            : target;
          return redirectResponse(dest, redeemed.setCookie);
        }
        const st = await client.unlockStatus(auth);
        if (st.ok && st.data) {
          return htmlResponse(
            renderLayout({
              title: st.data.claimed ? 'Unlock' : 'Setup',
              unlocked: false,
              bodyHtml: renderUnlockScreen({
                unlock: st.data,
                nextPath: target,
                linkNotice: 'Link verified. Unlock this browser to open the requested page.',
                currentHost: requestHostname(req),
              }),
            }),
          );
        }
      }
      // Invalid/expired link falls through to locked/home view cleanly without leaking details
    }

    // All remaining screens require an unlocked dashboard session
    const gate = await requireUnlock(req, auth);
    if (!gate.unlocked) return gate.response;

    // 1. Home
    if (req.path === '/') {
      const st = await client.status(auth);
      if (!st.ok || !st.data) {
        return renderAuthedPage(
          'Home',
          'home',
          gate.status,
          `<div class="panel err">Could not load status: ${st.errorMessage ?? 'error'}</div>`,
          gate.setCookie,
          502,
        );
      }
      return renderAuthedPage(
        'Home',
        'home',
        gate.status,
        renderHomeScreen(st.data),
        gate.setCookie,
      );
    }

    // 2. Sources
    if (req.path === '/sources') {
      const [st, rules] = await Promise.all([client.status(auth), fetchOwnerRules(auth)]);
      if (!st.ok || !st.data) {
        return renderAuthedPage(
          'Sources',
          'sources',
          gate.status,
          '<div class="panel err">Could not load sources.</div>',
          gate.setCookie,
          502,
        );
      }
      return renderAuthedPage(
        'Sources',
        'sources',
        gate.status,
        renderSourcesScreen({ status: st.data, rules, nowMs: nowMs() }),
        gate.setCookie,
      );
    }

    // 2b. Source Picker (/sources/:account_id/picker)
    const pickerMatch = /^\/sources\/([^/]+)\/picker$/.exec(req.path);
    if (pickerMatch) {
      const accountId = decodeSegment(pickerMatch[1]!);
      if (!accountId) return null;
      const parentFolderId = req.query.get('parent')?.trim() || null;
      const viewParam =
        req.query.get('view') === 'folders' || parentFolderId ? 'folders' : 'conversations';
      const cursor = req.query.get('cursor') ?? undefined;
      const [st, convRulesPage, folderRulesPage, convRes, treeRes] = await Promise.all([
        client.status(auth),
        fetchOwnerRulesPage(auth, { targetKind: 'conversation', limit: PICKER_PAGE_LIMIT }),
        fetchOwnerRulesPage(auth, { targetKind: 'folder', limit: PICKER_PAGE_LIMIT }),
        client.list(auth, {
          account_id: accountId,
          kind: 'conversations',
          limit: PICKER_PAGE_LIMIT,
          ...(viewParam === 'conversations' && cursor ? { cursor } : {}),
        }),
        client.folderTree(auth, accountId, parentFolderId),
      ]);
      const account = st.data?.sources.find((s) => s.account_id === accountId);
      if (!account) {
        return renderAuthedPage(
          'Source not found',
          'sources',
          gate.status,
          '<h1 class="ptitle">Source not found</h1><p><a class="btn sm" href="/sources">Back to Sources</a></p>',
          gate.setCookie,
          404,
        );
      }
      const emptyList = { kind: 'conversations' as const, total_matching: 0, next_cursor: null };
      const convs = convRes.ok && convRes.data?.status === 'done' ? convRes.data : emptyList;
      let folderTree = treeRes.ok ? treeRes.data : undefined;
      if (!folderTree) {
        // Fallback for mock engines without list_folder_tree.
        const foldRes = await client.list(auth, {
          account_id: accountId,
          kind: 'folders',
          limit: PICKER_PAGE_LIMIT,
        });
        const flat =
          foldRes.ok && foldRes.data?.status === 'done' ? (foldRes.data.folders ?? []) : [];
        folderTree = {
          account_id: accountId,
          hierarchical: false,
          current_folder: null,
          breadcrumbs: [],
          folders: flat.map((f) => ({
            folder_id: f.folder_id,
            external_id: f.folder_id,
            grouping_kind: f.grouping_kind,
            name: f.path || f.name,
            path: f.path,
            parent_folder_id: f.parent_folder_id,
            has_children: false,
            direct_item_count: f.item_count,
            subtree_item_count: f.item_count,
            sync_mode: f.sync_mode ?? null,
            effective_sync_mode: f.sync_mode ?? null,
            inherited_sync_mode: null,
            inherited_from_name: null,
            has_mixed_descendants: false,
          })),
          exceptions: [],
          total_children: flat.length,
          has_more: Boolean(
            foldRes.ok && foldRes.data?.status === 'done' && foldRes.data.next_cursor,
          ),
        };
      }
      const rules = [...convRulesPage.rules, ...folderRulesPage.rules];
      const sourceDisplayName = st.data?.available_connectors?.find(
        (c) => c.source_id === account.source,
      )?.display_name;
      return renderAuthedPage(
        `Picker — ${sourceDisplayName || account.display_name || account.source}`,
        'sources',
        gate.status,
        renderSourcePickerScreen({
          account,
          ...(sourceDisplayName ? { sourceDisplayName } : {}),
          conversations: convs,
          folderTree,
          rules,
          mode: viewParam,
          nowMs: nowMs(),
        }),
        gate.setCookie,
      );
    }

    // 3. Privacy (Rules | Your items | What AI apps received | People)
    if (req.path === '/privacy') {
      const rawTab = req.query.get('tab');
      const subTab: PrivacySubTab =
        rawTab === 'items' || rawTab === 'audit' || rawTab === 'people' ? rawTab : 'rules';

      if (subTab === 'audit') {
        const entries = options.readAuditEntries
          ? await options.readAuditEntries(AUDIT_PAGE_LIMIT)
          : [];
        return renderAuthedPage(
          'Privacy — Audit',
          'privacy',
          gate.status,
          renderPrivacyAuditTab(entries),
          gate.setCookie,
        );
      }
      if (subTab === 'people') {
        const [peopleRes, personRulesPage] = await Promise.all([
          client.manage(auth, {
            action: 'people',
            op: 'list',
            limit: PICKER_PAGE_LIMIT,
          }),
          fetchOwnerRulesPage(auth, { targetKind: 'person', limit: PICKER_PAGE_LIMIT }),
        ]);
        let people: readonly PersonListEntry[] = [];
        const rawPeople = (peopleRes.data?.detail as { readonly people?: unknown } | undefined)
          ?.people;
        if (peopleRes.ok && Array.isArray(rawPeople)) {
          people = rawPeople as readonly PersonListEntry[];
        } else {
          const fallback = await client.list(auth, {
            kind: 'count',
            group_by: 'person',
            limit: PICKER_PAGE_LIMIT,
          });
          if (fallback.ok && fallback.data?.status === 'done') {
            people = (fallback.data.counts ?? []).map((b) => ({
              person_id: b.key,
              display_name: b.label,
              is_owner: false,
              item_count: b.count,
              sources: [],
              identities: [],
            }));
          }
        }
        return renderAuthedPage(
          'Privacy — People',
          'privacy',
          gate.status,
          renderPrivacyPeopleTab({ people, rules: personRulesPage.rules }),
          gate.setCookie,
        );
      }
      if (subTab === 'items') {
        const activeQuery = (req.query.get('q') ?? '').trim();
        const activeSource = req.query.get('source') ?? '';
        const activeMediaKind = req.query.get('media_kind') ?? '';
        const activePerson = req.query.get('person') ?? '';
        const activePersonLabel = req.query.get('person_label') ?? '';
        const cursor = req.query.get('cursor') ?? undefined;

        const filter = {
          ...(activeSource ? { source: activeSource } : {}),
          ...(activeMediaKind ? { media_kind: activeMediaKind as 'text' } : {}),
          ...(activePerson ? { person: activePerson } : {}),
        };

        const [sources, convRulesPage] = await Promise.all([
          getCachedSourceNames(auth),
          fetchOwnerRulesPage(auth, { targetKind: 'conversation', limit: PICKER_PAGE_LIMIT }),
        ]);

        let items: PrivacyItemRow[] = [];
        let nextCursor: string | null = null;
        if (activeQuery) {
          const searchRes = await client.search(auth, {
            query: activeQuery,
            ...(Object.keys(filter).length > 0 ? { filter } : {}),
            limit: ITEMS_PAGE_LIMIT,
            ...(cursor ? { cursor } : {}),
          });
          if (searchRes.ok && searchRes.data?.status === 'done') {
            items = searchRes.data.hits.map((h) => ({
              item_id: h.item_id,
              title: h.title,
              conversation_id: h.conversation_id,
              conversation_title: h.conversation_title,
              sender_name: h.sender?.display_name ?? null,
              source: h.source,
              media_kind: h.media_kind,
              timestamp: h.authored_at ?? h.saved_at,
              secure: h.secure,
              ...(h.tier_source ? { tier_source: h.tier_source } : {}),
              snippet: h.snippet,
            }));
            nextCursor = searchRes.data.next_cursor ?? null;
          }
        } else {
          const listRes = await client.list(auth, {
            kind: 'items',
            sort: 'newest_authored',
            limit: ITEMS_PAGE_LIMIT,
            ...filter,
            ...(cursor ? { cursor } : {}),
          });
          if (listRes.ok && listRes.data?.status === 'done') {
            items = (listRes.data.items ?? []).map((it) => ({
              item_id: it.item_id,
              title: it.title,
              conversation_id: it.conversation_id,
              conversation_title: it.conversation_title,
              sender_name: it.sender?.display_name ?? null,
              source: it.source,
              media_kind: it.media_kind,
              timestamp: it.authored_at ?? it.saved_at,
              secure: it.secure,
              tier_source: it.tier_source,
              preview: it.preview,
            }));
            nextCursor = listRes.data.next_cursor ?? null;
          }
        }

        const itemRulesMap = new Map<string, OwnerRule>();
        const convRulesMap = new Map<string, OwnerRule>();
        for (const r of convRulesPage.rules) {
          if (r.target_kind === 'conversation') convRulesMap.set(r.target_id, r);
        }
        return renderAuthedPage(
          'Privacy — Your items',
          'privacy',
          gate.status,
          renderPrivacyItemsTab({
            items,
            itemRules: itemRulesMap,
            conversationRules: convRulesMap,
            nextCursor,
            sources,
            activeQuery,
            activeSource,
            activeMediaKind,
            ...(activePerson ? { activePerson } : {}),
            ...(activePersonLabel ? { activePersonLabel } : {}),
          }),
          gate.setCookie,
        );
      }

      // Default: Rules (fast — no full status scan; excludes migrated v1 machine locks from UI)
      const rawKind = req.query.get('kind');
      const activeFilter: RuleFilterKind =
        rawKind === 'sources' ||
        rawKind === 'chats_folders' ||
        rawKind === 'people' ||
        rawKind === 'items'
          ? rawKind
          : 'all';
      const itemCursor =
        activeFilter === 'items' ? (req.query.get('cursor') ?? undefined) : undefined;
      const [itemRulesPage, ...broadPages] = await Promise.all([
        fetchOwnerRulesPage(auth, {
          targetKind: 'item',
          excludeSourceOrigin: 'migrator',
          limit: ITEM_RULES_PAGE_LIMIT,
          ...(itemCursor ? { cursor: itemCursor } : {}),
        }),
        ...BROAD_RULE_KINDS.map((k) =>
          fetchOwnerRulesPage(auth, { targetKind: k, limit: PICKER_PAGE_LIMIT }),
        ),
      ]);
      const policy = options.getPolicySnapshot?.() ?? {
        secure_send_mode: 'ask_me_first',
        policy_prompt: '',
      };
      const broadRules: OwnerRule[] = [];
      const targetInfo: Record<string, RuleTargetInfo> = { ...itemRulesPage.targetInfo };
      for (const p of broadPages) {
        broadRules.push(...p.rules);
        Object.assign(targetInfo, p.targetInfo);
      }
      return renderAuthedPage(
        'Privacy — Rules',
        'privacy',
        gate.status,
        renderPrivacyRulesTab({
          policy,
          broadRules,
          itemRules: itemRulesPage.rules,
          migratedItemRuleCount: 0,
          targetInfo,
          activeFilter,
          nextItemCursor: itemRulesPage.nextCursor,
        }),
        gate.setCookie,
      );
    }

    // 4. Settings (minimal everyday settings — fast via /v1/health + /v1/tokens, zero heavy DB scans)
    if (req.path === '/settings') {
      const [h, tokRes] = await Promise.all([client.health(auth), client.listTokens(auth)]);
      return renderAuthedPage(
        'Settings',
        'settings',
        gate.status,
        renderSettingsScreen({
          engineVersion: h.ok && h.data ? h.data.engine_version : '2.0.0',
          unlock: gate.status,
          passkeys: gate.status.passkeys,
          tokens: tokRes.ok && tokRes.data ? tokRes.data.tokens : [],
        }),
        gate.setCookie,
      );
    }

    // 4b. Advanced (models, diagnostics, spend, limits, BYO OAuth, CLI ops)
    if (req.path === '/advanced') {
      const [st, doc] = await Promise.all([
        client.status(auth),
        client.manage(auth, { action: 'doctor' }),
      ]);
      if (!st.ok || !st.data) {
        return renderAuthedPage(
          'Advanced',
          'advanced',
          gate.status,
          '<div class="panel err">Could not load advanced details.</div>',
          gate.setCookie,
          502,
        );
      }
      return renderAuthedPage(
        'Advanced',
        'advanced',
        gate.status,
        renderAdvancedScreen({
          status: st.data,
          doctorChecks: doc.ok && doc.data?.checks ? doc.data.checks : [],
        }),
        gate.setCookie,
      );
    }

    // 5. Approval page (/approvals/:approval_id)
    const approvalPageMatch = /^\/approvals\/([^/]+)$/.exec(req.path);
    if (approvalPageMatch) {
      const approvalId = decodeSegment(approvalPageMatch[1]!);
      if (!approvalId) return null;
      const res = await client.getApproval(auth, approvalId);
      const approval = res.ok && res.data ? res.data.approval : null;
      return renderAuthedPage(
        'Approval',
        'home',
        gate.status,
        renderApprovalScreen({ approval, freshTouch: gate.status.fresh_touch, nowMs: nowMs() }),
        gate.setCookie,
        approval ? 200 : 404,
      );
    }

    // 6. Exact-text viewer (/items/:item_id/exact or /items/:item_id)
    const itemMatch = /^\/items\/([^/]+)(?:\/exact)?$/.exec(req.path);
    if (itemMatch) {
      const itemId = decodeSegment(itemMatch[1]!);
      if (!itemId) return null;
      const start = parseOptionalInt(req.query.get('start'));
      const end = parseOptionalInt(req.query.get('end'));
      const readRes =
        start !== undefined && end !== undefined && end >= start
          ? await client.read(auth, {
              span: { item_id: itemId, start_char: start, end_char: end, widen: 'section' },
            })
          : await client.read(auth, { item_ids: [itemId] });
      const result = readRes.ok && readRes.data?.status === 'done' ? readRes.data : null;
      const found = Boolean(result?.items && result.items.length > 0);
      return renderAuthedPage(
        found ? result!.items[0]!.title || 'Exact text' : 'Item not found',
        'privacy',
        gate.status,
        renderExactTextScreen({
          itemId,
          result,
          startChar: start,
          endChar: end,
          errorMessage: !readRes.ok ? readRes.errorMessage : undefined,
        }),
        gate.setCookie,
        found ? 200 : 404,
      );
    }

    return null;
  };
}
