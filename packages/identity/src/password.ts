/**
 * Password hashing (WH-SPEC-001 §23.3).
 *
 * The spec says: use a mature identity standard, never invent cryptography. So this module
 * uses `scrypt` from Node's own `crypto` — a memory-hard KDF that is in the standard
 * library — rather than shipping a hand-rolled scheme or pulling in a native dependency.
 *
 * Format is deliberately self-describing so parameters can be upgraded without a flag day:
 *
 *   scrypt$<N>$<r>$<p>$<salt-base64>$<hash-base64>
 *
 * A stored hash records the parameters it was created with, so raising the cost only
 * affects new passwords and old ones keep verifying (and can be re-hashed on next login).
 *
 * Timing safety: comparison uses `timingSafeEqual`, and a failed lookup must still pay a
 * comparable cost — see `verifyPasswordAgainstDummy` — otherwise login timing leaks whether
 * a username exists.
 */

import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';

/**
 * Promisified scrypt with the options overload preserved.
 *
 * `promisify` loses the 4-argument overload's typing, so the wrapper declares it explicitly
 * rather than casting to `any` (which `§28.4` forbids in public modules).
 */
function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

/** Cost parameters. N must be a power of two; 2^15 with r=8 needs ~32 MiB and ~50-100 ms. */
export interface ScryptParams {
  readonly N: number;
  readonly r: number;
  readonly p: number;
}

export const DEFAULT_SCRYPT_PARAMS: ScryptParams = { N: 2 ** 15, r: 8, p: 1 };

const SALT_BYTES = 16;
const KEY_BYTES = 32;
const MAX_MEM = 256 * 1024 * 1024;

export class PasswordHashError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PasswordHashError';
  }
}

/** Hash a password into the self-describing storage format. */
export async function hashPassword(
  password: string,
  params: ScryptParams = DEFAULT_SCRYPT_PARAMS,
): Promise<string> {
  assertPasswordPolicy(password);
  const salt = randomBytes(SALT_BYTES);
  const key = (await scryptAsync(password.normalize('NFKC'), salt, KEY_BYTES, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: MAX_MEM,
  })) as Buffer;

  return [
    'scrypt',
    String(params.N),
    String(params.r),
    String(params.p),
    salt.toString('base64'),
    key.toString('base64'),
  ].join('$');
}

/**
 * Verify a password against a stored hash.
 *
 * Returns `false` for a malformed hash rather than throwing: a corrupt row must not crash
 * the login path, and the caller must not learn the difference between "wrong password"
 * and "unreadable hash".
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parseStoredHash(stored);
  if (parsed === null) return false;

  const key = (await scryptAsync(password.normalize('NFKC'), parsed.salt, parsed.hash.length, {
    N: parsed.params.N,
    r: parsed.params.r,
    p: parsed.params.p,
    maxmem: MAX_MEM,
  })) as Buffer;

  if (key.length !== parsed.hash.length) return false;
  return timingSafeEqual(key, parsed.hash);
}

/**
 * Spend roughly the same time as a real verification without any account behind it.
 *
 * Call this when a username does not exist, so the response time does not reveal that
 * fact (§23.3 enumeration defence).
 */
export async function verifyPasswordAgainstDummy(password: string): Promise<false> {
  // A fixed dummy hash with the default parameters; the result is always false.
  const dummy =
    'scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
  await verifyPassword(password, dummy);
  return false;
}

/** True when `stored` uses weaker parameters than the current default (rehash candidate). */
export function needsRehash(stored: string): boolean {
  const parsed = parseStoredHash(stored);
  if (parsed === null) return true;
  return (
    parsed.params.N < DEFAULT_SCRYPT_PARAMS.N ||
    parsed.params.r < DEFAULT_SCRYPT_PARAMS.r ||
    parsed.params.p < DEFAULT_SCRYPT_PARAMS.p
  );
}

interface ParsedHash {
  readonly params: ScryptParams;
  readonly salt: Buffer;
  readonly hash: Buffer;
}

function parseStoredHash(stored: string): ParsedHash | null {
  const parts = stored.split('$');
  if (parts.length !== 6) return null;
  const [scheme, nRaw, rRaw, pRaw, saltB64, hashB64] = parts as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  if (scheme !== 'scrypt') return null;

  const N = Number(nRaw);
  const r = Number(rRaw);
  const p = Number(pRaw);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return null;
  if (N < 1024 || N > 2 ** 22 || r < 1 || r > 32 || p < 1 || p > 16) return null;

  let salt: Buffer;
  let hash: Buffer;
  try {
    salt = Buffer.from(saltB64, 'base64');
    hash = Buffer.from(hashB64, 'base64');
  } catch {
    return null;
  }
  if (salt.length < 8 || hash.length < 16) return null;

  return { params: { N, r, p }, salt, hash };
}

/**
 * Minimum password policy for a single-operator system (§23.3).
 *
 * Length is the dominant factor; the spec does not mandate complexity rules, and modern
 * guidance (NIST SP 800-63B) discourages them. 12 characters + a small deny-list of
 * obvious values is the deliberate choice here.
 */
const MIN_PASSWORD_LENGTH = 12;
const OBVIOUS = new Set([
  'password',
  'password123',
  '123456789012',
  'qwertyuiop12',
  'letmein123456',
  'administrator',
]);

export function assertPasswordPolicy(password: string): void {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new PasswordHashError(
      `password must be at least ${MIN_PASSWORD_LENGTH} characters (length matters more than symbols)`,
    );
  }
  if (OBVIOUS.has(password.toLowerCase())) {
    throw new PasswordHashError('password is a well-known value and will be guessed immediately');
  }
  if (password.trim().length === 0) {
    throw new PasswordHashError('password must not be only whitespace');
  }
}
