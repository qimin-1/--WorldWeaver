/**
 * Public surface of @world-harness/net.
 */

export { assertSafeHttpUrl, isPublicAddress, type SafeUrlOptions } from './url-safety.js';

export {
  safeFetch,
  type SafeFetchOptions,
  type LookupAll,
  type ResolvedAddress,
} from './safe-fetch.js';
