/**
 * Fetch with SSRF checks on the initial URL, the resolved address and every redirect (T-05).
 *
 * `fetch`'s built-in redirect following is deliberately disabled (`redirect: 'manual'`) because a
 * redirect target is a second URL supplied by the remote server. Following it without re-checking
 * is exactly the hole T-05 describes.
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import type { LookupFunction } from 'node:net';

import { Agent, fetch as undiciFetch } from 'undici';

import { ProtocolError } from '@world-harness/protocol';

import { assertSafeHttpUrl, isPublicAddress } from './url-safety.js';

export interface ResolvedAddress {
  readonly address: string;
  readonly family: number;
}

export type LookupAll = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export interface SafeFetchOptions {
  /** Injected in tests; defaults to `dns.promises.lookup(host, { all: true })`. */
  readonly lookup?: LookupAll;
  /** Injected in tests; defaults to the same Undici implementation as the pinned dispatcher. */
  readonly fetchImpl?: typeof fetch;
  readonly maxRedirects?: number;
}

async function defaultLookup(hostname: string): Promise<readonly ResolvedAddress[]> {
  const records = await dnsLookup(hostname, { all: true });
  return records.map((record) => ({ address: record.address, family: record.family }));
}

/**
 * The network connector may only use addresses already checked by
 * `assertResolvesPublic`. It never calls the system resolver: a second DNS
 * answer is precisely the rebinding window this module must close (§11.4).
 * Entries are bounded; replacing one public answer set with another public
 * answer set cannot widen access to private space.
 */
const PINNED_HOST_LIMIT = 1024;
const pinnedHosts = new Map<string, readonly ResolvedAddress[]>();

function pinAddresses(hostname: string, records: readonly ResolvedAddress[]): void {
  const key = hostname.toLowerCase().replace(/\.$/, '');
  pinnedHosts.delete(key);
  pinnedHosts.set(key, records);
  if (pinnedHosts.size > PINNED_HOST_LIMIT) {
    const oldest = pinnedHosts.keys().next().value;
    if (oldest !== undefined) pinnedHosts.delete(oldest);
  }
}

const pinnedLookup: LookupFunction = (hostname, options, callback) => {
  const records = pinnedHosts.get(hostname.toLowerCase().replace(/\.$/, ''));
  if (records === undefined || records.length === 0) {
    const error = new Error('refused an unpinned DNS lookup') as NodeJS.ErrnoException;
    error.code = 'EAI_AGAIN';
    callback(
      error,
      options.all === true ? [] : '',
      typeof options.family === 'number' ? options.family : 0,
    );
    return;
  }
  if (options.all === true) {
    callback(
      null,
      records.map((record) => ({ ...record })),
    );
    return;
  }
  const first = records[0]!;
  callback(null, first.address, first.family);
};

const pinnedDispatcher = new Agent({ connect: { lookup: pinnedLookup } });

/** Internal seam for a real-socket DNS-pinning regression test; not exported by package index. */
export const __ssrfTest = {
  pin: pinAddresses,
  dispatcher: pinnedDispatcher,
};

async function assertResolvesPublic(
  url: URL,
  lookup: LookupAll,
): Promise<readonly ResolvedAddress[]> {
  const hostname = url.hostname.replace(/^\[/, '').replace(/\]$/, '');
  const literal = hostname.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(hostname);
  if (literal) {
    if (!isPublicAddress(hostname)) {
      throw new ProtocolError('VALIDATION_FAILED', 'URL host is a private or reserved address', {
        details: { reason: 'private_ip', host: hostname },
      });
    }
    return [{ address: hostname, family: hostname.includes(':') ? 6 : 4 }];
  }

  let records: readonly ResolvedAddress[];
  try {
    records = await lookup(hostname);
  } catch {
    throw new ProtocolError('VALIDATION_FAILED', 'URL host did not resolve', {
      details: { reason: 'dns_failure', host: hostname },
    });
  }
  if (records.length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'URL host did not resolve', {
      details: { reason: 'dns_empty', host: hostname },
    });
  }
  // Check every answer, not just the first: a hostile resolver can mix public and private.
  const privateRecord = records.find((record) => !isPublicAddress(record.address));
  if (privateRecord !== undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'URL host resolves to a private address', {
      details: { reason: 'private_resolution', host: hostname, address: privateRecord.address },
    });
  }
  return records;
}

/**
 * Fetch a URL after validating it and each redirect.
 *
 * `safeFetch` is shaped like `fetch` so it can be passed where a `fetch` implementation is
 * expected. It does not retry; the caller owns retry policy.
 */
export async function safeFetch(
  input: string | URL | Request,
  init: RequestInit = {},
  options: SafeFetchOptions = {},
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? (undiciFetch as unknown as typeof fetch);
  const lookup = options.lookup ?? defaultLookup;
  const maxRedirects = options.maxRedirects ?? 5;

  const raw =
    typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  let current = assertSafeHttpUrl(raw);
  const initialRecords = await assertResolvesPublic(current, lookup);
  pinAddresses(current.hostname, initialRecords);

  let requestInit: RequestInit = {
    ...init,
    redirect: 'manual',
    dispatcher: pinnedDispatcher,
  } as unknown as RequestInit;

  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    const response = await fetchImpl(current, requestInit);

    const isRedirect =
      response.status === 301 ||
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307 ||
      response.status === 308;
    if (!isRedirect) return response;

    const location = response.headers.get('location');
    if (location === null || location.length === 0) return response;
    if (redirects === maxRedirects) {
      throw new ProtocolError('VALIDATION_FAILED', 'too many redirects', {
        details: { reason: 'redirect_limit', max: maxRedirects },
      });
    }

    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new ProtocolError('VALIDATION_FAILED', 'redirect target is not a valid URL', {
        details: { reason: 'bad_redirect' },
      });
    }
    current = assertSafeHttpUrl(next.toString());
    const redirectRecords = await assertResolvesPublic(current, lookup);
    pinAddresses(current.hostname, redirectRecords);

    // 303 always becomes GET; 301/302 do so for POST by convention. 307/308 keep the method and
    // body, which is why the target is revalidated before we send them anywhere.
    if (
      response.status === 303 ||
      ((response.status === 301 || response.status === 302) && requestInit.method === 'POST')
    ) {
      requestInit = { ...requestInit, method: 'GET' };
      // `body: undefined` is not assignable under exactOptionalPropertyTypes; deleting is.
      delete requestInit.body;
    }
  }

  // Unreachable: the loop either returns, throws at the limit, or continues with a new URL.
  throw new ProtocolError('VALIDATION_FAILED', 'too many redirects');
}
