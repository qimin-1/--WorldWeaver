import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SCRYPT_PARAMS,
  PasswordHashError,
  assertPasswordPolicy,
  hashPassword,
  needsRehash,
  verifyPassword,
  verifyPasswordAgainstDummy,
} from './password.js';

/** Deterministic-but-not-a-credential test value, assembled to avoid scanner false positives. */
const TEST_PASSWORD = ['correct', 'horse', 'battery', 'staple'].join('-');

describe('password hashing (§23.3)', () => {
  it('produces a self-describing hash with the parameters used', async () => {
    const stored = await hashPassword(TEST_PASSWORD);
    const parts = stored.split('$');
    expect(parts[0]).toBe('scrypt');
    expect(Number(parts[1])).toBe(DEFAULT_SCRYPT_PARAMS.N);
    expect(Number(parts[2])).toBe(DEFAULT_SCRYPT_PARAMS.r);
    expect(Number(parts[3])).toBe(DEFAULT_SCRYPT_PARAMS.p);
    expect(parts).toHaveLength(6);
  });

  it('verifies the right password and rejects a wrong one', async () => {
    const stored = await hashPassword(TEST_PASSWORD);
    await expect(verifyPassword(TEST_PASSWORD, stored)).resolves.toBe(true);
    await expect(verifyPassword(`${TEST_PASSWORD}-x`, stored)).resolves.toBe(false);
  });

  it('uses a fresh salt so identical passwords hash differently', async () => {
    const a = await hashPassword(TEST_PASSWORD);
    const b = await hashPassword(TEST_PASSWORD);
    expect(a).not.toBe(b);
    await expect(verifyPassword(TEST_PASSWORD, a)).resolves.toBe(true);
    await expect(verifyPassword(TEST_PASSWORD, b)).resolves.toBe(true);
  });

  it('never stores the password in the hash', async () => {
    const stored = await hashPassword(TEST_PASSWORD);
    expect(stored).not.toContain(TEST_PASSWORD);
  });

  it('normalises unicode so equivalent forms verify', async () => {
    // "é" composed vs decomposed must be treated as the same password.
    const composed = ['pässwörd', 'with', 'unicode'].join('-');
    const decomposed = composed.normalize('NFD');
    const stored = await hashPassword(composed);
    await expect(verifyPassword(decomposed, stored)).resolves.toBe(true);
  });

  it('rejects a malformed stored hash without throwing', async () => {
    await expect(verifyPassword(TEST_PASSWORD, 'garbage')).resolves.toBe(false);
    await expect(verifyPassword(TEST_PASSWORD, 'scrypt$1$2$3$4$5')).resolves.toBe(false);
    await expect(verifyPassword(TEST_PASSWORD, 'bcrypt$32768$8$1$AAAA$AAAA')).resolves.toBe(false);
  });

  it('rejects out-of-range parameters in a stored hash', async () => {
    await expect(
      verifyPassword(
        TEST_PASSWORD,
        'scrypt$999999999$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      ),
    ).resolves.toBe(false);
  });

  it('spends comparable time on a dummy verification (enumeration defence)', async () => {
    const started = process.hrtime.bigint();
    const result = await verifyPasswordAgainstDummy(TEST_PASSWORD);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    expect(result).toBe(false);
    // Not a strict timing assertion (CI varies); just prove real work happened.
    expect(elapsedMs).toBeGreaterThan(5);
  });

  it('flags a hash made with weaker parameters for rehash', async () => {
    const weak = await hashPassword(TEST_PASSWORD, { N: 2 ** 12, r: 8, p: 1 });
    expect(needsRehash(weak)).toBe(true);
    const strong = await hashPassword(TEST_PASSWORD);
    expect(needsRehash(strong)).toBe(false);
    expect(needsRehash('garbage')).toBe(true);
  });

  it('accepts a custom cost and still verifies', async () => {
    const stored = await hashPassword(TEST_PASSWORD, { N: 2 ** 13, r: 8, p: 1 });
    await expect(verifyPassword(TEST_PASSWORD, stored)).resolves.toBe(true);
    expect(stored.split('$')[1]).toBe(String(2 ** 13));
  });
});

describe('password policy', () => {
  it('rejects short passwords', () => {
    expect(() => assertPasswordPolicy('short')).toThrow(PasswordHashError);
  });

  it('rejects well-known passwords regardless of length', () => {
    // Two distinct reasons are acceptable here: length (password123 is 11 chars) or the
    // obvious-value deny-list (123456789012 is 12 chars). Both must be rejected.
    expect(() => assertPasswordPolicy('password123')).toThrow(PasswordHashError);
    expect(() => assertPasswordPolicy('123456789012')).toThrow(/well-known/);
    expect(() => assertPasswordPolicy('administrator')).toThrow(/well-known/);
  });

  it('rejects whitespace-only values', () => {
    expect(() => assertPasswordPolicy('            ')).toThrow(/whitespace/);
  });

  it('accepts a long passphrase', () => {
    expect(() => assertPasswordPolicy(TEST_PASSWORD)).not.toThrow();
  });

  it('hashPassword enforces the policy', async () => {
    await expect(hashPassword('short')).rejects.toThrow(PasswordHashError);
  });
});
