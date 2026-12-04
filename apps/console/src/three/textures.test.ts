import { describe, expect, it } from 'vitest';

import { rng } from './textures';

describe('rng', () => {
  it('is deterministic for a seed, which is what keeps the city identical on every load', () => {
    const a = rng(42);
    const b = rng(42);
    const first = Array.from({ length: 8 }, () => a());
    const second = Array.from({ length: 8 }, () => b());
    expect(second).toEqual(first);
  });

  it('gives different sequences for different seeds', () => {
    const nextA = rng(1);
    const nextB = rng(2);
    const a = Array.from({ length: 4 }, () => nextA());
    const b = Array.from({ length: 4 }, () => nextB());
    expect(a).not.toEqual(b);
  });

  it('stays in [0, 1) so callers can scale it directly', () => {
    const next = rng(20261204);
    for (let i = 0; i < 1000; i += 1) {
      const value = next();
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });
});
