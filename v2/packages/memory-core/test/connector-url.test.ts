// L0 Amendment 21 unit tests: checkConnectorUrl, table-driven (split from
// connector-http.test.ts, no behaviour change). Runs green under both `bun test` and `node --test`.

import { describe, expect, test } from '../../../testkit.ts';
import { checkConnectorUrl, type SourceHttpSpec } from '../src/index.ts';

describe('Amendment 21 (2/2): checkConnectorUrl table-driven checks', () => {
  const defaultSpec: SourceHttpSpec = {
    signed: ['https://api.example.com', 'https://api-port.example.com:8443'],
    open: ['https://*.example.net', 'https://*.media.example.org:8443'],
  };

  interface UrlCase {
    readonly label: string;
    readonly spec?: SourceHttpSpec | undefined;
    readonly url: string;
    readonly expected:
      | { readonly ok: true; readonly signed: boolean }
      | { readonly ok: false; readonly hostInReason?: string };
  }

  const cases: readonly UrlCase[] = [
    // Declared exact and wildcard origins
    {
      label: 'declared signed exact origin',
      url: 'https://api.example.com/v1/items?cursor=abc',
      expected: { ok: true, signed: true },
    },
    {
      label: 'declared signed origin with explicit default port 443',
      url: 'https://api.example.com:443/v1/items',
      expected: { ok: true, signed: true },
    },
    {
      label: 'declared signed origin with explicit non-default port',
      url: 'https://api-port.example.com:8443/v1/items',
      expected: { ok: true, signed: true },
    },
    {
      label: 'declared open wildcard single-level subdomain',
      url: 'https://cdn.example.net/img/1.png',
      expected: { ok: true, signed: false },
    },
    {
      label: 'declared open wildcard multi-level subdomain',
      url: 'https://a.b.cdn.example.net/img/1.png',
      expected: { ok: true, signed: false },
    },
    {
      label: 'declared open wildcard with explicit port',
      url: 'https://img.media.example.org:8443/a.jpg',
      expected: { ok: true, signed: false },
    },

    // Same host on another port
    {
      label: 'same signed host on different port',
      url: 'https://api.example.com:8443/v1/secret?token=1',
      expected: { ok: false, hostInReason: 'api.example.com:8443' },
    },
    {
      label: 'same signed port-declared host on default port',
      url: 'https://api-port.example.com/v1/secret?token=1',
      expected: { ok: false, hostInReason: 'api-port.example.com' },
    },
    {
      label: 'same open wildcard host on different port',
      url: 'https://cdn.example.net:9443/media?k=v',
      expected: { ok: false, hostInReason: 'cdn.example.net:9443' },
    },

    // Another scheme (file:, http:, data:, blob:, ftp:)
    {
      label: 'http scheme for declared host name refused',
      url: 'http://api.example.com/v1/secret?token=1',
      expected: { ok: false, hostInReason: 'api.example.com' },
    },
    {
      label: 'file scheme (lowercase) refused as non-https',
      url: 'file:///etc/passwd?foo=bar',
      expected: { ok: false },
    },
    {
      label: 'file scheme (uppercase) refused as non-https',
      url: 'FILE:///tmp/unlink',
      expected: { ok: false },
    },
    {
      label: 'file scheme with host refused as non-https',
      url: 'file://localhost/etc/passwd',
      expected: { ok: false },
    },
    {
      label: 'ftp scheme refused',
      url: 'ftp://api.example.com/secret?token=1',
      expected: { ok: false, hostInReason: 'api.example.com' },
    },
    {
      label: 'data scheme refused',
      url: 'data:text/plain;base64,SGVsbG8=',
      expected: { ok: false },
    },
    {
      label: 'blob scheme refused',
      url: 'blob:https://api.example.com/550e8400-e29b-41d4-a716-446655440000',
      expected: { ok: false },
    },
    {
      label: 'http scheme for a name even if mistakenly written in spec',
      spec: { signed: ['http://api.example.com'] },
      url: 'http://api.example.com/v1/secret?token=1',
      expected: { ok: false, hostInReason: 'api.example.com' },
    },
    {
      label: 'http scheme for a name with explicit port even if written in spec',
      spec: { signed: ['http://api.example.com:8123'] },
      url: 'http://api.example.com:8123/v1/secret?token=1',
      expected: { ok: false, hostInReason: 'api.example.com' },
    },

    // Scheme with tab/newline inside it, control characters before it, and unparseable text
    {
      label: 'tab inside file: scheme refused (runtime parser drops tabs)',
      url: 'fi\tle:///etc/passwd',
      expected: { ok: false },
    },
    {
      label: 'newline inside file: scheme refused (runtime parser drops newlines)',
      url: 'fi\nle:///etc/passwd',
      expected: { ok: false },
    },
    {
      label: 'carriage return inside file: scheme refused',
      url: 'fi\rle:///etc/passwd',
      expected: { ok: false },
    },
    {
      label: 'tab inside https: scheme refused',
      url: 'ht\ttps://api.example.com/secret?token=1',
      expected: { ok: false, hostInReason: 'api.example.com' },
    },
    {
      label: 'newline inside https: scheme refused',
      url: 'ht\ntps://api.example.com/secret?token=1',
      expected: { ok: false, hostInReason: 'api.example.com' },
    },
    {
      label: 'NUL control character before file: scheme refused',
      url: '\x00file:///etc/passwd',
      expected: { ok: false },
    },
    {
      label: 'SOH control character before file: scheme refused',
      url: '\x01file:///etc/passwd',
      expected: { ok: false },
    },
    {
      label: 'US control character before file: scheme refused',
      url: '\x1ffile:///etc/passwd',
      expected: { ok: false },
    },
    {
      label: 'NUL control character before https: scheme refused',
      url: '\x00https://api.example.com/secret?token=1',
      expected: { ok: false, hostInReason: 'api.example.com' },
    },
    {
      label: 'SOH control character before https: scheme refused',
      url: '\x01https://api.example.com/secret?token=1',
      expected: { ok: false, hostInReason: 'api.example.com' },
    },
    {
      label: 'unparseable empty string refused',
      url: '',
      expected: { ok: false },
    },
    {
      label: 'unparseable plain text refused',
      url: 'not a url',
      expected: { ok: false },
    },
    {
      label: 'unparseable missing scheme refused',
      url: '://missing-scheme',
      expected: { ok: false },
    },
    {
      label: 'unparseable broken IPv6 literal refused',
      url: 'https://[invalid-ipv6/secret?token=1',
      expected: { ok: false },
    },
    {
      label: 'unparseable relative path refused',
      url: '/relative/path/secret?token=1',
      expected: { ok: false },
    },

    // Empty spec and no spec (everything refused)
    {
      label: 'empty spec ({ signed: [] }) refuses https origin',
      spec: { signed: [] },
      url: 'https://api.example.com/secret?token=1',
      expected: { ok: false, hostInReason: 'api.example.com' },
    },
    {
      label: 'empty spec ({ signed: [], open: [] }) refuses loopback http origin',
      spec: { signed: [], open: [] },
      url: 'http://127.0.0.1:8123/secret?token=1',
      expected: { ok: false, hostInReason: '127.0.0.1:8123' },
    },
    {
      label: 'no spec (undefined) refuses https origin',
      spec: undefined,
      url: 'https://api.example.com/secret?token=1',
      expected: { ok: false, hostInReason: 'api.example.com' },
    },
    {
      label: 'no spec (undefined) refuses loopback http origin',
      spec: undefined,
      url: 'http://127.0.0.1:8123/secret?token=1',
      expected: { ok: false, hostInReason: '127.0.0.1:8123' },
    },
    {
      label: 'no spec (undefined) refuses file: address',
      spec: undefined,
      url: 'file:///etc/passwd',
      expected: { ok: false },
    },

    // Wildcard boundary / suffix attacks
    {
      label: 'host ending with declared name without dot (evilexample.net vs *.example.net)',
      url: 'https://evilexample.net/steal?token=1',
      expected: { ok: false, hostInReason: 'evilexample.net' },
    },
    {
      label: 'bare apex against wildcard (example.net vs *.example.net)',
      url: 'https://example.net/steal?token=1',
      expected: { ok: false, hostInReason: 'example.net' },
    },
    {
      label: 'declared name as prefix of another host',
      url: 'https://api.example.com.evil.test/steal?token=1',
      expected: { ok: false, hostInReason: 'api.example.com.evil.test' },
    },

    // Declared name as path, query, or user part
    {
      label: 'declared name in user part (https://api.example.com@other.test/)',
      url: 'https://api.example.com@other.test/secret?token=1',
      expected: { ok: false, hostInReason: 'other.test' },
    },
    {
      label: 'user:pass on declared host refused',
      url: 'https://user:pass@api.example.com/secret?token=1',
      expected: { ok: false, hostInReason: 'api.example.com' },
    },
    {
      label: 'declared name in path',
      url: 'https://other.test/https://api.example.com/secret?token=1',
      expected: { ok: false, hostInReason: 'other.test' },
    },
    {
      label: 'declared name in query',
      url: 'https://other.test/redirect?url=https://api.example.com',
      expected: { ok: false, hostInReason: 'other.test' },
    },

    // Upper and lower case
    {
      label: 'uppercase scheme and host on declared exact origin',
      url: 'HTTPS://API.Example.COM/v1/items',
      expected: { ok: true, signed: true },
    },
    {
      label: 'mixed case on declared wildcard origin',
      url: 'https://CDN.Sub.Example.NET/a.png',
      expected: { ok: true, signed: false },
    },
    {
      label: 'uppercase declared origin in spec matches lowercase url',
      spec: { signed: ['HTTPS://API.EXAMPLE.COM'], open: ['https://*.EXAMPLE.NET'] },
      url: 'https://api.example.com/v1/items',
      expected: { ok: true, signed: true },
    },

    // Trailing dot
    {
      label: 'trailing dot on exact declared host refused',
      url: 'https://api.example.com./secret?token=1',
      expected: { ok: false, hostInReason: 'api.example.com.' },
    },
    {
      label: 'trailing dot on wildcard host refused',
      url: 'https://cdn.example.net./secret?token=1',
      expected: { ok: false, hostInReason: 'cdn.example.net.' },
    },
    {
      label: 'trailing dot on localhost refused even when localhost is declared',
      spec: { signed: ['https://localhost'] },
      url: 'https://localhost./secret?token=1',
      expected: { ok: false, hostInReason: 'localhost.' },
    },

    // Loopback, link-local, and private addresses in every spelling the URL parser accepts
    {
      label: 'IPv4 loopback dotted decimal',
      url: 'https://127.0.0.1/secret?token=1',
      expected: { ok: false, hostInReason: '127.0.0.1' },
    },
    {
      label: 'IPv4 loopback non-.1',
      url: 'https://127.255.255.254/secret?token=1',
      expected: { ok: false, hostInReason: '127.255.255.254' },
    },
    {
      label: 'IPv4 loopback short form 127.1',
      url: 'https://127.1/secret?token=1',
      expected: { ok: false, hostInReason: '127.0.0.1' },
    },
    {
      label: 'IPv4 loopback single integer 2130706433',
      url: 'https://2130706433/secret?token=1',
      expected: { ok: false, hostInReason: '127.0.0.1' },
    },
    {
      label: 'IPv4 loopback hex 0x7f000001',
      url: 'https://0x7f000001/secret?token=1',
      expected: { ok: false, hostInReason: '127.0.0.1' },
    },
    {
      label: 'IPv4 loopback octal 0177.0.0.1',
      url: 'https://0177.0.0.1/secret?token=1',
      expected: { ok: false, hostInReason: '127.0.0.1' },
    },
    {
      label: 'IPv4 loopback mixed hex/dec 0x7f.0.0.1',
      url: 'https://0x7f.0.0.1/secret?token=1',
      expected: { ok: false, hostInReason: '127.0.0.1' },
    },
    {
      label: 'IPv4 unspecified 0.0.0.0',
      url: 'https://0.0.0.0/secret?token=1',
      expected: { ok: false, hostInReason: '0.0.0.0' },
    },
    {
      label: 'IPv4 unspecified single zero 0',
      url: 'https://0/secret?token=1',
      expected: { ok: false, hostInReason: '0.0.0.0' },
    },
    {
      label: 'IPv4 link-local metadata 169.254.169.254',
      url: 'https://169.254.169.254/latest/meta-data/?k=v',
      expected: { ok: false, hostInReason: '169.254.169.254' },
    },
    {
      label: 'IPv4 link-local decimal 2852039166',
      url: 'https://2852039166/latest/meta-data/?k=v',
      expected: { ok: false, hostInReason: '169.254.169.254' },
    },
    {
      label: 'IPv4 link-local hex 0xa9fea9fe',
      url: 'https://0xa9fea9fe/latest/meta-data/?k=v',
      expected: { ok: false, hostInReason: '169.254.169.254' },
    },
    {
      label: 'IPv4 RFC1918 10.0.0.1',
      url: 'https://10.0.0.1/secret?token=1',
      expected: { ok: false, hostInReason: '10.0.0.1' },
    },
    {
      label: 'IPv4 RFC1918 10.1 short form',
      url: 'https://10.1/secret?token=1',
      expected: { ok: false, hostInReason: '10.0.0.1' },
    },
    {
      label: 'IPv4 RFC1918 172.16.0.1',
      url: 'https://172.16.0.1/secret?token=1',
      expected: { ok: false, hostInReason: '172.16.0.1' },
    },
    {
      label: 'IPv4 RFC1918 172.31.255.254',
      url: 'https://172.31.255.254/secret?token=1',
      expected: { ok: false, hostInReason: '172.31.255.254' },
    },
    {
      label: 'IPv4 RFC1918 192.168.1.1',
      url: 'https://192.168.1.1/secret?token=1',
      expected: { ok: false, hostInReason: '192.168.1.1' },
    },
    {
      label: 'IPv4 RFC1918 192.168.1.1 hex 0xc0a80101',
      url: 'https://0xc0a80101/secret?token=1',
      expected: { ok: false, hostInReason: '192.168.1.1' },
    },
    {
      label: 'IPv4 CGNAT 100.64.0.1',
      url: 'https://100.64.0.1/secret?token=1',
      expected: { ok: false, hostInReason: '100.64.0.1' },
    },
    {
      label: 'IPv6 loopback [::1]',
      url: 'https://[::1]/secret?token=1',
      expected: { ok: false, hostInReason: '[::1]' },
    },
    {
      label: 'IPv6 loopback expanded [0:0:0:0:0:0:0:1]',
      url: 'https://[0:0:0:0:0:0:0:1]/secret?token=1',
      expected: { ok: false, hostInReason: '[::1]' },
    },
    {
      label: 'IPv6 unspecified [::]',
      url: 'https://[::]/secret?token=1',
      expected: { ok: false, hostInReason: '[::]' },
    },
    {
      label: 'IPv6 link-local [fe80::1]',
      url: 'https://[fe80::1]/secret?token=1',
      expected: { ok: false, hostInReason: '[fe80::1]' },
    },
    {
      label: 'IPv6 ULA [fc00::1]',
      url: 'https://[fc00::1]/secret?token=1',
      expected: { ok: false, hostInReason: '[fc00::1]' },
    },
    {
      label: 'IPv6 ULA [fd12:3456::1]',
      url: 'https://[fd12:3456::1]/secret?token=1',
      expected: { ok: false, hostInReason: '[fd12:3456::1]' },
    },
    {
      label: 'IPv6 IPv4-mapped loopback [::ffff:127.0.0.1]',
      url: 'https://[::ffff:127.0.0.1]/secret?token=1',
      expected: { ok: false, hostInReason: '[::ffff:7f00:1]' },
    },
    {
      label: 'IPv6 IPv4-mapped loopback hex [::ffff:7f00:1]',
      url: 'https://[::ffff:7f00:1]/secret?token=1',
      expected: { ok: false, hostInReason: '[::ffff:7f00:1]' },
    },
    {
      label: 'IPv6 IPv4-mapped metadata [::ffff:169.254.169.254]',
      url: 'https://[::ffff:169.254.169.254]/secret?token=1',
      expected: { ok: false, hostInReason: '[::ffff:a9fe:a9fe]' },
    },
    {
      label: 'IPv6 IPv4-mapped private [::ffff:192.168.1.1]',
      url: 'https://[::ffff:192.168.1.1]/secret?token=1',
      expected: { ok: false, hostInReason: '[::ffff:c0a8:101]' },
    },
    {
      label: 'IPv6 NAT64 loopback [64:ff9b::127.0.0.1]',
      url: 'https://[64:ff9b::127.0.0.1]/secret?token=1',
      expected: { ok: false, hostInReason: '[64:ff9b::7f00:1]' },
    },
    {
      label: 'IPv6 6to4 private [2002:a9fe:a9fe::1]',
      url: 'https://[2002:a9fe:a9fe::1]/secret?token=1',
      expected: { ok: false, hostInReason: '[2002:a9fe:a9fe::1]' },
    },
    {
      label: 'localhost hostname',
      url: 'https://localhost/secret?token=1',
      expected: { ok: false, hostInReason: 'localhost' },
    },
    {
      label: 'subdomain of localhost against wildcard *.localhost refused',
      spec: { signed: ['https://*.localhost'] },
      url: 'https://app.localhost/secret?token=1',
      expected: { ok: false, hostInReason: 'app.localhost' },
    },
    {
      label: 'mDNS .local hostname against wildcard *.local refused',
      spec: { signed: ['https://*.local'] },
      url: 'https://nas.local/secret?token=1',
      expected: { ok: false, hostInReason: 'nas.local' },
    },
    {
      label: 'private IP against wildcard *.168.1.1 refused',
      spec: { signed: ['https://*.168.1.1'] },
      url: 'https://192.168.1.1/secret?token=1',
      expected: { ok: false, hostInReason: '192.168.1.1' },
    },

    // Local/private addresses and names written out whole ARE allowed by exact match
    {
      label: 'loopback IPv4 written out whole matches exact origin',
      spec: { signed: ['https://127.0.0.1:8443'] },
      url: 'https://127.0.0.1:8443/v1/local',
      expected: { ok: true, signed: true },
    },
    {
      label: 'loopback IPv6 written out whole matches exact origin',
      spec: { signed: ['https://[::1]:8443'] },
      url: 'https://[0:0:0:0:0:0:0:1]:8443/v1/local',
      expected: { ok: true, signed: true },
    },
    {
      label: 'localhost written out whole matches exact origin',
      spec: { signed: ['https://localhost:8443'] },
      url: 'https://LOCALHOST:8443/v1/local',
      expected: { ok: true, signed: true },
    },
    {
      label: 'private IPv4 written out whole in open matches unsigned',
      spec: { signed: [], open: ['https://192.168.1.50'] },
      url: 'https://192.168.1.50/media/1.jpg',
      expected: { ok: true, signed: false },
    },
    {
      label: 'mDNS .local name written out whole matches exact origin',
      spec: { signed: ['https://nas.local'] },
      url: 'https://nas.local/api/files',
      expected: { ok: true, signed: true },
    },

    // Loopback http: exception — numeric loopback written out whole with explicit port only
    {
      label: 'http loopback IPv4 with port declared in open is allowed unsigned',
      spec: { signed: [], open: ['http://127.0.0.1:8123'] },
      url: 'http://127.0.0.1:8123/v1/items',
      expected: { ok: true, signed: false },
    },
    {
      label: 'http loopback IPv4 with port declared in signed is allowed signed',
      spec: { signed: ['http://127.0.0.1:8123'] },
      url: 'http://127.0.0.1:8123/v1/items',
      expected: { ok: true, signed: true },
    },
    {
      label: 'http loopback 127.0.0.0/8 (127.0.0.2) with port declared in open is allowed unsigned',
      spec: { signed: [], open: ['http://127.0.0.2:8123'] },
      url: 'http://127.0.0.2:8123/v1/items',
      expected: { ok: true, signed: false },
    },
    {
      label: 'http loopback IPv6 [::1] with port declared in open is allowed unsigned',
      spec: { signed: [], open: ['http://[::1]:8123'] },
      url: 'http://[::1]:8123/v1/items',
      expected: { ok: true, signed: false },
    },
    {
      label: 'http loopback IPv6 [::1] with port declared in signed is allowed signed',
      spec: { signed: ['http://[::1]:8123'] },
      url: 'http://[::1]:8123/v1/items',
      expected: { ok: true, signed: true },
    },
    {
      label: 'http loopback IPv6 expanded spelling matches declared http://[::1]:8123',
      spec: { signed: [], open: ['http://[::1]:8123'] },
      url: 'http://[0:0:0:0:0:0:0:1]:8123/v1/items',
      expected: { ok: true, signed: false },
    },
    {
      label: 'http loopback IPv4 on another port is refused',
      spec: { signed: ['http://127.0.0.1:8123'] },
      url: 'http://127.0.0.1:8124/secret?token=1',
      expected: { ok: false, hostInReason: '127.0.0.1:8124' },
    },
    {
      label: 'http loopback IPv4 with default port against :8123 is refused',
      spec: { signed: ['http://127.0.0.1:8123'] },
      url: 'http://127.0.0.1/secret?token=1',
      expected: { ok: false, hostInReason: '127.0.0.1' },
    },
    {
      label: 'http loopback IPv6 on another port is refused',
      spec: { signed: ['http://[::1]:8123'] },
      url: 'http://[::1]:9000/secret?token=1',
      expected: { ok: false, hostInReason: '[::1]:9000' },
    },
    {
      label: 'http loopback IPv6 with default port against :8123 is refused',
      spec: { signed: ['http://[::1]:8123'] },
      url: 'http://[::1]/secret?token=1',
      expected: { ok: false, hostInReason: '[::1]' },
    },
    {
      label: 'http loopback IPv4 declared without port is refused',
      spec: { signed: ['http://127.0.0.1'] },
      url: 'http://127.0.0.1/secret?token=1',
      expected: { ok: false, hostInReason: '127.0.0.1' },
    },
    {
      label: 'http loopback IPv6 declared without port is refused',
      spec: { signed: ['http://[::1]'] },
      url: 'http://[::1]/secret?token=1',
      expected: { ok: false, hostInReason: '[::1]' },
    },
    {
      label: 'http to name localhost with port is refused even when declared',
      spec: { signed: ['http://localhost:8123'] },
      url: 'http://localhost:8123/secret?token=1',
      expected: { ok: false, hostInReason: 'localhost' },
    },
    {
      label: 'http wildcard pattern on loopback is refused',
      spec: { signed: ['http://*.127.0.0.1:8123'] },
      url: 'http://127.0.0.1:8123/secret?token=1',
      expected: { ok: false, hostInReason: '127.0.0.1:8123' },
    },
    {
      label: 'http wildcard pattern on name is refused',
      spec: { signed: ['http://*.example.net:8123'] },
      url: 'http://cdn.example.net:8123/secret?token=1',
      expected: { ok: false, hostInReason: 'cdn.example.net' },
    },
    {
      label: 'http to private RFC1918 IP with port is refused even when declared',
      spec: { signed: ['http://192.168.1.50:8123'] },
      url: 'http://192.168.1.50:8123/secret?token=1',
      expected: { ok: false, hostInReason: '192.168.1.50' },
    },
    {
      label: 'http to unspecified 0.0.0.0 with port is refused even when declared',
      spec: { signed: ['http://0.0.0.0:8123'] },
      url: 'http://0.0.0.0:8123/secret?token=1',
      expected: { ok: false, hostInReason: '0.0.0.0' },
    },
    {
      label: 'http to IPv4-mapped IPv6 loopback with port is refused even when declared',
      spec: { signed: ['http://[::ffff:127.0.0.1]:8123'] },
      url: 'http://[::ffff:127.0.0.1]:8123/secret?token=1',
      expected: { ok: false, hostInReason: '[::ffff:7f00:1]' },
    },
    {
      label: 'https request does not match http loopback declaration',
      spec: { signed: ['http://127.0.0.1:8123'] },
      url: 'https://127.0.0.1:8123/secret?token=1',
      expected: { ok: false, hostInReason: '127.0.0.1:8123' },
    },
    {
      label: 'http request does not match https loopback declaration',
      spec: { signed: ['https://127.0.0.1:8123'] },
      url: 'http://127.0.0.1:8123/secret?token=1',
      expected: { ok: false, hostInReason: '127.0.0.1:8123' },
    },
  ];

  for (const c of cases) {
    test(c.label, () => {
      const spec = 'spec' in c ? c.spec : defaultSpec;
      const res = checkConnectorUrl(spec, c.url);
      if (c.expected.ok) {
        expect(res).toEqual({ ok: true, signed: c.expected.signed });
      } else {
        expect(res.ok).toBe(false);
        if (!res.ok) {
          if (c.expected.hostInReason) {
            expect(res.reason).toContain(c.expected.hostInReason);
          }
          expect(res.reason).not.toContain('/secret');
          expect(res.reason).not.toContain('token=1');
          expect(res.reason).not.toContain('/steal');
          expect(res.reason).not.toContain('/latest/meta-data');
          expect(res.reason).not.toContain('/etc/passwd');
          expect(res.reason).not.toContain('?url=');
        }
      }
    });
  }
});
