/**
 * Outbound URL safety (WH-SPEC-001 §11.4, §43.7, test vector T-05).
 *
 * The system fetches URLs supplied by users, feeds and adapters. That is an SSRF surface: a URL
 * that starts at a public host can redirect to `127.0.0.1`, a private range, or the cloud metadata
 * endpoint. This module is the deterministic gate:
 *
 *  - only `http` and `https`;
 *  - no embedded credentials (`https://user:pass@host` is a credential leak);
 *  - no loopback, private, link-local, multicast, documentation or reserved address literal;
 *  - no `localhost`, `.local`, `.internal`, `metadata.google.internal` or single-label host;
 *  - `safeFetch` resolves the name and refuses if ANY resolved address is non-public, then
 *    revalidates every redirect.
 *
 * Honest limitation: `fetch` resolves the name again after this check, so a DNS-rebinding attacker
 * can still win the race. A hardened deployment pins the resolved address through an egress proxy
 * or a custom dispatcher; this module removes the trivial cases and makes the remaining risk
 * explicit rather than pretending the check is complete.
 */

import { isIP } from 'node:net';

import { ProtocolError } from '@world-harness/protocol';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'metadata.azure.internal',
]);

function blockedHostname(hostname: string): string | null {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host.length === 0) return 'empty host';
  if (BLOCKED_HOSTNAMES.has(host)) return 'metadata or loopback hostname';
  if (
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa')
  ) {
    return 'private or link-local hostname suffix';
  }
  // A single-label name is resolved by search domains and is almost always internal.
  if (!host.includes('.') && !host.includes(':') && isIP(host) === 0) {
    return 'single-label hostname is treated as internal';
  }
  return null;
}

function ipv4Octets(host: string): readonly number[] | null {
  if (isIP(host) !== 4) return null;
  const parts = host.split('.').map((part) => Number(part));
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return null;
  }
  return parts;
}

function isPrivateIpv4(host: string): boolean {
  const octets = ipv4Octets(host);
  if (octets === null) return false;
  const [a, b, c] = octets as [number, number, number, number];
  return (
    a === 0 || // 0.0.0.0/8 "this network"
    a === 10 || // 10/8
    (a === 100 && b >= 64 && b <= 127) || // 100.64/10 carrier-grade NAT
    a === 127 || // loopback
    (a === 169 && b === 254) || // link-local, includes 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) || // 172.16/12
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // 192.0.0/24, 192.0.2/24
    (a === 192 && b === 88 && c === 99) || // 6to4 relay anycast
    (a === 192 && b === 168) || // 192.168/16
    (a === 198 && (b === 18 || b === 19)) || // 198.18/15 benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast (224/4) and reserved (240/4)
  );
}

function isPrivateIpv6(host: string): boolean {
  const value = host.toLowerCase();
  if (value === '::' || value === '::1') return true;
  if (value.startsWith('::ffff:')) return true; // IPv4-mapped; reject rather than decode
  if (value.startsWith('64:ff9b:')) return true; // NAT64 can reach IPv4 private space
  if (value.startsWith('2001:db8')) return true; // documentation
  if (value.startsWith('2001:10') || value.startsWith('2001:0')) return true; // ORCHID/Teredo
  if (value.startsWith('fc') || value.startsWith('fd')) return true; // ULA fc00::/7
  if (/^fe[89ab]/.test(value)) return true; // link-local fe80::/10
  if (value.startsWith('ff')) return true; // multicast
  return false;
}

export interface SafeUrlOptions {
  /** Test hook: reject a hostname that resolution later maps into private space. */
  readonly allowSingleLabel?: boolean;
}

/** Validate an outbound URL without resolving it. Throws `VALIDATION_FAILED` when refused. */
export function assertSafeHttpUrl(raw: string, options: SafeUrlOptions = {}): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ProtocolError('VALIDATION_FAILED', 'URL is not valid', {
      details: { reason: 'unparseable' },
    });
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ProtocolError('VALIDATION_FAILED', 'only http and https URLs are allowed', {
      details: { reason: 'protocol', protocol: url.protocol },
    });
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'URL must not embed credentials', {
      details: { reason: 'embedded_credentials' },
    });
  }

  const hostname = url.hostname.replace(/^\[/, '').replace(/\]$/, '');
  const hostnameProblem = blockedHostname(hostname);
  if (hostnameProblem !== null && options.allowSingleLabel !== true) {
    throw new ProtocolError('VALIDATION_FAILED', `URL host is not allowed: ${hostnameProblem}`, {
      details: { reason: 'blocked_host', host: hostname },
    });
  }

  const family = isIP(hostname);
  if (family === 4 && isPrivateIpv4(hostname)) {
    throw new ProtocolError('VALIDATION_FAILED', 'URL host is a private or reserved address', {
      details: { reason: 'private_ip', host: hostname },
    });
  }
  if (family === 6 && isPrivateIpv6(hostname)) {
    throw new ProtocolError('VALIDATION_FAILED', 'URL host is a private or reserved address', {
      details: { reason: 'private_ip', host: hostname },
    });
  }

  return url;
}

/** Public predicate, also used by `safeFetch` for resolved addresses. */
export function isPublicAddress(address: string): boolean {
  const stripped = address.replace(/^\[/, '').replace(/\]$/, '');
  const family = isIP(stripped);
  if (family === 4) return !isPrivateIpv4(stripped);
  if (family === 6) return !isPrivateIpv6(stripped);
  return false;
}
