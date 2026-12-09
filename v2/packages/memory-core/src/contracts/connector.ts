// Connector contract: SourceDescriptor, SourceHttpSpec, checkConnectorUrl, normalized item batch,
// connector context, typed HTTP errors, sign-in lifecycle, and spend reporting
// (Plan section 9, R23, R31, R34, R42, L0 Amendments 17, 18, 21).

import type { LimitName, Limits } from '../limits.ts';
import type {
  ConversationKind,
  GroupingKind,
  IdentityKind,
  IdentityNameSource,
  ItemStatus,
  MediaKind,
  MessageKind,
  OwnerRuleTargetKind,
} from '../types.ts';

export interface ApiKeyPlacement {
  readonly in: 'header' | 'query';
  readonly name: string;
  readonly prefix?: string;
}

export type SourceAuthSpec =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'api_key';
      readonly label: string;
      readonly placement: ApiKeyPlacement;
      readonly help_url?: string;
    }
  | {
      readonly kind: 'oauth2';
      readonly authUrl: string;
      readonly tokenUrl: string;
      readonly revocationUrl?: string;
      readonly scopes: readonly string[];
      readonly pkce: boolean;
      readonly clientAuth: 'none' | 'header' | 'body';
      readonly extraAuthParams?: Readonly<Record<string, string>>;
      readonly dcr?: boolean;
    }
  | { readonly kind: 'custom_session'; readonly label: string };

export interface SourceCapabilities {
  readonly folders: boolean;
  readonly conversations: boolean;
  readonly labels: boolean;
  readonly senders: boolean;
  readonly media: boolean;
  readonly children: boolean;
}

/** Freshness schedule referencing named limits from limits.ts (never raw numbers, freeze review B.6). */
export type SourceFreshnessSpec =
  | { readonly mode: 'interval'; readonly intervalLimit: LimitName }
  | {
      readonly mode: 'on_ask';
      readonly scheduledIntervalLimit?: LimitName;
    }
  | { readonly mode: 'push' };

export type SourceCostModel =
  | { readonly kind: 'free' }
  | {
      readonly kind: 'metered';
      readonly bucket: string;
      readonly estimated_microusd_per_item: number;
      readonly daily_cap_limit_name?: LimitName;
    };

export interface SourcePartDescriptor {
  readonly partId: string;
  readonly displayName: string;
  readonly recordKind: MediaKind;
  readonly freshness: SourceFreshnessSpec;
  readonly costModel: SourceCostModel;
}

/**
 * A source whose data reaches Olympus through a helper program Olympus ships (L0 Amendment 17).
 *
 * A name the engine's table does not have is refused when the registry is built, and so is a
 * `handover` that `checkLocalRelPath(handover, false)` refuses. Only a source built into Olympus
 * may declare `local`.
 */
export interface SourceLocalSpec {
  /** The helper's name in the engine's one table of helpers. */
  readonly helper: string;
  /**
   * The one folder, relative to the helper's folder, where the helper hands over records and
   * media files it has not yet given to Olympus. `remove` works only inside it.
   */
  readonly handover: string;
}

/**
 * The hosts a source's requests may go to (L0 Amendment 21). Each entry is an origin:
 * `https://api.example.com`, or `https://*.example.net` for every host under a name.
 * `https` only, with one exception: an address on this machine written out whole with its port
 * (`http://127.0.0.1:8123`, `http://[::1]:8123`) may be `http`. Numbers only, never the name
 * `localhost`, never a pattern. An address on this machine or on a private network matches no
 * pattern and has to be written out whole, which only a built-in source may do.
 */
export interface SourceHttpSpec {
  /** Requests to these are signed with the account's stored sign-in. */
  readonly signed: readonly string[];
  /** Requests to these are sent with no sign-in (media hosts, public pages). */
  readonly open?: readonly string[];
}

/**
 * Declarative source descriptor (L0 Amendment 21).
 * `http` is optional for every source: a descriptor with no `http` has declared no origin, and
 * every `ctx.http` call it makes is `item_bad`.
 */
export interface SourceDescriptor {
  readonly sourceId: string;
  readonly displayName: string;
  readonly logoSvg: string;
  readonly auth: SourceAuthSpec;
  readonly http?: SourceHttpSpec;
  readonly capabilities: SourceCapabilities;
  readonly ruleGroupings: readonly OwnerRuleTargetKind[];
  readonly parts: readonly SourcePartDescriptor[];
  readonly local?: SourceLocalSpec;
}

// --- Normalized item batch (R31, R42, L0 Amendment 7) ---

/**
 * Sentinel value for `NormalizedSenderFact.forwarded_from` when a source flags a message as
 * forwarded without giving who originally sent it (for example, a messaging source that
 * exposes only a forwarded flag). The sender remains the forwarder and the origin is never
 * guessed. The one shared message formatter prints "forwarded" for this value.
 */
export const FORWARDED_ORIGIN_UNKNOWN = '[unknown]' as const;

export interface NormalizedSenderIdentity {
  readonly kind: IdentityKind;
  readonly value_norm: string;
  readonly display_name?: string | null;
  readonly name_source: IdentityNameSource;
  readonly is_shared?: boolean;
  readonly link_reason?: string;
}

export interface NormalizedSenderFact {
  readonly identities: readonly NormalizedSenderIdentity[];
  readonly is_from_me: boolean;
  /**
   * Original author of a forwarded message when given by the source, or
   * `FORWARDED_ORIGIN_UNKNOWN` when the source reports only that the message was forwarded
   * without giving the origin (null/undefined when not forwarded). The sender (`identities` /
   * `is_from_me`) is the forwarder; the origin is never guessed. The one shared message
   * formatter prints "forwarded" for `FORWARDED_ORIGIN_UNKNOWN`.
   */
  readonly forwarded_from?: string | null;
  readonly quoted_author?: string | null;
}

export interface NormalizedConversation {
  readonly external_id: string;
  /**
   * Other ids the provider itself gives this same conversation (L0 Amendment 18): a chat with
   * two addresses, a group whose id changed. Stated by the provider, never guessed, never from
   * a name. A connector lists them on every record that carries them and keeps no memory of them.
   */
  readonly alias_external_ids?: readonly string[];
  readonly parent_external_id?: string | null;
  readonly kind: ConversationKind;
  readonly title: string;
  readonly last_item_at?: number | null;
  /** Group/chat member roster, including participants who have never sent a message (Plan 8). */
  readonly participants?: readonly NormalizedSenderIdentity[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface NormalizedFolder {
  readonly external_id: string;
  readonly grouping_kind: GroupingKind;
  readonly name: string;
  readonly parent_external_id?: string | null;
  readonly path?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface NormalizedAttachmentRef {
  readonly url?: string;
  /**
   * Honoured only for a source that declares `local` (L0 Amendment 17). It is relative to the
   * helper's folder, never absolute, passes `checkLocalRelPath`, lies inside the hand-over
   * (`localRelInside`), and names a regular file that is not a link; otherwise the item is
   * refused where the batch is taken, with an item error. A batch that arrives through
   * `/v1/ingest` carries no `local_path`.
   */
  readonly local_path?: string;
  readonly mime_type: string;
  readonly filename?: string;
  readonly size_bytes?: number;
}

export interface NormalizedItem {
  readonly part: string;
  readonly external_id: string;
  /**
   * Parts of an item only (attachments, embedded files) — never a reaction or an edit
   * (L0 Amendment 7). A reaction is not a child; it points at its target with a reply edge
   * (`reply_to_external_ids`), which may name a message not in the store.
   */
  readonly parent_external_id?: string | null;
  readonly conversation_external_id?: string | null;
  readonly folder_external_ids?: readonly string[];
  /**
   * Deterministic reply targets (including reactions pointing at their target message,
   * L0 Amendment 7). May name an `external_id` not in the store.
   */
  readonly reply_to_external_ids?: readonly string[];
  readonly media_kind: MediaKind;
  readonly message_kind?: MessageKind;
  readonly title?: string | null;
  readonly sender?: NormalizedSenderFact | null;
  readonly recipients?: readonly NormalizedSenderIdentity[];
  readonly canonical_url?: string | null;
  readonly body_text?: string | null;
  readonly authored_at?: number | null;
  readonly saved_at: number;
  readonly saved_at_estimated?: boolean;
  readonly status?: ItemStatus;
  readonly superseded_by_external_id?: string | null;
  readonly attachment_ref?: NormalizedAttachmentRef;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface NormalizedBatch {
  readonly conversations?: readonly NormalizedConversation[];
  readonly folders?: readonly NormalizedFolder[];
  readonly items: readonly NormalizedItem[];
  readonly cursor?: Readonly<Record<string, unknown>>;
  readonly done?: boolean;
}

// --- Connector HTTP with typed errors (R34) ---

export type ConnectorHttpOutcome =
  | 'ok'
  | 'auth_expired'
  | 'rate_limited'
  | 'transient'
  | 'item_bad';

export interface ConnectorHttpRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly signal?: AbortSignal;
}

export type ConnectorHttpResponse =
  | {
      readonly outcome: 'ok';
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
      readonly bodyText: string;
      readonly bodyBytes?: Uint8Array;
    }
  | { readonly outcome: 'auth_expired'; readonly status: number; readonly message: string }
  | {
      readonly outcome: 'rate_limited';
      readonly status: number;
      readonly retryAfterMs: number | null;
      readonly message: string;
    }
  | { readonly outcome: 'transient'; readonly status: number | null; readonly message: string }
  | { readonly outcome: 'item_bad'; readonly status: number; readonly message: string };

export interface ConnectorSpendInput {
  readonly bucket: string;
  readonly cost_microusd: number;
  readonly units: number;
}

/** Encrypted per-account state store exposed ONLY to `custom_session` connectors (freeze review B.4). */
export interface CustomSessionStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<boolean>;
  keys(): Promise<readonly string[]>;
}

// --- Connector local helper handle (L0 Amendment 17) ---

export type ConnectorLocalEntryKind = 'file' | 'dir' | 'other';

export interface ConnectorLocalEntry {
  /** One path segment, exactly as stored. */
  readonly name: string;
  readonly kind: ConnectorLocalEntryKind;
  /** Regular files only; null otherwise. */
  readonly size_bytes: number | null;
  readonly modified_ms: number | null;
}

export type ConnectorLocalFailure =
  /** Not there, not that kind, a path the folder does not hold, or an action the helper does not have. */
  | { readonly outcome: 'item_bad'; readonly message: string }
  /** Could not be read or run now. */
  | { readonly outcome: 'transient'; readonly message: string };

export type ConnectorLocalListResult =
  | { readonly outcome: 'ok'; readonly entries: readonly ConnectorLocalEntry[] }
  | ConnectorLocalFailure;

export type ConnectorLocalReadResult =
  | { readonly outcome: 'ok'; readonly bytes: Uint8Array; readonly modified_ms: number }
  | ConnectorLocalFailure;

export type ConnectorLocalRemoveResult =
  /** `removed` is false when no file was there: a repeat after a crash is not an error. */
  { readonly outcome: 'ok'; readonly removed: boolean } | ConnectorLocalFailure;

export type ConnectorHelperRunResult =
  | { readonly outcome: 'ok'; readonly exit_code: number | null; readonly output: string }
  | ConnectorLocalFailure;

/**
 * Local helper folder and action handle (L0 Amendment 17).
 *
 * - The engine makes one folder for each account of a source that declares `local`, inside its
 *   data folder, owner-only, and gives the helper that folder. It is the helper's folder: `local`
 *   reaches it and nothing else. A connector never learns the folder's path and never names a
 *   place outside it.
 * - What a helper may keep: its sign-in and what it needs for its own fetching, and what it has
 *   not yet handed over. Message text and media are in the helper's folder only inside the
 *   hand-over. Every file in the hand-over is complete when it can be listed (the helper writes
 *   it under a name starting with `.` and renames it in; `list` leaves out names starting with
 *   `.` inside the hand-over). Record files sort by name, in byte order, in the order they were
 *   written, also across a restart of the helper.
 * - Taking the hand-over: a connector reads whole files in name order, emits their records, and
 *   after that `emit` returns removes each media file those records named and then the record
 *   file. It keeps no position inside a file, and nothing may depend on reading a file again
 *   after its removal.
 * - `rel` is a relative path with `/` between segments. The empty string is the folder itself and
 *   is valid for `list` only. A leading `/`, a `..` or `.` segment, an empty segment, a backslash
 *   or a NUL makes the call `item_bad` before the disk is touched. One function decides this,
 *   `checkLocalRelPath`, and every implementation calls it.
 * - A target is used only when its real path lies inside the folder's real path, which is worked
 *   out once when the context is made. A link is listed as `other` and is never followed, by
 *   `list` or by `read`.
 * - `list` returns one directory's entries, sorted by name in byte order. It does not descend.
 * - `read` returns a whole regular file.
 * - `remove` unlinks one regular file inside the hand-over: `rel` must lie under the descriptor's
 *   `handover`, at least one segment deeper, decided by one function, `localRelInside`. Anywhere
 *   else in the helper's folder is `item_bad` and nothing is removed. A directory, a link or
 *   anything that is not a regular file is `item_bad`. No file there is `ok` with
 *   `removed: false`.
 * - `run` starts one of the helper's named actions. The engine's table holds, for each action,
 *   the program (shipped with Olympus and found at the engine's own install path, never looked up
 *   by name on the machine), its fixed arguments, and whether the call waits for the program to
 *   end (`exit_code` is its code) or returns once it has started (`exit_code` is null). A
 *   connector passes no argument and no environment. `output` is the program's standard output as
 *   text. A program that has neither ended nor written output for `HELPER_COMMAND_STALL_MS` is
 *   stopped and the call is `transient`.
 * - `http` is for the network. A `file:` address is `item_bad`.
 */
export interface ConnectorLocal {
  list(rel: string): Promise<ConnectorLocalListResult>;
  read(rel: string): Promise<ConnectorLocalReadResult>;
  remove(rel: string): Promise<ConnectorLocalRemoveResult>;
  run(action: string): Promise<ConnectorHelperRunResult>;
}

/**
 * Spine-supplied runtime context for connectors (freeze review B, L0 Amendment 21).
 * - `http` enforces declared origins (`SourceHttpSpec`) and sign-in attachment rules; see `http`.
 * - No credential getters/setters exist; declarative connectors never see a credential.
 * - A cursor is written only by `emit`, after the last write of the batch it came with has
 *   committed; every write of a batch can be repeated, so a batch written twice leaves the store
 *   as written once.
 */
export interface ConnectorContext {
  readonly accountId: string;
  readonly sourceId: string;
  readonly partId: string;
  readonly signal: AbortSignal;
  /**
   * The merged, frozen limits object (defaults, then `<data_dir>/limits.yaml`, then approved
   * raises) that the queue holds (L0 Amendment 8). A connector reads every tunable number from
   * here; a provider's own cap (the largest page the provider allows) is not a limit — it is a
   * named constant in the connector's own file with `// number-ok: <the provider's rule>` and a
   * line in its provider notes, and the page size used is the smaller of the two.
   */
  readonly limits: Limits;
  nowMs(): number;
  /**
   * Network HTTP client for connectors (L0 Amendment 21):
   * - A request goes only to a declared origin (`SourceDescriptor.http`). One to any other origin
   *   is answered `item_bad` before anything is sent, and the message names the host and never
   *   the path or the query.
   * - The stored sign-in is attached only for an origin in `signed` (refreshing once before
   *   reporting `auth_expired`). A header or query value the connector sets under the name the
   *   sign-in uses is refused the same way.
   * - No redirect is followed by itself. A redirect is returned to the connector as the response
   *   it is; following it is a new request through the same check.
   * - A `file:` address stays refused (Amendment 17), now because it is not `https`:
   *   `checkConnectorUrl` is the only check of an address on `ctx.http`.
   * - The request is sent to the address as parsed (the parsed address written out again), never
   *   to the text the connector gave. What was checked is what is asked.
   * - The sign-in addresses in `SourceAuthSpec` (`authUrl`, `tokenUrl`, `revocationUrl`) are the
   *   spine's own requests and are not in this list.
   * - One pure function decides origin and signing eligibility: `checkConnectorUrl`.
   */
  http(req: ConnectorHttpRequest): Promise<ConnectorHttpResponse>;
  getCursor(): Promise<Readonly<Record<string, unknown>>>;
  isKnownExternalId(externalId: string): Promise<boolean>;
  emit(batch: NormalizedBatch): Promise<{ readonly accepted: number }>;
  recordSpend(entry: ConnectorSpendInput): Promise<void>;
  /** Provided by the spine ONLY when `descriptor.auth.kind === 'custom_session'`; undefined otherwise. */
  readonly sessionStore?: CustomSessionStore;
  /** Provided by the spine ONLY when the descriptor declares `local`; undefined otherwise. */
  readonly local?: ConnectorLocal;
}

export interface CustomSessionContext extends ConnectorContext {
  readonly sessionStore: CustomSessionStore;
}

// --- Custom-session sign-in lifecycle (ONLY for `auth.kind === 'custom_session'`, freeze review B.4) ---

export type AuthBeginResult = {
  readonly kind: 'qr' | 'code' | 'instructions';
  readonly prompt: string;
  readonly data?: string;
  readonly sessionId: string;
};

export interface AuthCompleteInput {
  readonly code?: string;
  readonly sessionId?: string;
  readonly params?: Readonly<Record<string, string>>;
}

export interface AuthSessionState {
  readonly status: 'ok' | 'auth_expired' | 'needs_owner';
  readonly external_account_id?: string;
  readonly display_name?: string;
  readonly message?: string;
}

export interface CustomSessionAuth {
  begin(ctx: CustomSessionContext): Promise<AuthBeginResult>;
  complete(ctx: CustomSessionContext, input: AuthCompleteInput): Promise<AuthSessionState>;
  validate(ctx: CustomSessionContext): Promise<AuthSessionState>;
  revoke(ctx: CustomSessionContext): Promise<void>;
}

export interface ConnectorAccountIdentity {
  readonly external_account_id: string;
  readonly display_name: string;
}

export interface ConnectorSyncResult {
  readonly outcome: ConnectorHttpOutcome;
  readonly items_emitted: number;
  /**
   * Records the connector read and did not emit because the source had already withheld their
   * content (L0 Amendment 17). A count and nothing else.
   */
  readonly items_skipped?: number;
  readonly retry_after_ms?: number | null;
  readonly message?: string;
}

export interface Connector {
  readonly descriptor: SourceDescriptor;
  sync(ctx: ConnectorContext): Promise<ConnectorSyncResult>;
  /** Optional: reads the signed-in external account id and display name via signed `ctx.http`. */
  identify?(ctx: ConnectorContext): Promise<ConnectorAccountIdentity>;
  /** Present ONLY when `descriptor.auth.kind === 'custom_session'`. Declarative sources omit it. */
  readonly session?: CustomSessionAuth;
}

// --- Connector URL host check (L0 Amendment 21) ---

export type ConnectorUrlCheckResult =
  | { readonly ok: true; readonly signed: boolean }
  | { readonly ok: false; readonly reason: string };

type Ipv4Octets = readonly [number, number, number, number];
type Ipv6Groups = readonly [number, number, number, number, number, number, number, number];

type ParsedDeclaredOrigin =
  | {
      readonly kind: 'exact';
      readonly protocol: 'https:' | 'http:';
      readonly hostname: string;
      readonly port: string;
    }
  | {
      readonly kind: 'wildcard';
      readonly protocol: 'https:';
      readonly suffix: string;
      readonly port: string;
    };

const HTTPS_PREFIX = 'https://';
const HTTP_PREFIX = 'http://';

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true; // number-ok: RFC 3986 ASCII C0/DEL controls
  }
  return false;
}

function parseDottedIpv4(host: string): Ipv4Octets | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null; // number-ok: RFC 791 IPv4 octet count
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null; // number-ok: RFC 791 IPv4 octet max
    octets.push(n);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isLocalOrPrivateIpv4(octets: Ipv4Octets): boolean {
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true; // number-ok: RFC 1122/1918/6890 0/8, 10/8, 127/8
  if (a === 100 && b >= 64 && b <= 127) return true; // number-ok: RFC 6598 CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // number-ok: RFC 3927 link-local 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // number-ok: RFC 1918 private 172.16.0.0/12
  if (a === 192 && ((b === 0 && c === 0) || b === 168)) return true; // number-ok: RFC 6890/1918 192.0.0.0/24, 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // number-ok: RFC 2544 benchmark 198.18.0.0/15
  return a >= 224; // number-ok: RFC 5771 multicast/reserved 224.0.0.0/3
}

function parseIpv6(host: string): Ipv6Groups | null {
  let body = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const zoneIdx = body.indexOf('%');
  if (zoneIdx !== -1) body = body.slice(0, zoneIdx);
  if (!body.includes(':')) return null;
  if (body.includes('.')) {
    const lastColon = body.lastIndexOf(':');
    const tail = parseDottedIpv4(body.slice(lastColon + 1));
    if (!tail) return null;
    const [a, b, c, d] = tail;
    const hi = ((a << 8) | b).toString(16); // number-ok: RFC 4291 IPv6 embedded IPv4 shift/hex
    const lo = ((c << 8) | d).toString(16); // number-ok: RFC 4291 IPv6 embedded IPv4 shift/hex
    body = `${body.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = body.split('::');
  if (halves.length > 2) return null;
  const parseList = (seg: string): number[] | null => {
    if (seg.length === 0) return [];
    const out: number[] = [];
    for (const part of seg.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
      out.push(Number.parseInt(part, 16)); // number-ok: RFC 4291 IPv6 hex radix
    }
    return out;
  };
  let groups: number[];
  if (halves.length === 2) {
    const left = parseList(halves[0]!);
    const right = parseList(halves[1]!);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length); // number-ok: RFC 4291 IPv6 group count
    if (missing < 1) return null;
    groups = [...left, ...Array<number>(missing).fill(0), ...right];
  } else {
    const parsed = parseList(halves[0]!);
    if (!parsed || parsed.length !== 8) return null; // number-ok: RFC 4291 IPv6 group count
    groups = parsed;
  }
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  return [g0!, g1!, g2!, g3!, g4!, g5!, g6!, g7!];
}

function ipv4FromHextetPair(hi: number, lo: number): Ipv4Octets {
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]; // number-ok: RFC 4291 IPv6 octet extraction
}

function isLocalOrPrivateIpv6(groups: Ipv6Groups): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const zero0to4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (zero0to4 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true; // ::, ::1
  const isMapped = zero0to4 && g5 === 0xffff; // number-ok: RFC 4291 IPv4-mapped ::ffff:0:0/96
  const isTranslated = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0; // number-ok: RFC 2765 ::ffff:0:0:0/96
  if (isMapped || isTranslated || (zero0to4 && g5 === 0 && (g6 !== 0 || g7 > 1))) {
    return isLocalOrPrivateIpv4(ipv4FromHextetPair(g6, g7));
  }
  const isNat64 = g0 === 0x0064 && g1 === 0xff9b; // number-ok: RFC 6052/8215 NAT64 64:ff9b::/96
  if (isNat64) {
    if (g2 === 1) return true;
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0)
      return isLocalOrPrivateIpv4(ipv4FromHextetPair(g6, g7));
  }
  if (g0 === 0x2002) return isLocalOrPrivateIpv4(ipv4FromHextetPair(g1, g2)); // number-ok: RFC 3056 6to4 2002::/16
  if ((g0 & 0xfe00) === 0xfc00) return true; // number-ok: RFC 4193 ULA fc00::/7
  if ((g0 & 0xffc0) === 0xfe80) return true; // number-ok: RFC 4291 link-local fe80::/10
  if ((g0 & 0xffc0) === 0xfec0) return true; // number-ok: RFC 3879 site-local fec0::/10
  return (g0 & 0xff00) === 0xff00; // number-ok: RFC 4291 multicast ff00::/8
}

function classifyHost(hostname: string): {
  readonly isIpLiteral: boolean;
  readonly isLocalOrPrivate: boolean;
  readonly isNumericLoopback: boolean;
} {
  const bare = hostname.replace(/\.+$/, '');
  const ipv4 = parseDottedIpv4(bare);
  if (ipv4) {
    return {
      isIpLiteral: true,
      isLocalOrPrivate: isLocalOrPrivateIpv4(ipv4),
      isNumericLoopback: ipv4[0] === 127, // number-ok: RFC 1122 IPv4 loopback 127.0.0.0/8
    };
  }
  const ipv6 = parseIpv6(bare);
  if (ipv6) {
    const isLoopback = ipv6.slice(0, 7).every((g) => g === 0) && ipv6[7] === 1; // number-ok: RFC 4291 IPv6 ::1
    return {
      isIpLiteral: true,
      isLocalOrPrivate: isLocalOrPrivateIpv6(ipv6),
      isNumericLoopback: isLoopback,
    };
  }
  const isLocalName =
    bare === 'localhost' ||
    bare.endsWith('.localhost') ||
    bare === 'local' ||
    bare.endsWith('.local') ||
    bare === 'internal' ||
    bare.endsWith('.internal') ||
    !bare.includes('.');
  return { isIpLiteral: false, isLocalOrPrivate: isLocalName, isNumericLoopback: false };
}

function parseDeclaredOrigin(entry: string): ParsedDeclaredOrigin | null {
  if (
    typeof entry !== 'string' ||
    entry.length === 0 ||
    entry.trim() !== entry ||
    hasAsciiControlChar(entry)
  ) {
    return null;
  }
  const lower = entry.toLowerCase();
  const prefixLen = lower.startsWith(HTTPS_PREFIX)
    ? HTTPS_PREFIX.length
    : lower.startsWith(HTTP_PREFIX)
      ? HTTP_PREFIX.length
      : 0;
  if (prefixLen === 0) return null;
  const authority = entry.slice(prefixLen);
  if (authority.length === 0 || /[/?#@\\\s]/.test(authority)) return null;
  let parsed: URL;
  try {
    parsed = new URL(entry);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.pathname !== '/' ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    parsed.hostname.length === 0 ||
    parsed.hostname.endsWith('.')
  ) {
    return null;
  }
  if (parsed.protocol === 'http:') {
    if (parsed.hostname.includes('*') || !/:[0-9]+$/.test(authority)) return null;
    if (!classifyHost(parsed.hostname).isNumericLoopback) return null;
    return { kind: 'exact', protocol: 'http:', hostname: parsed.hostname, port: parsed.port };
  }
  if (parsed.hostname.includes('*')) {
    if (!parsed.hostname.startsWith('*.')) return null;
    const suffix = parsed.hostname.slice(2);
    if (
      !suffix ||
      suffix.includes('*') ||
      suffix.startsWith('.') ||
      suffix.endsWith('.') ||
      suffix.includes('..') ||
      !suffix.includes('.')
    ) {
      return null;
    }
    const cls = classifyHost(suffix);
    if (cls.isIpLiteral || cls.isLocalOrPrivate) return null;
    return { kind: 'wildcard', protocol: 'https:', suffix, port: parsed.port };
  }
  return { kind: 'exact', protocol: 'https:', hostname: parsed.hostname, port: parsed.port };
}

function matchesDeclaredOrigins(
  entries: readonly string[],
  protocol: 'https:' | 'http:',
  hostname: string,
  port: string,
  allowWildcard: boolean,
): boolean {
  for (const entry of entries) {
    const declared = parseDeclaredOrigin(entry);
    if (!declared || declared.protocol !== protocol || declared.port !== port) continue;
    if (declared.kind === 'exact') {
      if (declared.hostname === hostname) return true;
    } else if (
      allowWildcard &&
      hostname.length > declared.suffix.length + 1 &&
      hostname.endsWith(`.${declared.suffix}`)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Pure decision function for connector HTTP requests (L0 Amendment 21).
 * Parses `url` once, compares scheme, host, and port (never a text prefix), treats IP addresses
 * (IPv4, IPv6, with or without brackets, decimal or not) by value, allows only `https:` except
 * for numeric loopback addresses (`127.0.0.0/8`, `[::1]`) written out whole with an explicit port,
 * refuses everything when `spec` is omitted or empty, prevents local/private hosts from matching
 * wildcard patterns, and returns refusal reasons that name the host and never the path or query.
 */
export function checkConnectorUrl(
  spec: SourceHttpSpec | undefined,
  url: string,
): ConnectorUrlCheckResult {
  const fail = (reason: string): ConnectorUrlCheckResult => ({ ok: false, reason });
  if (typeof url !== 'string') return fail('invalid connector request URL');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return fail('invalid connector request URL');
  }
  const hostClass = classifyHost(parsed.hostname);
  const isHttpLoopback = parsed.protocol === 'http:' && hostClass.isNumericLoopback;
  if (parsed.protocol !== 'https:' && !isHttpLoopback) {
    const hostSuffix = parsed.hostname ? ` for host "${parsed.hostname}"` : '';
    return fail(`connector request scheme "${parsed.protocol}" is not allowed${hostSuffix}`);
  }
  if (hasAsciiControlChar(url)) {
    const hostSuffix = parsed.hostname ? ` for host "${parsed.hostname}"` : '';
    return fail(`connector request URL${hostSuffix} must not contain control characters`);
  }
  if (parsed.hostname.length === 0) return fail('connector request URL has no host');
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return fail(
      `connector request to host "${parsed.hostname}" must not include credentials in URL`,
    );
  }
  if (parsed.hostname.endsWith('.')) {
    return fail(`connector request host "${parsed.hostname}" is not in declared origins`);
  }

  const protocol = parsed.protocol as 'https:' | 'http:';
  const allowWildcard =
    protocol === 'https:' && !hostClass.isIpLiteral && !hostClass.isLocalOrPrivate;

  if (spec) {
    if (
      matchesDeclaredOrigins(spec.signed, protocol, parsed.hostname, parsed.port, allowWildcard)
    ) {
      return { ok: true, signed: true };
    }
    if (
      spec.open &&
      matchesDeclaredOrigins(spec.open, protocol, parsed.hostname, parsed.port, allowWildcard)
    ) {
      return { ok: true, signed: false };
    }
  }

  const hostWithPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  return fail(
    hostClass.isLocalOrPrivate
      ? `connector request host "${hostWithPort}" is a local or private address and is not declared`
      : `connector request host "${hostWithPort}" is not in declared origins`,
  );
}
