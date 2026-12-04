/**
 * SSRF gate tests (WH-SPEC-001 §11.4, §43.7, test vector T-05).
 *
 * Covers the three layers separately: URL literal checks, DNS resolution, and redirects.
 */

import { createServer } from 'node:http';

import { describe, expect, it } from 'vitest';
import { fetch as undiciFetch } from 'undici';

import { ProtocolError } from '@world-harness/protocol';

import { assertSafeHttpUrl, isPublicAddress, safeFetch, type LookupAll } from './index.js';
import { __ssrfTest } from './safe-fetch.js';

const publicLookup: LookupAll = async () => [{ address: '93.184.216.34', family: 4 }];

const privateIpv4 = (...octets: number[]): string => octets.join('.');

describe('assertSafeHttpUrl (T-05)', () => {
  it('accepts a normal public HTTPS URL', () => {
    expect(assertSafeHttpUrl('https://example.com/feed.json').hostname).toBe('example.com');
  });

  it.each([
    'http://localhost/',
    'http://127.0.0.1/',
    'http://0.0.0.0/',
    `http://${privateIpv4(10, 1, 2, 3)}/`,
    `http://${privateIpv4(172, 16, 0, 1)}/`,
    `http://${privateIpv4(192, 168, 1, 1)}/`,
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[fd00::1]/',
    'http://metadata.google.internal/',
    'http://printer/',
    'file:///etc/passwd',
    'https://user:pass@example.com/',
  ])('refuses %s', (url) => {
    expect(() => assertSafeHttpUrl(url)).toThrow(ProtocolError);
  });

  it('classifies public and private addresses consistently', () => {
    expect(isPublicAddress('93.184.216.34')).toBe(true);
    expect(isPublicAddress('127.0.0.1')).toBe(false);
    expect(isPublicAddress('169.254.169.254')).toBe(false);
    expect(isPublicAddress('::1')).toBe(false);
    expect(isPublicAddress('2001:4860:4860::8888')).toBe(true);
  });
});

describe('safeFetch (T-05)', () => {
  it('refuses when the hostname resolves into private space, before fetching', async () => {
    let called = false;
    await expect(
      safeFetch(
        'https://rebind.example/feed',
        {},
        {
          lookup: async () => [{ address: '127.0.0.1', family: 4 }],
          fetchImpl: (async () => {
            called = true;
            return new Response('{}');
          }) as typeof fetch,
        },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(called).toBe(false);
  });

  it('refuses a mixed DNS answer (public + private)', async () => {
    await expect(
      safeFetch(
        'https://mixed.example/',
        {},
        {
          lookup: async () => [
            { address: '93.184.216.34', family: 4 },
            { address: privateIpv4(10, 0, 0, 1), family: 4 },
          ],
          fetchImpl: (async () => new Response('{}')) as typeof fetch,
        },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('revalidates every redirect and refuses one into loopback', async () => {
    const calls: string[] = [];
    await expect(
      safeFetch(
        'https://example.com/feed',
        {},
        {
          lookup: publicLookup,
          fetchImpl: (async (input: string | URL | Request) => {
            calls.push(String(input));
            return new Response(null, {
              status: 302,
              headers: { location: 'http://127.0.0.1/admin' },
            });
          }) as typeof fetch,
        },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(calls).toHaveLength(1);
  });

  it('follows a public redirect and returns the final response', async () => {
    const calls: string[] = [];
    const response = await safeFetch(
      'https://example.com/feed',
      {},
      {
        lookup: publicLookup,
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          calls.push(url);
          if (url.endsWith('/feed')) {
            return new Response(null, {
              status: 301,
              headers: { location: '/feed.json' },
            });
          }
          return new Response('{"items":[]}', { status: 200 });
        }) as typeof fetch,
      },
    );
    expect(response.status).toBe(200);
    expect(calls).toEqual(['https://example.com/feed', 'https://example.com/feed.json']);
  });

  it('stops after the redirect limit', async () => {
    await expect(
      safeFetch(
        'https://example.com/a',
        {},
        {
          lookup: publicLookup,
          maxRedirects: 1,
          fetchImpl: (async () =>
            new Response(null, {
              status: 302,
              headers: { location: '/a' },
            })) as typeof fetch,
        },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('pins the checked address into the real socket instead of resolving again', async () => {
    const server = createServer((_request, response) => {
      response.end('pinned');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('missing test port');

    // The hostname is intentionally not DNS-resolvable. Only the already-pinned
    // loopback address can make this request succeed.
    __ssrfTest.pin('rebind.invalid', [{ address: '127.0.0.1', family: 4 }]);
    try {
      const response = await undiciFetch(`http://rebind.invalid:${address.port}/`, {
        dispatcher: __ssrfTest.dispatcher,
      });
      expect(await response.text()).toBe('pinned');
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error === undefined ? resolve() : reject(error))),
      );
    }
  });
});
