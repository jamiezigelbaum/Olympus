// Connector URL host check (L0 Amendment 21), moved out of contracts/connector.ts unchanged.
// The one check of an address on ctx.http, for the real and the scripted context.

import type { SourceHttpSpec } from '../contracts/connector.ts';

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
